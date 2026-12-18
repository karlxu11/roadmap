import { isNioSwap, type SwapStation } from "./nio.ts";
import { haversineDistance, routeProjector, type RoutePoint } from "./route-projection.ts";

export type SwapSettings = { rangeKm: number; start: number; reserve: number; afterSwap: number; minutes: number };
export const defaultSwapSettings: SwapSettings = { rangeKm: 400, start: 90, reserve: 15, afterSwap: 90, minutes: 10 };

const SEARCH_RADIUS = 30_000;
// Detour verification allows 15 km per station on average, so a dot more
// than ~12 km off-route almost never survives it. Keep such dots out of the
// DP (which is O(n^2)) unless a leg has nothing closer, so sparse areas
// keep their previous behaviour.
const MAX_CANDIDATE_OFFSET = 12_000;
const MAX_AVERAGE_DETOUR = 15_000;
const MAX_ATTEMPTS = 8;
// Match/route lookups are independent; run them concurrently but cap the
// burst so Amap rate limits are not tripped.
const REQUEST_CONCURRENCY = 6;
// Excluded stations are remembered by name plus a nearby point, not by an
// exact coordinate string: the NIO layer rounds to ~100 m and coordinates
// jitter between refreshes. 150 m absorbs that jitter without also
// excluding the opposite side of a service area (~300 m+ away).
const EXCLUDED_POINT_RADIUS = 150;
const EXCLUDED_NAME_RADIUS = 1_000;

export type ExcludedSwap = { name?: string; point: RoutePoint; station?: RoutePoint };

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  }));
  return results;
}

function normalizeExcluded(excluded: (ExcludedSwap | string)[]): ExcludedSwap[] {
  return excluded.map(entry => {
    if (typeof entry !== "string") return entry;
    const [lng, lat] = entry.split(",").map(Number);
    return { point: [lng, lat] as RoutePoint };
  }).filter(entry => entry.point.every(Number.isFinite));
}

export type SwapLeg = { distance: number; duration: number; path?: RoutePoint[] };
type Sources = {
  route: (from: SwapStation, to: SwapStation) => Promise<SwapLeg>;
  points: () => Promise<RoutePoint[]>;
  match: (point: RoutePoint) => Promise<SwapStation | null>;
};
type Candidate = { point: RoutePoint; after: number; position: number; offset: number };
export type SwapAddition = { station: SwapStation; after: number; point: RoutePoint };
type Arrival = { station: SwapStation; distance: number; percent: number; addition?: SwapAddition };
export type SwapPlan = {
  additions: SwapAddition[];
  arrivals: Arrival[];
  distance: number;
  distanceChange: number;
  timeChange: number;
};

export function validateSwapSettings(s: SwapSettings) {
  if (![s.rangeKm, s.start, s.reserve, s.afterSwap, s.minutes].every(Number.isInteger)
    || s.rangeKm < 50 || s.rangeKm > 1500 || s.start > 100 || s.afterSwap > 100
    || s.reserve < 0 || s.reserve >= 100 || s.minutes < 5 || s.minutes > 60)
    return "请输入整数。满电续航为 50–1500 公里，电量为 0–100%，每站停留 5–60 分钟。";
  if (s.start <= s.reserve || s.afterSwap <= s.reserve) return "出发电量和换电后电量都要高于预留电量。";
}

