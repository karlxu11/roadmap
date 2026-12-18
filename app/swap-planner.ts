import { isNioSwap, type SwapStation } from "./nio.ts";
import { haversineDistance, routeProjector, type RoutePoint } from "./route-projection.ts";

export type SwapSettings = {
  rangeKm: number;
  start: number;
  reserve: number;
  afterSwap: number;
  minutes: number;
  /** Energy factor in percent (70-110, default 100): effective range is rangeKm * factor / 100. */
  factor?: number;
  /** Average detour allowed per added station, in km (default 15). */
  maxDetourKm?: number;
  /** Optional departure clock time, "HH:MM". */
  departure?: string;
};
export const defaultSwapSettings: SwapSettings = {
  rangeKm: 400, start: 90, reserve: 15, afterSwap: 90, minutes: 10, factor: 100, maxDetourKm: 15,
};

export type SwapPlanMode = "fewest" | "fastest" | "margin";
export type SwapRemedy = { label: string; patch: Partial<SwapSettings> };
export type SwapDiagnosis = {
  /**
   * How far the longest stretch without a usable station overshoots the
   * usable range, in km (0 when the failure is not a range gap, e.g. every
   * candidate needs too much detour).
   */
  gapKm: number;
  remedies: SwapRemedy[];
};

export class SwapPlanError extends Error {
  diagnosis?: SwapDiagnosis;
  constructor(message: string, diagnosis?: SwapDiagnosis) {
    super(message);
    this.name = "SwapPlanError";
    this.diagnosis = diagnosis;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const SEARCH_RADIUS = 30_000;
// Detour verification allows maxDetourKm per station on average, so a dot
// more than ~80% of that off-route almost never survives it. Keep such dots
// out of the DP (which is O(n^2)) unless a leg has nothing closer, so sparse
// areas keep their previous behaviour.
const CANDIDATE_OFFSET_RATIO = 0.8;
const MAX_ATTEMPTS = 8;
// The DP works from projected positions, not driven distances, so its range
// estimate carries a conservative factor; verification uses real legs.
const DP_CONSERVATIVE_FACTOR = 1.05;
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
export type SwapArrival = {
  station: SwapStation;
  /** Driven metres since the previous arrival (addition or section end). */
  distance: number;
  percent: number;
  /** Arrival percent if consumption is 10% worse / 10% better than estimated. */
  percentLow: number;
  percentHigh: number;
  /** Minutes from departure, including swap stays before this arrival. */
  etaMinutes: number;
  /** Clock time "HH:MM" when settings.departure is set (wraps past midnight). */
  clock?: string;
  addition?: SwapAddition;
};
export type SwapPlan = {
  additions: SwapAddition[];
  arrivals: SwapArrival[];
  distance: number;
  distanceChange: number;
  timeChange: number;
  /** Lowest arrival percent across the whole plan. */
  minPercent: number;
};
export type SwapPlanOption = { id: SwapPlanMode; label: string; plan: SwapPlan };

function effectiveMetresPerPercent(settings: SwapSettings) {
  return settings.rangeKm * (settings.factor ?? 100) / 100 * 10;
}

function maxDetourMetres(settings: SwapSettings) {
  return (settings.maxDetourKm ?? 15) * 1000;
}

// Average-speed consumption correction, relative to the 80 km/h baseline the
// range figure is assumed to be measured at. Clamped outside 60-120 km/h.
const SPEED_CONSUMPTION: [number, number][] = [[60, 0.95], [80, 1], [100, 1.12], [120, 1.3]];
export function consumptionFactorForSpeed(speedKmh: number) {
  if (!Number.isFinite(speedKmh)) return 1;
  if (speedKmh <= SPEED_CONSUMPTION[0][0]) return SPEED_CONSUMPTION[0][1];
  for (let i = 1; i < SPEED_CONSUMPTION.length; i++) {
    const [speed, factor] = SPEED_CONSUMPTION[i];
    if (speedKmh <= speed) {
      const [prevSpeed, prevFactor] = SPEED_CONSUMPTION[i - 1];
      return prevFactor + (factor - prevFactor) * (speedKmh - prevSpeed) / (speed - prevSpeed);
    }
  }
  return SPEED_CONSUMPTION.at(-1)![1];
}

function clockText(departure: string, etaMinutes: number) {
  const [hours, minutes] = departure.split(":").map(Number);
  const total = ((hours * 60 + minutes + Math.round(etaMinutes)) % 1440 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export function validateSwapSettings(s: SwapSettings) {
  if (![s.rangeKm, s.start, s.reserve, s.afterSwap, s.minutes].every(Number.isInteger)
    || s.rangeKm < 50 || s.rangeKm > 1500 || s.start > 100 || s.afterSwap > 100
    || s.reserve < 0 || s.reserve >= 100 || s.minutes < 5 || s.minutes > 60)
    return "请输入整数。满电续航为 50–1500 公里，电量为 0–100%，每站停留 5–60 分钟。";
  if (s.factor !== undefined && (!Number.isInteger(s.factor) || s.factor < 70 || s.factor > 110))
    return "能耗系数请输入 70–110 的整数。";
  if (s.maxDetourKm !== undefined && (!Number.isFinite(s.maxDetourKm) || s.maxDetourKm <= 0 || s.maxDetourKm > 50))
    return "每站平均绕行上限请输入大于 0、最多 50 公里。";
  if (s.departure !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.departure))
    return "出发时间请按 HH:MM 填写。";
  if (s.start <= s.reserve || s.afterSwap <= s.reserve) return "出发电量和换电后电量都要高于预留电量。";
}

function candidatesAlongRoute(
  points: RoutePoint[], legs: SwapLeg[], stops: SwapStation[], begin: number, end: number, maxDetourKm: number,
) {
  const candidates: Candidate[] = [];
  let position = 0;
  for (let i = begin; i < end; i++) {
    const { path, distance } = legs[i];
    if (!distance) continue;
    if (!path || path.length < 2) throw new SwapPlanError(`缺少「${stops[i].name}」出发的路线轨迹，请先补齐高德路线。`);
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
  const maxCandidateOffset = Math.min(SEARCH_RADIUS, maxDetourKm * 1000 * CANDIDATE_OFFSET_RATIO);
  const near = unique.filter(c => c.offset <= maxCandidateOffset);
  const legsWithNear = new Set(near.map(c => c.after));
  // Legs with nothing near keep their closest few dots as a fallback.
  const fallback = unique
    .filter(c => c.offset > maxCandidateOffset && !legsWithNear.has(c.after))
    .sort((a, b) => a.offset - b.offset)
    .filter((c, i, all) => all.slice(0, i).filter(other => other.after === c.after).length < 3);
  return [...near, ...fallback].sort((a, b) => a.position - b.position);
}

type DpNode = { position: number; offset: number };

function transitionCost(mode: SwapPlanMode, offset: number, estimate: number, budget: number) {
  const utilization = estimate / budget;
  if (mode === "fastest") {
    // Minimize deviation from the route; the utilization term is only a
    // sub-metre tie-breaker between equally close stations.
    return offset * 2 + 0.001 * utilization ** 2;
  }
  if (mode === "margin") {
    // Penalize stretches that use most of the usable range; the fourth
    // power makes one tight stretch cost more than two relaxed ones.
    return utilization ** 4 + offset * 1e-9;
  }
  return offset * 2 + 5_000 * utilization ** 2 + Math.max(0, estimate - budget * 0.95);
}

// A swap resets available range. At each station we need only the best prefix
// ending there. Minimize stops first, then prefer short detours and some margin.
function proposeFewest(nodes: DpNode[], firstRange: number, swapRange: number) {
  const counts = nodes.map(() => Infinity);
  const costs = nodes.map(() => Infinity);
  const previous = nodes.map(() => -1);
  counts[0] = costs[0] = 0;
  for (let i = 1; i < nodes.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      const gap = nodes[i].position - nodes[j].position;
      if (gap * DP_CONSERVATIVE_FACTOR > Math.max(firstRange, swapRange)) break;
      const budget = j === 0 ? firstRange : swapRange;
      const estimate = (gap + nodes[j].offset + nodes[i].offset) * DP_CONSERVATIVE_FACTOR;
      if (!Number.isFinite(counts[j]) || estimate > budget || (i < nodes.length - 1 && j && gap < 500)) continue;
      const count = counts[j] + (i < nodes.length - 1 ? 1 : 0);
      const cost = costs[j] + transitionCost("fewest", nodes[i].offset, estimate, budget);
      if (count < counts[i] || (count === counts[i] && cost < costs[i])) {
        counts[i] = count;
        costs[i] = cost;
        previous[i] = j;
      }
    }
  }
  if (previous.at(-1) === -1 && nodes.length > 1) return null;
  return { counts, previous };
}

// Fastest/margin may use one stop more than the fewest possible. That needs a
// DP state per stop count: the cheapest prefix ending at a station with k
// stops does not dominate a slightly costlier one with k-1 stops, because the
// count cap binds later. Dominated states (more stops and no cheaper) are
// pruned, which keeps the frontier small.
function proposeCapped(
  nodes: DpNode[], firstRange: number, swapRange: number, mode: SwapPlanMode, cap: number,
) {
  type State = { cost: number; prevNode: number; prevCount: number };
  const states: Map<number, State>[] = nodes.map(() => new Map());
  states[0].set(0, { cost: 0, prevNode: -1, prevCount: 0 });
  for (let i = 1; i < nodes.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      const gap = nodes[i].position - nodes[j].position;
      if (gap * DP_CONSERVATIVE_FACTOR > Math.max(firstRange, swapRange)) break;
      const budget = j === 0 ? firstRange : swapRange;
      const estimate = (gap + nodes[j].offset + nodes[i].offset) * DP_CONSERVATIVE_FACTOR;
      if (estimate > budget || (i < nodes.length - 1 && j && gap < 500)) continue;
      for (const [count, state] of states[j]) {
        const nextCount = count + (i < nodes.length - 1 ? 1 : 0);
        if (nextCount > cap) continue;
        const cost = state.cost + transitionCost(mode, nodes[i].offset, estimate, budget);
        const kept = states[i].get(nextCount);
        if (!kept || cost < kept.cost) states[i].set(nextCount, { cost, prevNode: j, prevCount: count });
      }
    }
    // Prune dominated states: sorted by count, costs must strictly decrease.
    let bestCost = Infinity;
    for (const count of [...states[i].keys()].sort((a, b) => a - b)) {
      const state = states[i].get(count)!;
      if (state.cost >= bestCost) states[i].delete(count);
      else bestCost = state.cost;
    }
  }
  const final = states.at(-1)!;
  if (!final.size) return null;
  let count = [...final.entries()].reduce((a, b) => (b[1].cost < a[1].cost ? b : a))[0];
  const selected: number[] = [];
  for (let node = nodes.length - 1; node > 0;) {
    const state = states[node].get(count)!;
    if (node < nodes.length - 1) selected.unshift(node);
    count = state.prevCount;
    node = state.prevNode;
  }
  return selected;
}

function propose(
  candidates: Candidate[], distance: number, firstRange: number, swapRange: number, mode: SwapPlanMode = "fewest",
) {
  // A section that fits without additions is verified against real legs, so
  // the conservative DP estimate must not reject it at the exact limit.
  if (!candidates.length) return distance <= firstRange ? [] : null;
  const nodes: DpNode[] = [{ position: 0, offset: 0 }, ...candidates, { position: distance, offset: 0 }];
  const fewest = proposeFewest(nodes, firstRange, swapRange);
  if (!fewest) return null;
  if (mode === "fewest") {
    const selected: Candidate[] = [];
    for (let i = fewest.previous.at(-1)!; i > 0; i = fewest.previous[i]) selected.unshift(candidates[i - 1]);
    return selected;
  }
  const cap = fewest.counts.at(-1)! + 1;
  const indices = proposeCapped(nodes, firstRange, swapRange, mode, cap);
  return indices?.map(i => candidates[i - 1]) ?? null;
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
type SectionResult = SwapPlan & { etaEnd: number };

async function verifySection(
  { stops, base, begin, end, initial }: Section, settings: SwapSettings,
  additions: SwapAddition[], sources: Sources, etaStart: number,
): Promise<SectionResult | { rejected: RoutePoint } | { unreachable: true }> {
  const metresPerPercent = effectiveMetresPerPercent(settings);
  const arrivals: SwapArrival[] = [];
  let driven = 0, consumed = 0, distance = 0, distanceChange = 0;
  let timeChange = additions.length * settings.minutes * 60;
  let charge = initial;
  let elapsed = etaStart;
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
      // Consumption is charged per sub-leg at that sub-leg's average speed.
      const speedKmh = leg.duration > 0 ? leg.distance / leg.duration * 3.6 : 80;
      consumed += leg.distance * consumptionFactorForSpeed(speedKmh);
      elapsed += leg.duration / 60;
      timeChange += leg.duration;
      if (consumed > (charge - settings.reserve) * metresPerPercent + 1e-9) {
        const rejected = addition?.point ?? arrivals.at(-1)?.addition?.point;
        if (!rejected) return { unreachable: true };
        return { rejected };
      }
      if (addition || i + 1 === end) {
        const percent = charge - consumed / metresPerPercent;
        const clamp = (value: number) => Math.min(100, Math.max(0, value));
        arrivals.push({
          station: to,
          distance: driven,
          percent,
          percentLow: clamp(charge - consumed * 1.1 / metresPerPercent),
          percentHigh: clamp(charge - consumed * 0.9 / metresPerPercent),
          etaMinutes: Math.round(elapsed * 100) / 100,
          ...(settings.departure ? { clock: clockText(settings.departure, elapsed) } : {}),
          addition,
        });
        driven = 0;
        consumed = 0;
        // Swapping never lowers the battery: arriving above the after-swap
        // level keeps the higher charge for the next stretch.
        charge = Math.max(percent, settings.afterSwap);
        // The stay at this station counts towards later arrivals, not this one.
        if (addition) elapsed += settings.minutes;
      }
    }
    const detour = legDistance - base[i].distance;
    if (inserts.length && detour > maxDetourMetres(settings) * inserts.length) {
      // Try replacing the farthest dot on this original leg first.
      const project = routeProjector(base[i].path ?? [], SEARCH_RADIUS);
      const worst = inserts.reduce((a, b) => (project(a.point)?.distanceToRoute ?? 0)
        >= (project(b.point)?.distanceToRoute ?? 0) ? a : b);
      return { rejected: worst.point };
    }
    distance += legDistance;
    distanceChange += detour;
  }
  return {
    additions, arrivals, distance, distanceChange, timeChange,
    minPercent: Math.min(...arrivals.map(a => a.percent)),
    etaEnd: elapsed,
  };
}

// Planning the three modes (and probing remedies after a failure) re-asks for
// the same legs, matches and station layer. Memoize within one top-level
// call so callers without their own cache do not pay for them repeatedly.
function memoizeSources(sources: Sources): Sources {
  let points: Promise<RoutePoint[]> | undefined;
  const routes = new Map<string, Promise<SwapLeg>>();
  const matches = new Map<string, Promise<SwapStation | null>>();
  return {
    route(from, to) {
      const key = JSON.stringify([from.lng, from.lat, from.name, to.lng, to.lat, to.name]);
      let leg = routes.get(key);
      if (!leg) routes.set(key, leg = sources.route(from, to));
      return leg;
    },
    points() {
      points ??= sources.points();
      return points;
    },
    match(point) {
      const key = point.join(",");
      let station = matches.get(key);
      if (!station) matches.set(key, station = sources.match(point));
      return station;
    },
  };
}

type SectionFailureInfo = {
  begin: number; end: number; distance: number; initial: number; candidates: Candidate[];
};
class SectionFailure extends SwapPlanError {
  failure: SectionFailureInfo;
  constructor(message: string, failure: SectionFailureInfo) {
    super(message);
    this.failure = failure;
  }
}

async function planInternal(
  stops: SwapStation[], settings: SwapSettings, sources: Sources,
  excluded: (ExcludedSwap | string)[], mode: SwapPlanMode,
): Promise<SwapPlan> {
  const issue = validateSwapSettings(settings);
  if (issue) throw new SwapPlanError(issue);
  if (stops.length < 2) throw new SwapPlanError("请先添加出发点和目的地。");
  const metresPerPercent = effectiveMetresPerPercent(settings);
  const swapRange = (settings.afterSwap - settings.reserve) * metresPerPercent;
  const skipped = normalizeExcluded(excluded);
  const base = await mapLimit(stops.slice(1), REQUEST_CONCURRENCY,
    (_, i) => sources.route(stops[i], stops[i + 1]));
  const plan: SwapPlan = {
    additions: [], arrivals: [], distance: 0, distanceChange: 0, timeChange: 0, minPercent: settings.start,
  };
  let points: RoutePoint[] | undefined;
  let begin = 0;
  let initial = settings.start;
  let etaStart = 0;
  // Partition at existing swaps only. Ordinary stops never reset the battery.
  // The mode applies to every section; fastest/margin may add one stop per
  // section beyond that section's fewest.
  for (let end = 1; end < stops.length; end++) {
    if (end !== stops.length - 1 && !isNioSwap(stops[end].name)) continue;
    const firstRange = (initial - settings.reserve) * metresPerPercent;
    const distance = base.slice(begin, end).reduce((sum, leg) => sum + leg.distance, 0);
    let original: Candidate[] = [];
    if (distance > firstRange) {
      points ??= (await sources.points())
        .filter(p => !skipped.some(entry => haversineDistance(p, entry.point) <= EXCLUDED_POINT_RADIUS));
      original = candidatesAlongRoute(points, base, stops, begin, end, settings.maxDetourKm ?? 15);
    }
    let candidates = original;
    const unusablePoints = new Set<RoutePoint>();
    let verified = false;
    let unreachable = false;
    // Avoid a large matrix of driving requests. Recheck only proposed routes,
    // replacing unmatched dots or stations that require a long U-turn.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const selected = propose(candidates, distance, firstRange, swapRange, mode);
      if (!selected) break;
      const stations = await mapLimit(selected, REQUEST_CONCURRENCY,
        candidate => sources.match(candidate.point));
      const additions: SwapAddition[] = [];
      let rejected: RoutePoint | undefined;
      let rejectedUnusable = false;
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
          rejectedUnusable = true;
          break;
        }
        additions.push({ station, after: candidate.after, point: candidate.point });
      }
      if (!rejected) {
        await compareSides(stops, candidates, additions, sources);
        const result = await verifySection({ stops, base, begin, end, initial }, settings, additions, sources, etaStart);
        if ("rejected" in result) rejected = result.rejected;
        else if ("unreachable" in result) {
          // No addition was proposed (the section fits on paper) yet the
          // speed-corrected consumption breaks the reserve. Removing
          // candidates cannot help; there are none in play.
          unreachable = true;
          break;
        } else {
          plan.arrivals.push(...result.arrivals);
          plan.additions.push(...result.additions);
          plan.distance += result.distance;
          plan.distanceChange += result.distanceChange;
          plan.timeChange += result.timeChange;
          etaStart = result.etaEnd + (end < stops.length - 1 ? settings.minutes : 0);
          verified = true;
          break;
        }
      }
      if (rejectedUnusable) unusablePoints.add(rejected);
      candidates = candidates.filter(c => c.point !== rejected);
    }
    if (!verified) {
      const message = unreachable
        ? "复算后的里程超出可用续航，请调整行程。"
        : `从「${stops[begin].name}」到「${stops[end].name}」约 ${Math.round(distance / 1000)} 公里，未找到既能保持预留电量、又能将每站平均绕行控制在 ${settings.maxDetourKm ?? 15} 公里内的方案。请在蔚来 App 核对站点，或安排途中充电。`;
      throw new SectionFailure(message, {
        begin, end, distance, initial,
        candidates: original.filter(c => !unusablePoints.has(c.point)),
      });
    }
    // Arriving at an existing swap above the after-swap level keeps the
    // higher charge into the next section instead of being reset down.
    initial = Math.max(plan.arrivals.at(-1)?.percent ?? settings.afterSwap, settings.afterSwap);
    begin = end;
  }
  if (plan.arrivals.length) plan.minPercent = Math.min(...plan.arrivals.map(a => a.percent));
  return plan;
}

