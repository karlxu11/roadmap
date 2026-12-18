export type RoutePoint = [number, number];

export function haversineDistance(from: RoutePoint, to: RoutePoint) {
  const earthRadius = 6_371_000;
  const toRadians = (degrees: number) => degrees * Math.PI / 180;
  const deltaLat = toRadians(to[1] - from[1]);
  const deltaLng = toRadians(to[0] - from[0]);
  const fromLat = toRadians(from[1]);
  const toLat = toRadians(to[1]);
  const value = Math.sin(deltaLat / 2) ** 2 + Math.cos(fromLat) * Math.cos(toLat) * Math.sin(deltaLng / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(value)));
}

export function cumulativeDistances(path: RoutePoint[]) {
  const distances = [0];
  for (let index = 1; index < path.length; index += 1) {
    distances.push(distances[index - 1] + haversineDistance(path[index - 1], path[index]));
  }
  return distances;
}

function nearestPointOnSegment(point: RoutePoint, start: RoutePoint, end: RoutePoint) {
  const latitudeScale = 111_320;
  const longitudeScale = latitudeScale * Math.cos(((start[1] + end[1] + point[1]) / 3) * Math.PI / 180);
  const pointX = (point[0] - start[0]) * longitudeScale;
  const pointY = (point[1] - start[1]) * latitudeScale;
  const endX = (end[0] - start[0]) * longitudeScale;
  const endY = (end[1] - start[1]) * latitudeScale;
  const squaredLength = endX ** 2 + endY ** 2;
  const ratio = squaredLength > 0 ? Math.max(0, Math.min(1, (pointX * endX + pointY * endY) / squaredLength)) : 0;
  const projected: RoutePoint = [start[0] + (end[0] - start[0]) * ratio, start[1] + (end[1] - start[1]) * ratio];
  return { distance: haversineDistance(point, projected), ratio };
}

export function routeProjector(path: RoutePoint[], maxDistanceToRoute: number) {
  const routeDistances = cumulativeDistances(path);
  // Group adjacent segments, retaining both endpoints at block boundaries.
  // Reject distant blocks before running exact projections and great-circle distances.
  const blocks: Array<{ start: number; end: number; west: number; east: number; north: number; south: number }> = [];
  for (let start = 0; start < path.length - 1; start += 32) {
    const end = Math.min(start + 32, path.length - 1);
    const points = path.slice(start, end + 1);
    const lngs = points.map(([lng]) => lng);
    const lats = points.map(([, lat]) => lat);
    blocks.push({ start, end, west: Math.min(...lngs), east: Math.max(...lngs), south: Math.min(...lats), north: Math.max(...lats) });
  }
  const radians = Math.PI / 180;
  const angle = maxDistanceToRoute / 6_371_000;
  const latRange = angle / radians + 1e-8;
  return (point: RoutePoint) => {
    const [lng, lat] = point;
    let distanceToRoute = Number.POSITIVE_INFINITY;
    let distanceFromStart = 0;
    const lngRange = Math.abs(lat) + latRange >= 90 ? 180
      : Math.asin(Math.min(1, Math.sin(angle) / Math.cos(lat * radians))) / radians + 1e-8;
    for (const block of blocks) {
      if (lat + latRange < block.south || lat - latRange > block.north) continue;
      const west = lng - lngRange;
      const east = lng + lngRange;
      if ((east < block.west || west > block.east)
        && east - 360 < block.west && west + 360 > block.east) continue;
      for (let index = block.start + 1; index <= block.end; index += 1) {
        const nearest = nearestPointOnSegment(point, path[index - 1], path[index]);
        if (nearest.distance < distanceToRoute) {
          distanceToRoute = nearest.distance;
          distanceFromStart = routeDistances[index - 1] + (routeDistances[index] - routeDistances[index - 1]) * nearest.ratio;
        }
      }
    }
    if (distanceToRoute > maxDistanceToRoute) return;
    return { distanceFromStart, distanceToRoute, fraction: distanceFromStart / (routeDistances.at(-1) || 1) };
  };
}