function candidatesAlongRoute(points: RoutePoint[], legs: SwapLeg[], stops: SwapStation[], begin: number, end: number) {
  const candidates: Candidate[] = [];
  let position = 0;
  for (let i = begin; i < end; i++) {
    const { path, distance } = legs[i];
    if (!distance) continue;
    if (!path || path.length < 2) throw new Error(`缺少「${stops[i].name}」出发的路线轨迹，请先补齐高德路线。`);
    const project = routeProjector(path, SEARCH_RADIUS);
    for (const point of points) {
      const hit = project(point);
      if (!hit) continue;
      // A service area may already be a waypoint. Keep nearby swaps, but avoid
      // inserting the same station again beside an existing swap.
      if ([stops[begin], stops[end]].some(stop => isNioSwap(stop.name)
        && haversineDistance(point, [stop.lng, stop.lat]) <= 150)) continue;
      candidates.push({ point, after: i, position: position + hit.fraction * distance, offset: hit.distanceToRoute });
    }
    position += distance;
  }
  // The same dot can be projected repeatedly (duplicate layer entries, or a
  // route that passes it twice on one leg). Keep the closest projection.
  const deduped = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = `${candidate.after}:${candidate.point[0]},${candidate.point[1]}`;
    const kept = deduped.get(key);
    if (!kept || candidate.offset < kept.offset) deduped.set(key, candidate);
  }
  const unique = [...deduped.values()];
  const near = unique.filter(c => c.offset <= MAX_CANDIDATE_OFFSET);
  const legsWithNear = new Set(near.map(c => c.after));
  // Legs with nothing near keep their closest few dots as a fallback.
  const fallback = unique
    .filter(c => c.offset > MAX_CANDIDATE_OFFSET && !legsWithNear.has(c.after))
    .sort((a, b) => a.offset - b.offset)
    .filter((c, i, all) => all.slice(0, i).filter(other => other.after === c.after).length < 3);
  return [...near, ...fallback].sort((a, b) => a.position - b.position);
}

// A swap resets available range. At each station we need only the best prefix
// ending there. Minimize stops first, then prefer short detours and some margin.
function propose(candidates: Candidate[], distance: number, firstRange: number, swapRange: number) {
  const nodes = [{ position: 0, offset: 0 }, ...candidates, { position: distance, offset: 0 }];
  const counts = nodes.map(() => Infinity);
  const costs = nodes.map(() => Infinity);
  const previous = nodes.map(() => -1);
  counts[0] = costs[0] = 0;
  for (let i = 1; i < nodes.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      const gap = nodes[i].position - nodes[j].position;
      if (gap > Math.max(firstRange, swapRange)) break;
      const budget = j === 0 ? firstRange : swapRange;
      const estimate = gap + nodes[j].offset + nodes[i].offset;
      if (!Number.isFinite(counts[j]) || estimate > budget || (i < nodes.length - 1 && j && gap < 500)) continue;
      const cost = costs[j] + nodes[i].offset * 2 + 5_000 * (estimate / budget) ** 2 + Math.max(0, estimate - budget * 0.95);
      if (counts[j] + 1 < counts[i] || (counts[j] + 1 === counts[i] && cost < costs[i])) {
        counts[i] = counts[j] + 1;
        costs[i] = cost;
        previous[i] = j;
      }
    }
  }
  if (previous.at(-1) === -1) return null;
  const selected: Candidate[] = [];
  for (let i = previous.at(-1)!; i > 0; i = previous[i]) selected.unshift(candidates[i - 1]);
  return selected;
}

export function insertSwaps<T>(stops: T[], additions: SwapAddition[], create: (station: SwapStation) => T) {
  return stops.flatMap((stop, i) => [stop, ...additions.filter(a => a.after === i).map(a => create(a.station))]);
}

// Service areas often have one dot on each side. A few metres of coordinate
// rounding can reverse their order, so compare the actual drive through both.
async function compareSides(stops: SwapStation[], candidates: Candidate[], additions: SwapAddition[], sources: Sources) {
  for (let i = 0; i < additions.length; i++) {
    const current = additions[i];
    if (!/服务区|停车区/.test(current.station.name + current.station.area)) continue;
    const other = candidates.find(c => c.after === current.after && c.point !== current.point
      && haversineDistance(current.point, c.point) < 800);
    if (!other || additions.some(a => a.point === other.point)) continue;
    const alternative = await sources.match(other.point);
    if (!alternative || !isNioSwap(alternative.name)
      || (current.station.lng === alternative.lng && current.station.lat === alternative.lat)) continue;
    const prev = additions[i - 1], next = additions[i + 1];
    const from = prev?.after === current.after ? prev.station : stops[current.after];
    const to = next?.after === current.after ? next.station : stops[current.after + 1];
    const via = async (station: SwapStation) => {
      const [inbound, outbound] = await Promise.all([sources.route(from, station), sources.route(station, to)]);
      return inbound.distance + outbound.distance;
    };
    const [alternativeDistance, currentDistance] = await Promise.all([via(alternative), via(current.station)]);
    if (alternativeDistance < currentDistance) {
      additions[i] = { station: alternative, after: current.after, point: other.point };
    }
  }
}

