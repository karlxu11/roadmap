import assert from "node:assert/strict";
import test from "node:test";
import { defaultSwapSettings as settings, insertSwaps, planSwaps } from "../app/swap-planner.ts";
import { isNioSwap, swapRouteUrl } from "../app/nio.ts";
import { normalizedStayMinutes } from "../app/stay-time.ts";
import { mergeRoadbookLibraries } from "../app/merge-roadbooks.ts";

function stop(lng, name = "地点" + lng) {
  return { name, area: "测试", lat: 30, lng, kind: "途经" };
}

// The synthetic road is exactly 100 km per longitudinal degree. Its driving
// distance is deliberately different from the length of the drawn polyline.
function data(points = [], extraMetres = () => 0) {
  return {
    points: async () => points.map(lng => [lng, 30]),
    match: async ([lng]) => stop(lng, "蔚来换电站" + lng),
    route: async (from, to) => {
      const distance = Math.round(Math.abs(to.lng - from.lng) * 100_000) + extraMetres(from, to);
      return { distance, duration: distance / 20, path: [[from.lng, 30], [to.lng, 30]] };
    },
  };
}

test("a trip within reserve skips station requests, even exactly at the limit", async () => {
  const sources = { ...data(), points: () => assert.fail("route needs no lookup") };
  const result = await planSwaps([stop(100), stop(103)], settings, sources);
  assert.deepEqual(result.additions, []);
  assert.equal(result.arrivals[0].percent, 15);
  assert.equal(result.timeChange, 0);
});

test("the day carries charge across ordinary waypoints and resets only at NIO swaps", async () => {
  const stops = [stop(100), stop(101, "蔚来超充站"), stop(102, "其他品牌换电站"), stop(104, "汽车换电站(蔚来杭州站)"), stop(106)];
  const result = await planSwaps(stops, { ...settings, start: 60, afterSwap: 80 }, data([101.5, 100.1, 103.99]));
  assert.deepEqual(result.additions.map(a => a.after), [1]);
  assert.deepEqual(result.arrivals.map(a => a.percent), [22.5, 17.5, 30]);
  assert.equal(result.distance, 600_000);
  assert.equal(result.timeChange, 600);
  const updated = insertSwaps(stops, result.additions, s => ({ ...s, kind: "换电" }));
  assert.deepEqual(updated.map(s => s.lng), [100, 101, 101.5, 102, 104, 106]);
  assert.equal(stops.length, 5);
  assert.equal((await planSwaps(updated, { ...settings, start: 60, afterSwap: 80 }, data())).additions.length, 0);
});

test("multiple swaps on the same leg follow the driving direction and all reach the web link", async () => {
  const stops = [stop(108), stop(100)];
  const result = await planSwaps(stops, settings, data([102.5, 104, 105.5, 107.5]));
  assert.deepEqual(result.additions.map(a => a.station.lng), [105.5, 102.5]);
  assert.deepEqual(result.arrivals.map(a => a.distance), [250_000, 300_000, 250_000]);
  const updated = insertSwaps(stops, result.additions, s => ({ ...s, kind: "换电" }));
  const url = new URL(swapRouteUrl(updated));
  assert.equal(url.searchParams.get("via"), "105.5,30,蔚来换电站105.5;102.5,30,蔚来换电站102.5");
  assert.equal(swapRouteUrl(updated.map(s => ({ ...s, kind: "途经" }))), null);
});

test("service-area pairs are compared by road distance and can be excluded", async () => {
  const sources = data([102.5, 102.503], (from, to) => (to.lng === 102.5 || from.lng === 102.5) ? 5000 : 1000);
  sources.match = async ([lng]) => stop(lng, "蔚来换电站(服务区)");
  const stops = [stop(100), stop(105)];
  const plan = await planSwaps(stops, settings, sources);
  assert.equal(plan.additions[0].station.lng, 102.503);
  assert.equal(plan.distanceChange, 1000);
  assert.equal(plan.timeChange, 650);
  const other = await planSwaps(stops, settings, sources, ["102.503,30"]);
  assert.equal(other.additions[0].station.lng, 102.5);
});

