import { combineRoutePaths, hasDrawableRoutePath, type RoutePathPoint } from "./route-path.ts";
import { fillMissingShareRoutes, hasDetailedSharePath, isNavigableShareStop } from "./share-routes.ts";

type RouteStop = { id: string; lng: number; lat: number };
type MapMetric = { distance?: number; duration?: number; tolls?: number };
type CachedRoute = Omit<MapMetric, "tolls"> & { tolls?: number | null; path?: RoutePathPoint[] };
export type CachedLeg = CachedRoute & { cachedAt: number };

export function mergeCachedLeg(previous: CachedLeg | undefined, next: CachedLeg): CachedLeg {
  if (!previous) return next;
  return { ...next, path: hasDrawableRoutePath(next.path) ? next.path : previous.path,
    tolls: next.tolls ?? previous.tolls ?? null };
}

type SnapshotRoutes = { legs: Record<string, MapMetric>; paths?: Record<string, RoutePathPoint[]> };

// Saving a private roadbook captures only results that its owner already has.
export function cachedRoadbookMap(
  roadbook: { id: string; days: { stops: RouteStop[] }[] },
  cache: { legs: Record<string, CachedRoute>; paths: Record<string, RoutePathPoint[]> },
) {
  const { legs, paths } = planShareRoutes(roadbook.days, { legs: {} }, key => cache.legs[key], cache.paths);
  if (!Object.keys(legs).length && !Object.keys(paths).length) return undefined;
  return { roadbookId: roadbook.id, legs, paths };
}

export function routeCacheKey(stops: RouteStop[]) {
  return stops.map((stop) => `${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`).join("|");
}

export function recordedDayPaths(stops: RouteStop[], paths: SnapshotRoutes["paths"]) {
  if (!paths || stops.length < 2) return [];
  const dayPath = paths[routeCacheKey(stops)];
  if (hasDetailedSharePath(dayPath, stops)) return [dayPath];
  return stops.slice(1).flatMap((stop, index) => {
    const pair = [stops[index], stop];
    const path = paths[routeCacheKey(pair)];
    return hasDetailedSharePath(path, pair) ? [path] : [];
  });
}

export function totalRecordedMetric(legs: (MapMetric | undefined)[], key: keyof MapMetric) {
  if (!legs.length) return undefined;
  let total = 0;
  for (const leg of legs) {
    const value = leg?.[key];
    if (!usable(value)) return undefined;
    total += value;
  }
  return total;
}

export function legCacheKey(from: RouteStop, to: RouteStop) {
  return `${from.lng.toFixed(6)},${from.lat.toFixed(6)}>${to.lng.toFixed(6)},${to.lat.toFixed(6)}|policy:0`;
}

export function sampleRoutePath(path: RoutePathPoint[], maxPoints = 500) {
  if (path.length <= maxPoints) return path;
  const step = Math.max(1, Math.ceil((path.length - 1) / (maxPoints - 1)));
  return path.filter((_, index) => index % step === 0 || index === path.length - 1);
}

function usable(value: number | undefined | null): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

// The snapshot and the stop list describe the same itinerary. The local cache
// is keyed by coordinates, so an edited destination cannot reuse its old leg.
export function planShareRoutes<T extends RouteStop>(
  days: { stops: T[] }[], recorded: SnapshotRoutes, readLeg: (key: string) => CachedRoute | undefined,
  cachedPaths: Record<string, RoutePathPoint[]>,
  { joinPaths = combineRoutePaths, includePathsForPartialDays = false }: {
    joinPaths?: typeof combineRoutePaths; includePathsForPartialDays?: boolean;
  } = {},
) {
  const snapshot = { ...recorded, roadbook: { days } };
  const reusable = Object.keys(recorded.legs).length ? fillMissingShareRoutes(snapshot, snapshot) : recorded;
  const legs = { ...reusable.legs };
  const paths = { ...reusable.paths };
  const requests = new Map<string, { from: T; to: T; key: string; includePath: boolean }>();
  for (const { stops } of days) {
    if (stops.length < 2) continue;
    const navigableDay = stops.every(isNavigableShareStop);
    const dayKey = navigableDay ? routeCacheKey(stops) : "";
    let dayPath = paths[dayKey];
    const segments = stops.slice(0, -1).map((from, index) => {
      const to = stops[index + 1];
      if (!isNavigableShareStop(from) || !isNavigableShareStop(to)) return undefined;
      const key = legCacheKey(from, to), pathKey = routeCacheKey([from, to]);
      const cached = readLeg(key);
      const path = [paths[pathKey], cachedPaths[pathKey], cached?.path]
        .find((candidate) => hasDetailedSharePath(candidate, [from, to]));
      return { from, to, key, pathKey, cached, path };
    }).filter((segment) => segment !== undefined);
    if (navigableDay && !hasDetailedSharePath(dayPath, stops)) {
      const cached = cachedPaths[dayKey];
      dayPath = hasDetailedSharePath(cached, stops) ? cached : sampleRoutePath(joinPaths(segments.map(({ path }) => path)));
    }
    const hasDayPath = navigableDay && hasDetailedSharePath(dayPath, stops);
    if (hasDayPath) paths[dayKey] = dayPath;
    for (const { from, to, key, pathKey, cached, path } of segments) {
      // On a partial day, retain successful segments so the next renewal can
      // continue from Cloudflare even when the device cache is empty.
      if (!hasDayPath && path) paths[pathKey] = sampleRoutePath(path);
      const prior = reusable.legs[from.id];
      const distance = usable(prior?.distance) ? prior.distance : cached?.distance;
      const duration = usable(prior?.duration) ? prior.duration : cached?.duration;
      const tolls = usable(prior?.tolls) ? prior.tolls : cached?.tolls;
      if (usable(distance) || usable(duration) || usable(tolls)) {
        legs[from.id] = { ...prior, distance, duration, tolls: usable(tolls) ? tolls : undefined };
      }
      const includePath = (navigableDay || includePathsForPartialDays) && !hasDayPath && !path;
      // null records a provider response that explicitly had no toll data.
      if (includePath || !usable(distance) || !usable(duration) || (!usable(tolls) && cached?.tolls !== null)) {
        requests.set(key, { from, to, key, includePath: includePath || !!requests.get(key)?.includePath });
      }
    }
  }
  return { legs, paths, requests: [...requests.values()] };
}