// Remedies are only offered when re-planning with the patch actually
// succeeds, so a button in the UI never leads to the same failure. Probes go
// through the memoized sources, so they mostly reuse earlier lookups.
async function diagnose(
  failure: SectionFailureInfo, stops: SwapStation[], settings: SwapSettings,
  sources: Sources, excluded: (ExcludedSwap | string)[], mode: SwapPlanMode,
): Promise<SwapDiagnosis> {
  const metresPerPercent = effectiveMetresPerPercent(settings);
  const firstRange = (failure.initial - settings.reserve) * metresPerPercent;
  const swapRange = (settings.afterSwap - settings.reserve) * metresPerPercent;
  const nodes: DpNode[] = [
    { position: 0, offset: 0 }, ...failure.candidates, { position: failure.distance, offset: 0 },
  ];
  let excess = 0;
  for (let i = 1; i < nodes.length; i++) {
    const estimate = (nodes[i].position - nodes[i - 1].position
      + nodes[i - 1].offset + nodes[i].offset) * DP_CONSERVATIVE_FACTOR;
    excess = Math.max(excess, estimate - (i === 1 ? firstRange : swapRange));
  }
  const remedies: SwapRemedy[] = [];
  const succeeds = async (patch: Partial<SwapSettings>) => {
    try {
      await planInternal(stops, { ...settings, ...patch }, sources, excluded, mode);
      return true;
    } catch {
      return false;
    }
  };
  if (settings.reserve > 0) {
    // Success is monotone in lowering the reserve (budgets only grow), so
    // binary-search the highest reserve that still gets through.
    let found: number | undefined;
    if (await succeeds({ reserve: settings.reserve - 1 })) {
      found = settings.reserve - 1;
    } else if (settings.reserve > 1 && await succeeds({ reserve: 0 })) {
      let lo = 0, hi = settings.reserve - 1;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (await succeeds({ reserve: mid })) lo = mid;
        else hi = mid;
      }
      found = lo;
    }
    if (found !== undefined) {
      remedies.push({ label: `预留电量降到 ${found}%`, patch: { reserve: found } });
    }
  }
  if ((settings.maxDetourKm ?? 15) < 25 && await succeeds({ maxDetourKm: 25 })) {
    remedies.push({ label: "放宽绕行到每站平均 25 公里", patch: { maxDetourKm: 25 } });
  }
  return { gapKm: Math.round(Math.max(0, excess) / 100) / 10, remedies };
}

