export type RoutePathPoint = [number, number];

export function normalizeRoutePath(value: unknown) {
  if (!Array.isArray(value)) return [] as RoutePathPoint[];
  return value.filter((point): point is RoutePathPoint => Array.isArray(point)
    && point.length >= 2
    && Number.isFinite(point[0])
    && Number.isFinite(point[1]));
}

export function hasDrawableRoutePath(path: RoutePathPoint[] | undefined) {
  return Boolean(path && path.length >= 2);
}

export function combineRoutePaths(paths: Array<RoutePathPoint[] | undefined>) {
  if (!paths.length || paths.some((path) => !hasDrawableRoutePath(path))) return [] as RoutePathPoint[];
  const combined: RoutePathPoint[] = [];
  paths.forEach((path) => {
    const startIndex = combined.length ? 1 : 0;
    for (let index = startIndex; index < path!.length; index += 1) combined.push(path![index]);
  });
  return combined;
}

export function projectRoutePaths(paths: RoutePathPoint[][], markerStops: { lng: number; lat: number }[], boundaryStops = markerStops) {
  let minLng = Infinity;
  let maxLng = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let pointCount = 0;
  function include(lng: number, lat: number) {
    minLng = Math.min(minLng, lng);
    maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat);
    maxLat = Math.max(maxLat, lat);
    pointCount++;
  }
  for (const path of paths) for (const [lng, lat] of path) include(lng, lat);
  for (const stop of boundaryStops) include(stop.lng, stop.lat);
  if (pointCount < 2) return { lines: [] as string[], markers: [] as { x: number; y: number }[] };

  const lngRange = Math.max(maxLng - minLng, 0.000001);
  const latRange = Math.max(maxLat - minLat, 0.000001);
  function project(lng: number, lat: number) {
    return { x: 8 + ((lng - minLng) / lngRange) * 84, y: 92 - ((lat - minLat) / latRange) * 84 };
  }
  const lines = paths.map((path) => {
    const step = Math.max(1, Math.ceil(path.length / 280));
    return path.filter((_, i) => i % step === 0 || i === path.length - 1).map(([lng, lat]) => {
      const { x, y } = project(lng, lat);
      return `${x},${y}`;
    }).join(" ");
  });
  return { lines, markers: markerStops.map(({ lng, lat }) => project(lng, lat)) };
}

export function joinRecordedSegments(segments: (RoutePathPoint[] | undefined)[]) {
  const joined: RoutePathPoint[] = [];
  for (const segment of segments) {
    if (!segment || segment.length < 2) return [];
    const previous = joined.at(-1);
    const first = segment[0];
    if (previous) {
      const longitudeScale = Math.cos((first[1] + previous[1]) * Math.PI / 360);
      const gapMetres = 111_195 * Math.hypot((first[0] - previous[0]) * longitudeScale, first[1] - previous[1]);
      if (gapMetres > 1) return [];
    }
    const duplicate = previous && previous[0] === first[0] && previous[1] === first[1];
    for (let i = duplicate ? 1 : 0; i < segment.length; i++) joined.push(segment[i]);
  }
  return joined;
}
