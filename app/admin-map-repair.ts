import { legCacheKey, planShareRoutes, routeCacheKey, sampleRoutePath } from "./prepare-share-routes.ts";
import { hasCompletePrivateRoadbookMap, hasDetailedSharePath, isNavigableShareStop } from "./share-routes.ts";
import { joinRecordedSegments, type RoutePathPoint } from "./route-path.ts";

type Stop = { id: string; lng: number; lat: number };
type Metric = { distance?: number; duration?: number; tolls?: number };
export type RecordedMap = { legs: Record<string, Metric>; paths?: Record<string, RoutePathPoint[]> };
export type RepairSnapshot = RecordedMap & { roadbook: { id: string; title: string; days: { stops: Stop[] }[] } };
type Route = { distance: number; duration: number; tolls?: number | null; path?: RoutePathPoint[] };
type Segment = ReturnType<typeof planShareRoutes<Stop>>["requests"][number];

export function planAdminMap(snapshot: RepairSnapshot, results = new Map<string, Route>()) {
  const dayPaths: Record<string, RoutePathPoint[]> = {};
  for (const { stops } of snapshot.roadbook.days) {
    if (!results.size || stops.length < 2 || !stops.every(isNavigableShareStop)) continue;
    const dayKey = routeCacheKey(stops);
    if (hasDetailedSharePath(snapshot.paths?.[dayKey], stops)) continue;
    const segments = stops.slice(1).map((to, i) => {
      const from = stops[i];
      // AMap may snap a remote intermediate POI to the same road point
      // on both requests. Only the response for this directed pair may join.
      const path = results.get(legCacheKey(from, to))?.path;
      if (path && path.length > 2 && path.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90)) return path;
      const pair = [from, to];
      if (hasDetailedSharePath(path, pair)) return path;
      const archived = snapshot.paths?.[routeCacheKey(pair)];
      return hasDetailedSharePath(archived, pair) ? archived : undefined;
    });
    const joined = sampleRoutePath(joinRecordedSegments(segments));
    if (hasDetailedSharePath(joined, stops)) dayPaths[dayKey] = joined;
  }
  return planShareRoutes(snapshot.roadbook.days, snapshot, key => results.get(key), dayPaths,
    { joinPaths: joinRecordedSegments, includePathsForPartialDays: true });
}

export function needsAdminMap(snapshot: RepairSnapshot) {
  return !hasCompletePrivateRoadbookMap(snapshot);
}

export async function repairAdminMap(snapshot: RepairSnapshot, signal: AbortSignal, options: {
  route: (leg: Segment) => Promise<Route | null>;
  save: (map: RecordedMap) => Promise<RecordedMap>;
  progress: (processed: number, total: number) => void;
}) {
  const initial = planAdminMap(snapshot);
  const requests = initial.requests;
  let saved: RecordedMap = { legs: snapshot.legs, paths: snapshot.paths ?? {} };
  const results = new Map<string, Route>();
  let processed = 0;
  // Checkpoint partial work without spending a KV write for every segment.
  do {
    let stopped: Error | undefined;
    for (const leg of requests.slice(processed, processed + 8)) {
      signal.throwIfAborted();
      try {
        const result = await options.route(leg);
        if (result) results.set(leg.key, result);
      } catch (error) {
        stopped = error instanceof Error ? error : new Error("高德算路暂时不可用。");
      }
      signal.throwIfAborted();
      options.progress(++processed, requests.length);
      if (stopped) break;
    }
    const plan = planAdminMap({ ...snapshot, ...saved }, results);
    const next = { legs: plan.legs, paths: plan.paths };
    if (JSON.stringify(saved) !== JSON.stringify(next)) {
      signal.throwIfAborted();
      saved = await options.save(next);
    }
    if (stopped) throw stopped;
  } while (processed < requests.length);
  return saved;
}