test("road detours, unmatched POIs and a reserve violation trigger replanning", async () => {
  const sources = data([102.9, 102.91, 102.92, 102.93], (_, to) => {
    if (to.lng === 102.91) return 9_500;
    if (to.lng === 102.92) return 16_000;
    return 0;
  });
  sources.match = async ([lng]) => lng === 102.9 ? null : stop(lng, "蔚来换电站");
  const stops = [stop(100), stop(105.8)];
  const plan = await planSwaps(stops, settings, sources);
  assert.equal(plan.additions[0].station.lng, 102.93);
  await assert.rejects(planSwaps(stops, settings, sources, ["102.93,30"]), /未找到/);
  await assert.rejects(planSwaps(stops, settings, data([100.5, 105.5])), /未找到/);
  await assert.rejects(planSwaps(stops, settings, { ...sources, route: async () => ({ distance: 580_000, duration: 300 }) }), /路线轨迹/);
});

test("settings validation and short stays are specific to swap stops", async () => {
  assert.equal(isNioSwap("蔚来换电站(暂停营业)"), false);
  assert.equal(isNioSwap("蔚来能源超充站"), false);
  assert.equal(normalizedStayMinutes(10, true), 10);
  assert.equal(normalizedStayMinutes(10), 30);
  for (const invalid of [{ start: 15 }, { afterSwap: 14 }, { rangeKm: NaN }, { minutes: 0 }]) {
    await assert.rejects(planSwaps([stop(100), stop(105)], { ...settings, ...invalid }, data()), /预留|请输入整数/);
  }
});

test("merging a new planning-enabled book leaves existing roadbooks opt-out", () => {
  const old = { id: "old", title: "旧路书", description: "", region: "", updated: "", days: [] };
  const fresh = { ...old, id: "new", nioSwapPlanning: true };
  const [legacy, created] = mergeRoadbookLibraries([old, fresh], [old, { ...old, id: "new" }]);
  assert.deepEqual(legacy, old);
  assert.equal(created.nioSwapPlanning, true);
});

test("arriving above the after-swap level never lowers the charge", async () => {
  // Existing swap 20 km in: arrival 95% with afterSwap 90. The remaining
  // 320 km exactly fits 95% down to the 15% reserve; resetting to 90%
  // would demand another station (and there are no candidate dots).
  const stops = [stop(100), stop(100.2, "蔚来换电站"), stop(103.4)];
  const result = await planSwaps(stops, { ...settings, start: 100 }, data());
  assert.deepEqual(result.additions, []);
  assert.deepEqual(result.arrivals.map(a => a.percent), [95, 15]);
});

test("station matching runs concurrently with a bounded burst", async () => {
  const sources = data([101.5, 103, 104.5, 106]);
  let active = 0, peak = 0;
  const match = sources.match;
  sources.match = async point => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active -= 1;
    return match(point);
  };
  const result = await planSwaps([stop(100), stop(107.5)], settings, sources);
  assert.ok(result.additions.length >= 2);
  assert.ok(peak > 1 && peak <= 6, `peak concurrency ${peak}`);
});

test("far-off-route dots are slimmed unless a leg has nothing closer", async () => {
  const far = [102.5, 30.2]; // ~22 km off the synthetic road
  const near = [102.6, 30];
  const sources = data();
  sources.points = async () => [far, near];
  sources.match = async ([lng, lat]) => lat === 30 ? null : stop(lng, "蔚来换电站远");
  // The near dot is unmatched; the far dot was slimmed out, so no plan.
  await assert.rejects(planSwaps([stop(100), stop(105)], settings, sources), /未找到/);
  // With only the far dot on the leg it stays as a fallback candidate.
  sources.points = async () => [far];
  sources.route = async (from, to) => {
    const distance = Math.round(Math.hypot(to.lng - from.lng, (to.lat - from.lat) * 1.15) * 100_000);
    return { distance, duration: distance / 20, path: [[from.lng, from.lat], [to.lng, to.lat]] };
  };
  const plan = await planSwaps([stop(100), stop(105)], settings, sources);
  assert.equal(plan.additions[0].station.name, "蔚来换电站远");
});

test("exclusions survive coordinate jitter and match by station name", async () => {
  const stops = [stop(100), stop(105)];
  const sources = data([102.5, 102.503]);
  sources.match = async ([lng]) => stop(lng, "蔚来换电站(服务区)");
  // Excluded point jittered ~96 m from the layer dot still excludes it.
  const jittered = await planSwaps(stops, settings, sources,
    [{ name: "蔚来换电站(服务区)", point: [102.501, 30], station: [102.5, 30] }]);
  assert.equal(jittered.additions[0].station.lng, 102.503);
  // Dot drifted ~480 m: point radius misses, name + neighbourhood catches.
  const drifted = await planSwaps(stops, settings, data([102.5, 102.8]),
    [{ name: "蔚来换电站102.5", point: [102.505, 30], station: [102.5, 30] }]);
  assert.equal(drifted.additions[0].station.lng, 102.8);
});