type Section = { stops: SwapStation[]; base: SwapLeg[]; begin: number; end: number; initial: number };

async function verifySection(
  { stops, base, begin, end, initial }: Section, settings: SwapSettings, additions: SwapAddition[], sources: Sources,
): Promise<SwapPlan | { rejected: RoutePoint }> {
  const metresPerPercent = settings.rangeKm * 10;
  const arrivals: Arrival[] = [];
  let driven = 0, distance = 0, distanceChange = 0, timeChange = additions.length * settings.minutes * 60;
  let charge = initial;
  // Every sub-leg is independent of the charge bookkeeping, so fetch them
  // concurrently up front and then walk them in order.
  const subLegs = new Map<string, SwapLeg>();
  const requests: { key: string; from: SwapStation; to: SwapStation }[] = [];
  for (let i = begin; i < end; i++) {
    const inserts = additions.filter(a => a.after === i);
    let from = stops[i];
    inserts.forEach((addition, index) => {
      requests.push({ key: `${i}:${index}`, from, to: addition.station });
      from = addition.station;
    });
    if (inserts.length) requests.push({ key: `${i}:${inserts.length}`, from, to: stops[i + 1] });
  }
  await mapLimit(requests, REQUEST_CONCURRENCY, async ({ key, from, to }) => {
    subLegs.set(key, await sources.route(from, to));
  });
  for (let i = begin; i < end; i++) {
    const inserts = additions.filter(a => a.after === i);
    let legDistance = 0;
    timeChange -= base[i].duration;
    for (const [index, addition] of [...inserts, undefined].entries()) {
      const to = addition?.station ?? stops[i + 1];
      const leg = inserts.length ? subLegs.get(`${i}:${index}`)! : base[i];
      legDistance += leg.distance;
      driven += leg.distance;
      timeChange += leg.duration;
      if (driven > (charge - settings.reserve) * metresPerPercent) {
        const rejected = addition?.point ?? arrivals.at(-1)?.addition?.point;
        if (!rejected) throw new Error("复算后的里程超出可用续航，请调整行程。");
        return { rejected };
      }
      if (addition || i + 1 === end) {
        const percent = charge - driven / metresPerPercent;
        arrivals.push({ station: to, distance: driven, percent, addition });
        driven = 0;
        // Swapping never lowers the battery: arriving above the after-swap
        // level keeps the higher charge for the next stretch.
        charge = Math.max(percent, settings.afterSwap);
      }
    }
    const detour = legDistance - base[i].distance;
    if (inserts.length && detour > MAX_AVERAGE_DETOUR * inserts.length) {
      // Try replacing the farthest dot on this original leg first.
      const project = routeProjector(base[i].path ?? [], SEARCH_RADIUS);
      const worst = inserts.reduce((a, b) => (project(a.point)?.distanceToRoute ?? 0)
        >= (project(b.point)?.distanceToRoute ?? 0) ? a : b);
      return { rejected: worst.point };
    }
    distance += legDistance;
    distanceChange += detour;
  }
  return { additions, arrivals, distance, distanceChange, timeChange };
}