async function withDiagnosis<T>(
  run: () => Promise<T>, stops: SwapStation[], settings: SwapSettings,
  sources: Sources, excluded: (ExcludedSwap | string)[], mode: SwapPlanMode,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SectionFailure) {
      let diagnosis: SwapDiagnosis | undefined;
      try {
        diagnosis = await diagnose(err.failure, stops, settings, sources, excluded, mode);
      } catch { /* Diagnosis is best-effort; never mask the real failure. */ }
      throw new SwapPlanError(err.message, diagnosis);
    }
    throw err;
  }
}

export async function planSwaps(
  stops: SwapStation[], settings: SwapSettings, sources: Sources, excluded: (ExcludedSwap | string)[] = [],
): Promise<SwapPlan> {
  const memoized = memoizeSources(sources);
  return withDiagnosis(
    () => planInternal(stops, settings, memoized, excluded, "fewest"),
    stops, settings, memoized, excluded, "fewest",
  );
}

const PLAN_MODES: { id: SwapPlanMode; label: string }[] = [
  { id: "fewest", label: "最少换电" },
  { id: "fastest", label: "最快" },
  { id: "margin", label: "余量最大" },
];

export async function planSwapOptions(
  stops: SwapStation[], settings: SwapSettings, sources: Sources, excluded: (ExcludedSwap | string)[] = [],
): Promise<SwapPlanOption[]> {
  const memoized = memoizeSources(sources);
  const options: SwapPlanOption[] = [];
  const seen = new Set<string>();
  let firstError: unknown;
  for (const { id, label } of PLAN_MODES) {
    try {
      const plan = await planInternal(stops, settings, memoized, excluded, id);
      const key = plan.additions.map(a => `${a.after}:${a.point[0]},${a.point[1]}`).sort().join(";");
      if (!seen.has(key)) {
        seen.add(key);
        options.push({ id, label, plan });
      }
    } catch (err) {
      // One mode failing (e.g. fewest needs a detour the others avoid) does
      // not sink the modes that work.
      firstError ??= err;
    }
  }
  if (options.length) return options;
  if (firstError instanceof SectionFailure) {
    let diagnosis: SwapDiagnosis | undefined;
    try {
      diagnosis = await diagnose(firstError.failure, stops, settings, memoized, excluded, "fewest");
    } catch { /* Best-effort, as in planSwaps. */ }
    throw new SwapPlanError(firstError.message, diagnosis);
  }
  throw firstError ?? new SwapPlanError("未找到可行的换电方案，请调整设置后重试。");
}
