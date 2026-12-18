import assert from "node:assert/strict";
import test from "node:test";
import {
  consumptionFactorForSpeed, defaultSwapSettings as settings, insertSwaps,
  planSwapOptions, planSwaps, SwapPlanError,
} from "../app/swap-planner.ts";
import { isNioSwap, swapRouteUrl } from "../app/nio.ts";
import { normalizedStayMinutes } from "../app/stay-time.ts";
import { mergeRoadbookLibraries } from "../app/merge-roadbooks.ts";

function stop(lng, name = "地点" + lng) {
  return { name, area: "测试", lat: 30, lng, kind: "途经" };
}

// The synthetic road is exactly 100 km per longitudinal degree. Its driving
// distance is deliberately different from the length of the drawn polyline.
// Duration is set for exactly 80 km/h, the speed whose consumption factor is
// 1, so legacy percent expectations hold unless a test overrides duration.
function data(points = [], extraMetres = () => 0) {
  return {
    points: async () => points.map(lng => [lng, 30]),
    match: async ([lng]) => stop(lng, "蔚来换电站" + lng),
    route: async (from, to) => {
      const distance = Math.round(Math.abs(to.lng - from.lng) * 100_000) + extraMetres(from, to);
      return { distance, duration: distance * 0.045, path: [[from.lng, 30], [to.lng, 30]] };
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
  const result = await planSwaps(stops, { ...settings, start: 60, afterSwap: 81 }, data([101.5, 100.1, 103.99]));
  assert.deepEqual(result.additions.map(a => a.after), [1]);
  assert.deepEqual(result.arrivals.map(a => a.percent), [22.5, 18.5, 31]);
  assert.equal(result.distance, 600_000);
  assert.equal(result.timeChange, 600);
  const updated = insertSwaps(stops, result.additions, s => ({ ...s, kind: "换电" }));
  assert.deepEqual(updated.map(s => s.lng), [100, 101, 101.5, 102, 104, 106]);
  assert.equal(stops.length, 5);
  assert.equal((await planSwaps(updated, { ...settings, start: 60, afterSwap: 81 }, data())).additions.length, 0);
});

test("multiple swaps on the same leg follow the driving direction and all reach the web link", async () => {
  const stops = [stop(108), stop(100)];
  const result = await planSwaps(stops, { ...settings, rangeKm: 420 }, data([102.5, 104, 105.5, 107.5]));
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
  assert.equal(plan.timeChange, 645);
  const other = await planSwaps(stops, settings, sources, ["102.503,30"]);
  assert.equal(other.additions[0].station.lng, 102.5);
});

test("road detours, unmatched POIs and a reserve violation trigger replanning", async () => {
  // Candidates cluster near the midpoint of a 560 km trip, with growing
  // offsets so the DP tries them in order: unmatched, then a 21 km detour
  // that also breaks the reserve, then a 16 km detour over the cap, then
  // the clean station.
  const sources = data([], (_, to) => {
    if (to.lng === 102.8) return 21_000;
    if (to.lng === 102.81) return 16_000;
    return 0;
  });
  sources.points = async () => [[102.79, 30], [102.8, 30.01], [102.81, 30.02], [102.82, 30.03]];
  sources.match = async ([lng]) => lng === 102.79 ? null : stop(lng, "蔚来换电站");
  const stops = [stop(100), stop(105.6)];
  const plan = await planSwaps(stops, settings, sources);
  assert.equal(plan.additions[0].station.lng, 102.82);
  await assert.rejects(planSwaps(stops, settings, sources, ["102.82,30.03"]), /未找到/);
  await assert.rejects(planSwaps(stops, settings, data([100.5, 105.5])), /未找到/);
  await assert.rejects(planSwaps(stops, settings, { ...sources, route: async () => ({ distance: 560_000, duration: 300 }) }), /路线轨迹/);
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
    return { distance, duration: distance * 0.045, path: [[from.lng, from.lat], [to.lng, to.lat]] };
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

test("factor scales the effective range and new settings are validated", async () => {
  // factor 70: effective range 280 km, 200 km costs 200/2.8 percent.
  const winter = await planSwaps([stop(100), stop(102)], { ...settings, factor: 70 }, data());
  assert.ok(Math.abs(winter.arrivals[0].percent - (90 - 200 / 2.8)) < 1e-9);
  // factor 85: usable (90-15)% of 340 km = 255 km, so 300 km no longer fits.
  await assert.rejects(planSwaps([stop(100), stop(103)], { ...settings, factor: 85 }, data()), /未找到/);
  // factor 110 stretches the same trip back inside the reserve.
  const stretched = await planSwaps([stop(100), stop(103)], { ...settings, factor: 110 }, data());
  assert.deepEqual(stretched.additions, []);
  for (const invalid of [
    { factor: 69 }, { factor: 111 }, { factor: 85.5 }, { factor: NaN },
    { maxDetourKm: 0 }, { maxDetourKm: -5 }, { maxDetourKm: 51 }, { maxDetourKm: NaN },
    { departure: "24:00" }, { departure: "9:00" }, { departure: "12:60" }, { departure: "" },
  ]) {
    await assert.rejects(
      planSwaps([stop(100), stop(105)], { ...settings, ...invalid }, data()),
      /能耗系数|绕行上限|出发时间/,
    );
  }
});

test("speed correction interpolates, clamps and charges per sub-leg", async () => {
  assert.equal(consumptionFactorForSpeed(40), 0.95);
  assert.equal(consumptionFactorForSpeed(60), 0.95);
  assert.ok(Math.abs(consumptionFactorForSpeed(70) - 0.975) < 1e-12);
  assert.equal(consumptionFactorForSpeed(80), 1);
  assert.ok(Math.abs(consumptionFactorForSpeed(90) - 1.06) < 1e-12);
  assert.equal(consumptionFactorForSpeed(100), 1.12);
  assert.ok(Math.abs(consumptionFactorForSpeed(110) - 1.21) < 1e-12);
  assert.equal(consumptionFactorForSpeed(120), 1.3);
  assert.equal(consumptionFactorForSpeed(150), 1.3);
  const atSpeed = kmh => {
    const sources = data();
    sources.route = async (from, to) => {
      const distance = Math.round(Math.abs(to.lng - from.lng) * 100_000);
      return { distance, duration: distance / (kmh / 3.6), path: [[from.lng, 30], [to.lng, 30]] };
    };
    return sources;
  };
  // 200 km at 120 km/h consumes like 260 km; at 60 km/h like 190 km.
  assert.equal((await planSwaps([stop(100), stop(102)], settings, atSpeed(120))).arrivals[0].percent, 25);
  assert.equal((await planSwaps([stop(100), stop(102)], settings, atSpeed(60))).arrivals[0].percent, 42.5);
  // Each sub-leg is charged at its own average speed.
  const mixed = data([102.5]);
  mixed.route = async (from, to) => {
    const distance = Math.round(Math.abs(to.lng - from.lng) * 100_000);
    const kmh = from.lng === 100 ? 120 : 60;
    return { distance, duration: distance / (kmh / 3.6), path: [[from.lng, 30], [to.lng, 30]] };
  };
  const plan = await planSwaps([stop(100), stop(105)], { ...settings, rangeKm: 500 }, mixed);
  assert.deepEqual(plan.arrivals.map(a => a.percent), [25, 42.5]);
});

test("the DP estimate carries the 1.05 conservative factor", async () => {
  // Two 290 km stretches fit the 300 km budget on paper and would verify at
  // 17.5%, but 290 * 1.05 = 304.5 exceeds the budget, so no proposal.
  const stops = [stop(100), stop(105.8)];
  await assert.rejects(planSwaps(stops, settings, data([102.9])), /未找到/);
  const plan = await planSwaps(stops, { ...settings, reserve: 13 }, data([102.9]));
  assert.equal(plan.additions.length, 1);
});

test("arrivals carry a percent interval, ETA, clock and plan minimum", async () => {
  const plan = await planSwaps(
    [stop(100), stop(105)], { ...settings, departure: "23:30" }, data([102.5]),
  );
  assert.equal(plan.minPercent, 27.5);
  const [station, end] = plan.arrivals;
  assert.equal(station.percent, 27.5);
  assert.equal(station.percentLow, 21.25);
  assert.equal(station.percentHigh, 33.75);
  // 250 km at 80 km/h is 187.5 minutes; the 10 minute stay counts only
  // towards the next arrival. Clock wraps past midnight.
  assert.equal(station.etaMinutes, 187.5);
  assert.equal(station.clock, "02:38");
  assert.equal(end.etaMinutes, 385);
  assert.equal(end.clock, "05:55");
  const noDeparture = await planSwaps([stop(100), stop(105)], settings, data([102.5]));
  assert.equal(noDeparture.arrivals[0].clock, undefined);
  assert.equal(noDeparture.arrivals[0].etaMinutes, 187.5);
  // An existing swap's stay also counts towards later ETAs.
  const existing = await planSwaps(
    [stop(100), stop(102.5, "蔚来换电站"), stop(105)], settings, data(),
  );
  assert.deepEqual(existing.arrivals.map(a => a.etaMinutes), [187.5, 385]);
});

function modeSources() {
  // 550 km trip. One far-off-route station (102.75, ~10 km off) can do it
  // alone; on-route stations at 101.8/103.2 pair up unevenly, and slightly
  // off-route ones at 101.83/103.67 pair up evenly.
  const sources = data();
  sources.points = async () => [
    [102.75, 30.09], [101.8, 30], [103.2, 30], [101.83, 30.027], [103.67, 30.027],
  ];
  return sources;
}

test("planSwapOptions returns fewest, fastest and margin plans", async () => {
  const options = await planSwapOptions([stop(100), stop(105.5)], settings, modeSources());
  assert.deepEqual(options.map(o => o.id), ["fewest", "fastest", "margin"]);
  assert.deepEqual(options.map(o => o.label), ["最少换电", "最快", "余量最大"]);
  assert.deepEqual(options.map(o => o.plan.additions.length), [1, 2, 2]);
  assert.deepEqual(options[0].plan.additions.map(a => a.station.lng), [102.75]);
  // Fastest uses its extra stop on two on-route stations.
  assert.deepEqual(options[1].plan.additions.map(a => a.station.lng), [101.8, 103.2]);
  // Margin trades a little deviation for balanced stretches.
  assert.deepEqual(options[2].plan.additions.map(a => a.station.lng), [101.8, 103.67]);
  assert.ok(options[2].plan.minPercent > options[1].plan.minPercent);
  assert.ok(options[2].plan.minPercent > options[0].plan.minPercent);
  // planSwaps keeps its original API and matches the fewest option.
  const single = await planSwaps([stop(100), stop(105.5)], settings, modeSources());
  assert.deepEqual(single.additions.map(a => a.station.lng), [102.75]);
});

test("identical options are deduplicated and the mode spans sections", async () => {
  // Within range: every mode agrees on no additions, so one option remains.
  const easy = await planSwapOptions([stop(100), stop(102)], settings, data());
  assert.deepEqual(easy.map(o => o.id), ["fewest"]);
  // Two sections split by an existing swap: margin adds its extra stop in
  // each section, fewest does not.
  const stops = [stop(100), stop(105.5, "蔚来换电站"), stop(111)];
  const sources = data();
  sources.points = async () => [
    [102.75, 30.09], [101.8, 30], [103.2, 30], [101.83, 30.027], [103.67, 30.027],
    [108.25, 30.09], [107.3, 30], [108.7, 30], [107.33, 30.027], [109.17, 30.027],
  ];
  const options = await planSwapOptions(stops, settings, sources);
  const byId = Object.fromEntries(options.map(o => [o.id, o.plan]));
  assert.equal(byId.fewest.additions.length, 2);
  assert.equal(byId.margin.additions.length, 4);
  assert.deepEqual(byId.margin.additions.map(a => a.after), [0, 0, 1, 1]);
});

test("failure diagnosis reports the gap and a reserve remedy that works", async () => {
  // 640 km with one station in the middle: 320 km stretches estimate to
  // 336 km against a 300 km budget, overshooting by 36 km. Reserve 6 makes
  // the budget exactly 336 km.
  const stops = [stop(100), stop(106.4)];
  const error = await planSwaps(stops, settings, data([103.2])).catch(e => e);
  assert.ok(error instanceof SwapPlanError);
  assert.match(error.message, /未找到/);
  assert.equal(error.diagnosis.gapKm, 36);
  assert.deepEqual(error.diagnosis.remedies, [
    { label: "预留电量降到 6%", patch: { reserve: 6 } },
  ]);
  const remedied = await planSwaps(
    stops, { ...settings, ...error.diagnosis.remedies[0].patch }, data([103.2]),
  );
  assert.equal(remedied.additions.length, 1);
  // planSwapOptions surfaces the same diagnosis when every mode fails.
  const optionsError = await planSwapOptions(stops, settings, data([103.2])).catch(e => e);
  assert.ok(optionsError instanceof SwapPlanError);
  assert.equal(optionsError.diagnosis.gapKm, 36);
});

test("failure diagnosis offers a detour remedy and maxDetourKm is honoured", async () => {
  // The only station needs a 20 km detour: over the default 15 km average,
  // inside a relaxed 25 km. The range gap itself is fine, so gapKm is 0.
  const stops = [stop(100), stop(105)];
  const sources = data([102.5], (_, to) => to.lng === 102.5 ? 20_000 : 0);
  const error = await planSwaps(stops, settings, sources).catch(e => e);
  assert.ok(error instanceof SwapPlanError);
  assert.equal(error.diagnosis.gapKm, 0);
  assert.deepEqual(error.diagnosis.remedies, [
    { label: "放宽绕行到每站平均 25 公里", patch: { maxDetourKm: 25 } },
  ]);
  const remedied = await planSwaps(stops, { ...settings, maxDetourKm: 25 }, sources);
  assert.equal(remedied.distanceChange, 20_000);
  // A tighter cap rejects a detour the default would accept.
  const mild = data([102.5], (_, to) => to.lng === 102.5 ? 10_000 : 0);
  assert.equal((await planSwaps(stops, settings, mild)).distanceChange, 10_000);
  await assert.rejects(planSwaps(stops, { ...settings, maxDetourKm: 5 }, mild), /绕行控制在 5 公里/);
});