export async function planSwaps(
  stops: SwapStation[], settings: SwapSettings, sources: Sources, excluded: (ExcludedSwap | string)[] = [],
): Promise<SwapPlan> {
  const issue = validateSwapSettings(settings);
  if (issue) throw new Error(issue);
  if (stops.length < 2) throw new Error("请先添加出发点和目的地。");
  const metresPerPercent = settings.rangeKm * 10;
  const swapRange = (settings.afterSwap - settings.reserve) * metresPerPercent;
  const skipped = normalizeExcluded(excluded);
  const base = await mapLimit(stops.slice(1), REQUEST_CONCURRENCY,
    (_, i) => sources.route(stops[i], stops[i + 1]));
  const plan: SwapPlan = { additions: [], arrivals: [], distance: 0, distanceChange: 0, timeChange: 0 };
  let points: RoutePoint[] | undefined;
  let begin = 0;
  let initial = settings.start;
  // Partition at existing swaps only. Ordinary stops never reset the battery.
  for (let end = 1; end < stops.length; end++) {
    if (end !== stops.length - 1 && !isNioSwap(stops[end].name)) continue;
    const firstRange = (initial - settings.reserve) * metresPerPercent;
    const distance = base.slice(begin, end).reduce((sum, leg) => sum + leg.distance, 0);
    let candidates: Candidate[] = [];
    if (distance > firstRange) {
      points ??= (await sources.points())
        .filter(p => !skipped.some(entry => haversineDistance(p, entry.point) <= EXCLUDED_POINT_RADIUS));
      candidates = candidatesAlongRoute(points, base, stops, begin, end);
    }
    let verified = false;
    // Avoid a large matrix of driving requests. Recheck only proposed routes,
    // replacing unmatched dots or stations that require a long U-turn.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const selected = propose(candidates, distance, firstRange, swapRange);
      if (!selected) break;
      const stations = await mapLimit(selected, REQUEST_CONCURRENCY,
        candidate => sources.match(candidate.point));
      const additions: SwapAddition[] = [];
      let rejected: RoutePoint | undefined;
      for (const [index, candidate] of selected.entries()) {
        const station = stations[index];
        // A named exclusion also catches the same station when its layer
        // dot has drifted beyond the point radius above.
        // Name alone is not enough: both sides of a service area can share
        // it. Compare the matched station's own coordinates when known.
        const skippedStation = station && skipped.some(entry => entry.name
          && entry.name === station.name
          && (entry.station
            ? haversineDistance([station.lng, station.lat], entry.station) <= EXCLUDED_POINT_RADIUS
            : haversineDistance(candidate.point, entry.point) <= EXCLUDED_NAME_RADIUS));
        if (!station || !isNioSwap(station.name) || skippedStation) {
          rejected = candidate.point;
          break;
        }
        additions.push({ station, after: candidate.after, point: candidate.point });
      }
      if (!rejected) {
        await compareSides(stops, candidates, additions, sources);
        const result = await verifySection({ stops, base, begin, end, initial }, settings, additions, sources);
        if ("rejected" in result) rejected = result.rejected;
        else {
          plan.arrivals.push(...result.arrivals);
          plan.additions.push(...result.additions);
          plan.distance += result.distance;
          plan.distanceChange += result.distanceChange;
          plan.timeChange += result.timeChange;
          verified = true;
          break;
        }
      }
      candidates = candidates.filter(c => c.point !== rejected);
    }
    if (!verified) {
      throw new Error(`从「${stops[begin].name}」到「${stops[end].name}」约 ${Math.round(distance / 1000)} 公里，未找到既能保持预留电量、又能将每站平均绕行控制在 ${MAX_AVERAGE_DETOUR / 1000} 公里内的方案。请在蔚来 App 核对站点，或安排途中充电。`);
    }
    // Arriving at an existing swap above the after-swap level keeps the
    // higher charge into the next section instead of being reset down.
    initial = Math.max(plan.arrivals.at(-1)?.percent ?? settings.afterSwap, settings.afterSwap);
    begin = end;
  }
  return plan;
}
