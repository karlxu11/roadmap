import { isNioSwap, type SwapStation } from "../app/nio.ts";
import { haversineDistance, type RoutePoint } from "../app/route-projection.ts";
import { readMapResult, readStaleMapResult, storeMapResult } from "./map-cache.ts";

const resource = "h5_charge_map_power_swap_resource_cdn_link";
const dictionary = "https://gateway-front-external.nio.com/moat/100119/pe/powermap/h5/charge-map/v2/configs/dictionary"
  + "?app_ver=5.2.0&client=pc&container=brower&lang=zh&region=CN&channel=official&brand=nio&hash_type=sha256&codes=" + resource;
// The station layer moves rarely, but a POI match can go stale faster
// (a station suspends, a POI is corrected), so matches expire sooner.
const layerTtl = 6 * 60 * 60;
const matchTtl = 60 * 60;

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

// extensions=all adds business fields (biz_ext, opening hours, ...). When
// such a field is present and says the POI is suspended/closed, it is not a
// usable station even if its name still reads as a swap station. Only these
// status-bearing fields are scanned, never the address or name (isNioSwap
// already rejects suspended names), and plain opening hours pass through.
const closedPattern = /暂停营业|暂停服务|停业|歇业|已关闭|永久关闭|关闭中|已停用|未开放|建设中|规划中|(temporarily|permanently)[ _-]?closed|closed[ _-]?(temporarily|permanently)|\bclosed\b|\bsuspended\b/i;

function statusTexts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(statusTexts);
  if (value && typeof value === "object") return Object.values(value).flatMap(statusTexts);
  return [];
}

function isClosed(poi: Record<string, unknown>) {
  const fields = [poi.biz_ext, poi.business, poi.opening_hours, poi.opentime_today,
    poi.opentime_week, poi.business_status, poi.biz_status, poi.open_status, poi.operating_status];
  return fields.some(field => statusTexts(field).some(text => closedPattern.test(text)));
}

// Name quality among qualified swap names: the contiguous 蔚来换电站 is the
// strongest signal, separated 蔚来…换电站 (e.g. 汽车换电站(蔚来…站)) next,
// then English NIO Power Swap and other qualified combinations.
function nameScore(name: string) {
  if (/蔚来换电站/.test(name)) return 100;
  if (/蔚来/.test(name) && /换电站/.test(name)) return 80;
  if (/\bNIO\b/i.test(name) && /Power\s*Swap/i.test(name)) return 70;
  return 60;
}

// Best qualified, open POI within the radius, by name score minus a distance
// penalty (10 points per 100 m): a stronger name can beat a somewhat nearer
// weaker one, but among equal names the nearer POI always wins. Unqualified
// names (chargers, other brands) never qualify, however near they are.
function pickStation(pois: Record<string, unknown>[], position: RoutePoint, radius: number) {
  let best: { station: SwapStation; score: number; distance: number } | null = null;
  for (const poi of pois) {
    const coords = point(poi?.location);
    if (!coords || typeof poi.name !== "string" || !isNioSwap(poi.name) || isClosed(poi)) continue;
    const distance = haversineDistance(position, coords);
    if (distance > radius) continue;
    const score = nameScore(poi.name) - distance / 10;
    if (best && (score < best.score || (score === best.score && distance >= best.distance))) continue;
    const area = [...new Set([poi.cityname, poi.adname, poi.address].filter(v => typeof v === "string" && v.trim()))].join(" · ");
    best = { station: { name: poi.name, lng: coords[0], lat: coords[1], area: area || "蔚来换电站" }, score, distance };
  }
  return best?.station ?? null;
}

async function searchStation(position: RoutePoint, key: string, radius: number) {
  const url = new URL("https://restapi.amap.com/v3/place/around");
  url.search = new URLSearchParams({
    key, location: position.join(","), keywords: "蔚来换电站", radius: String(radius),
    offset: "20", extensions: "all", sortrule: "distance", output: "json",
  }).toString();
  const response = await readJson(url) as { status?: string; pois?: Record<string, unknown>[] };
  if (response.status !== "1" || !Array.isArray(response.pois)) throw new Error("search failed");
  return pickStation(response.pois, position, radius);
}

// Map dots are rounded to ~100 m, so search 300 m first and only widen to
// 800 m when nothing qualified and open is found there. A failed search
// still throws (stale-if-error / 502 upstream) instead of widening.
async function matchStation(position: RoutePoint, key: string) {
  const station = await searchStation(position, key, 300)
    ?? await searchStation(position, key, 800);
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
    storeMapResult(namespace, cacheKey, result, position ? matchTtl : layerTtl);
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
