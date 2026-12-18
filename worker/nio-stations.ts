import { isNioSwap, type SwapStation } from "../app/nio.ts";
import { haversineDistance, type RoutePoint } from "../app/route-projection.ts";
import { readMapResult, readStaleMapResult, storeMapResult } from "./map-cache.ts";

const resource = "h5_charge_map_power_swap_resource_cdn_link";
const dictionary = "https://gateway-front-external.nio.com/moat/100119/pe/powermap/h5/charge-map/v2/configs/dictionary"
  + "?app_ver=5.2.0&client=pc&container=brower&lang=zh&region=CN&channel=official&brand=nio&hash_type=sha256&codes=" + resource;
const ttl = 6 * 60 * 60;

function point(value: unknown): RoutePoint | undefined {
  if (typeof value !== "string" || !/^\d+(\.\d+)?,\d+(\.\d+)?$/.test(value)) return;
  const [lng, lat] = value.split(",").map(Number);
  if (lng >= 70 && lng <= 140 && lat > 0 && lat <= 55) return [lng, lat];
}

async function readJson(url: string | URL) {
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("upstream failed");
  return response.json();
}

// NIO Power publishes a rotating CDN URL, with separate layers for swap and charge.
async function loadPoints() {
  const config = await readJson(dictionary) as { result_code?: string; data?: { key: string; value: string }[] };
  const link = config.data?.find(entry => entry.key === resource)?.value;
  if (config.result_code !== "success" || !link) throw new Error("missing layer");
  const url = new URL(link);
  if (url.origin !== "https://cdn-udp-public.nio.com" || url.username || url.password
    || !/^\/app-touchpoint\/resources\/[\w-]+\/[\w-]+\.json$/.test(url.pathname)) throw new Error("unexpected layer");
  const data = await readJson(url);
  if (!Array.isArray(data)) throw new Error("missing points");
  const points = new Map<string, RoutePoint>();
  for (const item of data) {
    const position = point(item?.location);
    if (position) points.set(position.join(","), position);
  }
  if (!points.size) throw new Error("empty layer");
  return { points: [...points.values()] };
}

// Map dots are rounded to ~100 m. Use only a nearby, named swap POI for routing.
async function matchStation(position: RoutePoint, key: string) {
  const url = new URL("https://restapi.amap.com/v3/place/around");
  url.search = new URLSearchParams({
    key, location: position.join(","), keywords: "蔚来换电站", radius: "300",
    offset: "20", extensions: "base", sortrule: "distance", output: "json",
  }).toString();
  const response = await readJson(url) as { status?: string; pois?: Record<string, unknown>[] };
  if (response.status !== "1" || !Array.isArray(response.pois)) throw new Error("search failed");
  let station: SwapStation | null = null;
  let nearest = 150;
  for (const poi of response.pois) {
    const coords = point(poi?.location);
    if (!coords || typeof poi.name !== "string" || !isNioSwap(poi.name)) continue;
    const distance = haversineDistance(position, coords);
    if (distance > nearest) continue;
    nearest = distance;
    const area = [...new Set([poi.cityname, poi.adname, poi.address].filter(v => typeof v === "string" && v.trim()))].join(" · ");
    station = { name: poi.name, lng: coords[0], lat: coords[1], area: area || "蔚来换电站" };
  }
  return { station };
}

export async function nioStations(namespace: object, scope: string, location: string | null, key: string) {
  const failure = (status: number, error: string) => Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
  const position = point(location);
  if (location !== null && !position) return failure(400, "invalid_location");
  if (position && !key) return failure(503, "missing_key");
  const cacheKey = position ? "amap-nio:" + scope + position.join(",") : "nio-swap-layer";
  const headers = { "Cache-Control": "private, max-age=1800", Vary: "Cookie" };
  const cached = readMapResult(namespace, cacheKey);
  if (cached) return Response.json(cached, { headers });
  try {
    const result = position ? await matchStation(position, key) : await loadPoints();
    storeMapResult(namespace, cacheKey, result, ttl);
    return Response.json(result, { headers });
  } catch {
    // Stale-if-error: an expired layer/match beats a 502. Station dots move
    // rarely, and planning re-verifies names and routes before use. Short
    // max-age so clients retry the refresh soon instead of pinning stale.
    const stale = readStaleMapResult(namespace, cacheKey);
    if (stale) {
      return Response.json(stale, {
        headers: { "Cache-Control": "private, max-age=60", Vary: "Cookie", "X-Nio-Cache": "STALE" },
      });
    }
    return failure(502, position ? "search_failed" : "nio_unavailable");
  }
}
