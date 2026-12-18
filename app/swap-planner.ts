import { isNioSwap, type SwapStation } from "./nio.ts";
import { haversineDistance, routeProjector, type RoutePoint } from "./route-projection.ts";

export type SwapSettings = { rangeKm: number; start: number; reserve: number; afterSwap: number; minutes: number };
export const defaultSwapSettings: SwapSettings = { rangeKm: 400, start: 90, reserve: 15, afterSwap: 90, minutes: 10 };

const SEARCH_RADIUS = 30_000;
const MAX_AVERAGE_DETOUR = 15_000;
const MAX_ATTEMPTS = 8;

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
  return candidates.sort((a, b) => a.position - b.position);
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
      const inbound = await sources.route(from, station);
      const outbound = await sources.route(station, to);
      return inbound.distance + outbound.distance;
    };
    if (await via(alternative) < await via(current.station)) {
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
  for (let i = begin; i < end; i++) {
    const inserts = additions.filter(a => a.after === i);
    let from = stops[i], legDistance = 0;
    timeChange -= base[i].duration;
    for (const addition of [...inserts, undefined]) {
      const to = addition?.station ?? stops[i + 1];
      const leg = inserts.length ? await sources.route(from, to) : base[i];
      legDistance += leg.distance;
      driven += leg.distance;
      timeChange += leg.duration;
      if (driven > (charge - settings.reserve) * metresPerPercent) {
        const rejected = addition?.point ?? arrivals.at(-1)?.addition?.point;
        if (!rejected) throw new Error("复算后的里程超出可用续航，请调整行程。");
        return { rejected };
      }
      if (addition || i + 1 === end) {
        arrivals.push({ station: to, distance: driven, percent: charge - driven / metresPerPercent, addition });
        driven = 0;
        charge = settings.afterSwap;
      }
      from = to;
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

export async function planSwaps(stops: SwapStation[], settings: SwapSettings, sources: Sources, excluded: string[] = []): Promise<SwapPlan> {
  const issue = validateSwapSettings(settings);
  if (issue) throw new Error(issue);
  if (stops.length < 2) throw new Error("请先添加出发点和目的地。");
  const metresPerPercent = settings.rangeKm * 10;
  const swapRange = (settings.afterSwap - settings.reserve) * metresPerPercent;
  const base: SwapLeg[] = [];
  for (let i = 1; i < stops.length; i++) base.push(await sources.route(stops[i - 1], stops[i]));
  const plan: SwapPlan = { additions: [], arrivals: [], distance: 0, distanceChange: 0, timeChange: 0 };
  let points: RoutePoint[] | undefined;
  let begin = 0;
  // Partition at existing swaps only. Ordinary stops never reset the battery.
  for (let end = 1; end < stops.length; end++) {
    if (end !== stops.length - 1 && !isNioSwap(stops[end].name)) continue;
    const initial = begin === 0 ? settings.start : settings.afterSwap;
    const firstRange = (initial - settings.reserve) * metresPerPercent;
    const distance = base.slice(begin, end).reduce((sum, leg) => sum + leg.distance, 0);
    let candidates: Candidate[] = [];
    if (distance > firstRange) {
      points ??= (await sources.points()).filter(p => !excluded.includes(p.join(",")));
      candidates = candidatesAlongRoute(points, base, stops, begin, end);
    }
    let verified = false;
    // Avoid a large matrix of driving requests. Recheck only proposed routes,
    // replacing unmatched dots or stations that require a long U-turn.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const selected = propose(candidates, distance, firstRange, swapRange);
      if (!selected) break;
      const additions: SwapAddition[] = [];
      let rejected: RoutePoint | undefined;
      for (const candidate of selected) {
        const station = await sources.match(candidate.point);
        if (!station || !isNioSwap(station.name)) {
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
    begin = end;
  }
  return plan;
}
