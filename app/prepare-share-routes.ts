import { combineRoutePaths, joinRecordedSegments, hasDrawableRoutePath, type RoutePathPoint } from "./route-path.ts";
import { fillMissingShareRoutes, hasDetailedSharePath, isNavigableShareStop } from "./share-routes.ts";

type RouteStop = { id: string; lng: number; lat: number };
type MapMetric = { distance?: number; duration?: number; tolls?: number };
type CachedRoute = Omit<MapMetric, "tolls"> & { tolls?: number | null; path?: RoutePathPoint[] };
export type CachedLeg = CachedRoute & { cachedAt: number; recorded?: boolean };

export function mergeCachedLeg(previous: CachedLeg | undefined, next: CachedLeg): CachedLeg {
  if (!previous) return next;
  if (previous.recorded) return { ...previous, path: hasDrawableRoutePath(next.path) ? next.path : previous.path };
  return { ...next, path: hasDrawableRoutePath(next.path) ? next.path : previous.path,
    tolls: next.tolls ?? previous.tolls ?? null };
}

type SnapshotRoutes = { legs: Record<string, MapMetric>; paths?: Record<string, RoutePathPoint[]> };

// Saving a private roadbook captures only results that its owner already has.
export function cachedRoadbookMap(
  roadbook: { id: string; days: { stops: RouteStop[] }[] },
  cache: { legs: Record<string, CachedRoute>; paths: Record<string, RoutePathPoint[]> },
) {
  const { legs, paths } = planShareRoutes(roadbook.days, { legs: {} }, key => cache.legs[key], cache.paths,
    { joinPaths: joinRecordedSegments, includePathsForPartialDays: true });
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

// Some old maps only kept a whole-day polyline. Split it when the intermediate
// waypoint actually occurs in that line; do not guess where a loop or a
// sparsely sampled route passed a stop.
function recordedLegSlices(stops: RouteStop[], path: RoutePathPoint[] | undefined) {
  const slices = new Map<string, RoutePathPoint[]>();
  if (stops.length < 3 || !stops.every(isNavigableShareStop) || !hasDetailedSharePath(path, stops)) return slices;
  const cuts = stops.map((stop, i) => {
    if (!i) return 0;
    if (i === stops.length - 1) return path.length - 1;
    const match = (p: RoutePathPoint) => Math.abs(p[0] - stop.lng) <= 0.00001 && Math.abs(p[1] - stop.lat) <= 0.00001;
    const at = path.findIndex(match);
    return at >= 0 && path.findLastIndex(match) === at ? at : -1;
  });
  for (let i = 1; i < stops.length; i++) {
    const begin = cuts[i - 1], end = cuts[i];
    if (begin < 0 || end <= begin || cuts.slice(0, i - 1).some(cut => cut >= begin)
      || cuts.slice(i + 1).some(cut => cut >= 0 && cut <= end)) continue;
    const pair = [stops[i - 1], stops[i]];
    const segment = path.slice(begin, end + 1);
    if (hasDetailedSharePath(segment, pair)) slices.set(routeCacheKey(pair), segment);
  }
  return slices;
}

// Index the saved itinerary by directed coordinates. A local draft can keep its
// stop IDs after moving or reordering a stop, so IDs alone cannot seed the editor.
export function hydrateRecordedMap(
  snapshot: SnapshotRoutes & { roadbook: { days: { stops: RouteStop[] }[] } },
  cache: { legs: Record<string, CachedLeg>; paths: Record<string, RoutePathPoint[]> },
) {
  const validated = fillMissingShareRoutes({ roadbook: snapshot.roadbook, legs: {}, paths: {} } as typeof snapshot, snapshot);
  Object.assign(cache.paths, validated.paths);
  for (const { stops } of snapshot.roadbook.days) {
    const slices = stops.every(isNavigableShareStop)
      ? recordedLegSlices(stops, validated.paths?.[routeCacheKey(stops)]) : undefined;
    for (let i = 1; i < stops.length; i++) {
      const from = stops[i - 1], to = stops[i];
      if (!isNavigableShareStop(from) || !isNavigableShareStop(to)) continue;
      const key = legCacheKey(from, to);
      const pair = [from, to];
      const path = snapshot.paths?.[routeCacheKey(pair)] ?? slices?.get(routeCacheKey(pair));
      const metric = validated.legs[from.id];
      if (!metric && !hasDetailedSharePath(path, pair)) continue;
      const existing = cache.legs[key];
      cache.legs[key] = {
        distance: metric?.distance ?? existing?.distance,
        duration: metric?.duration ?? existing?.duration,
        tolls: metric?.tolls ?? existing?.tolls,
        path: hasDetailedSharePath(path, pair) ? path : existing?.path,
        cachedAt: Date.now(),
        recorded: usable(metric?.distance) && usable(metric?.duration) && usable(metric?.tolls),
      };
    }
  }
}

export function editorDayPaths(
  stops: RouteStop[], paths: Record<string, RoutePathPoint[]>, legs: Record<string, CachedLeg>,
) {
  if (stops.length < 2) return [];
  const dayPath = paths[routeCacheKey(stops)];
  if (hasDetailedSharePath(dayPath, stops)) return [dayPath];
  return stops.slice(1).flatMap((to, index) => {
    const from = stops[index], pair = [from, to];
    const segment = [paths[routeCacheKey(pair)], legs[legCacheKey(from, to)]?.path].find(p => hasDetailedSharePath(p, pair));
    return segment ? [segment] : [];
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

export function legCacheKey(from: Pick<RouteStop, "lng" | "lat">, to: Pick<RouteStop, "lng" | "lat">) {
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
