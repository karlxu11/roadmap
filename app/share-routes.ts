type ShareStop = { id: string; lng: number; lat: number };
type Coordinates = Pick<ShareStop, "lng" | "lat">;
type SnapshotMap = { roadbook: { days: unknown[] }; legs: object; paths?: object };
type Metric = { distance?: number; duration?: number; tolls?: number };
type DayRoutes = { stops: ShareStop[]; key: string };
type RouteLeg = { id: string; key: string; stops: ShareStop[]; dayKey?: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function number(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function isNavigableShareStop(value: unknown): value is ShareStop {
  const stop = record(value);
  return !!stop && typeof stop.id === "string" && !!stop.id
    && typeof stop.lng === "number" && Number.isFinite(stop.lng) && Math.abs(stop.lng) <= 180
    && typeof stop.lat === "number" && Number.isFinite(stop.lat) && Math.abs(stop.lat) <= 90
    && stop.area !== "点击右侧搜索添加" && !(typeof stop.name === "string" && stop.name.startsWith("添加一个"));
}

// Legacy straight-line placeholders and paths truncated before the final
// destination do not count as a recorded driving route.
export function hasDetailedSharePath(path: unknown, stops: readonly Coordinates[]): path is [number, number][] {
  if (!Array.isArray(path) || stops.length < 2 || path.length < 2) return false;
  if (!path.every((p: unknown) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
    && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90)) return false;
  const near = (point: [number, number], stop: Coordinates) => Math.hypot(
    (point[0] - stop.lng) * Math.cos(stop.lat * Math.PI / 180), point[1] - stop.lat,
  ) < 0.03;
  // AMap can snap coincident stops to the same road point and return it twice.
  if (path.length === 2) {
    const [first, last] = path;
    return first[0] === last[0] && first[1] === last[1] && near(first, stops[0])
      && stops.every(stop => stop.lng === stops[0].lng && stop.lat === stops[0].lat);
  }
  if (path.length <= stops.length) return false;
  return near(path[0], stops[0]) && near(path[path.length - 1], stops[stops.length - 1]);
}

function coordinates(stop: Coordinates) {
  return `${stop.lng.toFixed(6)},${stop.lat.toFixed(6)}`;
}

function itinerary(snapshot: SnapshotMap) {
  const legs: RouteLeg[] = [];
  const days: DayRoutes[] = [];
  const destinations = new Map<string, string | null>();
  for (const day of snapshot.roadbook.days) {
    const stops = record(day)?.stops;
    if (!Array.isArray(stops) || stops.length < 2) continue;
    const dayKey = stops.every(isNavigableShareStop) ? stops.map(coordinates).join("|") : undefined;
    if (dayKey) days.push({ stops, key: dayKey });
    for (let i = 1; i < stops.length; i++) {
      const from = stops[i - 1], to = stops[i];
      if (!isNavigableShareStop(from) || !isNavigableShareStop(to)) continue;
      const key = coordinates(from) + "|" + coordinates(to);
      // Snapshots key metrics by the starting stop ID. An ambiguous ID cannot
      // safely donate its metric to either destination.
      const previous = destinations.get(from.id);
      destinations.set(from.id, previous === undefined || previous === key ? key : null);
      legs.push({ id: from.id, key, stops: [from, to], dayKey });
    }
  }
  return { legs, days, destinations };
}

function metric(value: unknown): Metric {
  const entry = record(value);
  return {
    distance: number(entry?.distance) ? entry.distance : undefined,
    duration: number(entry?.duration) ? entry.duration : undefined,
    tolls: number(entry?.tolls) ? entry.tolls : undefined,
  };
}

function routeCoverage(snapshot: SnapshotMap, allowSeparateLegPaths: boolean) {
  const { days, legs, destinations } = itinerary(snapshot);
  const metrics = record(snapshot.legs);
  const paths = record(snapshot.paths);
  let missingLegs = 0, missingTolls = 0;
  for (const leg of legs) {
    const saved = metric(destinations.get(leg.id) === leg.key ? metrics?.[leg.id] : undefined);
    if (saved.distance === undefined || saved.duration === undefined) missingLegs++;
    if (saved.tolls === undefined) missingTolls++;
  }
  const missingDays = days.filter((day) => !hasDetailedSharePath(paths?.[day.key], day.stops));
  let missingPaths = missingDays.length;
  if (allowSeparateLegPaths) {
    const withoutDayPath = new Set(missingDays.map(day => day.key));
    missingPaths = legs.filter(leg => (!leg.dayKey || withoutDayPath.has(leg.dayKey))
      && !hasDetailedSharePath(paths?.[leg.key], leg.stops)).length;
  }
  return { missingLegs, missingPaths, missingTolls };
}

export function shareRouteCoverage(snapshot: SnapshotMap) {
  return routeCoverage(snapshot, false);
}

// The private reader can render every segment independently across real road gaps.
export function hasCompletePrivateRoadbookMap(snapshot: SnapshotMap) {
  const { missingLegs, missingTolls, missingPaths } = routeCoverage(snapshot, true);
  return !missingLegs && !missingTolls && !missingPaths;
}

// The itinerary and existing recorded values always come from the target.
// A saved stop ID by itself does not identify the route to the next stop.
export function fillMissingShareRoutes<T extends SnapshotMap>(target: T, donor: SnapshotMap): T {
  const from = itinerary(donor), to = target === donor ? from : itinerary(target);
  const byCoordinates = new Map<string, Metric>();
  const originals = record(donor.legs);
  for (const leg of from.legs) {
    if (from.destinations.get(leg.id) !== leg.key) continue;
    const value = metric(originals?.[leg.id]), existing = byCoordinates.get(leg.key);
    byCoordinates.set(leg.key, {
      distance: existing?.distance ?? value.distance,
      duration: existing?.duration ?? value.duration,
      tolls: existing?.tolls ?? value.tolls,
    });
  }
  const donorPaths = record(donor.paths);
  const donorKeys = new Set([...from.days, ...from.legs].map(({ key }) => key));
  const metrics = record(target.legs), targetPaths = record(target.paths);
  const addedMetrics = new Map<string, object>(), addedPaths = new Map<string, [number, number][]>();
  for (const leg of to.legs) {
    const source = byCoordinates.get(leg.key);
    if (!source || to.destinations.get(leg.id) !== leg.key) continue;
    const original = record(metrics?.[leg.id]);
    const additions = Object.entries(source).filter(([name, value]) => number(value) && !number(original?.[name]));
    if (additions.length) addedMetrics.set(leg.id, { ...original, ...Object.fromEntries(additions) });
  }
  function reusePath(key: string, stops: ShareStop[]) {
    if (hasDetailedSharePath(targetPaths?.[key], stops)) return true;
    const path = donorKeys.has(key) ? donorPaths?.[key] : undefined;
    if (!hasDetailedSharePath(path, stops)) return false;
    addedPaths.set(key, path);
    return true;
  }
  const completeDays = new Set(to.days.filter(({ key, stops }) => reusePath(key, stops)).map(({ key }) => key));
  for (const leg of to.legs) {
    if (!leg.dayKey || !completeDays.has(leg.dayKey)) reusePath(leg.key, leg.stops);
  }
  if (!addedMetrics.size && !addedPaths.size) return target;
  return {
    ...target,
    ...(addedMetrics.size ? { legs: { ...metrics, ...Object.fromEntries(addedMetrics) } } : {}),
    ...(addedPaths.size ? { paths: { ...targetPaths, ...Object.fromEntries(addedPaths) } } : {}),
  };
}
