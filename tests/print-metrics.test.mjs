import assert from "node:assert/strict";
import test from "node:test";
import { collectPrintLegs, preparePrintMetrics, readPrintMetrics } from "../app/print-metrics.ts";

const a = { id: "a" };
const b = { id: "b" };
const c = { id: "c" };
const d = { id: "d" };
const keyForLeg = (from, to) => `${from.id}>${to.id}`;
const roadbook = { days: [{ stops: [a, b] }, { stops: [c, d] }] };
const legs = collectPrintLegs(roadbook, keyForLeg);
const fresh = { distance: 12500, duration: 1200, cachedAt: 100 };
const isFresh = (metric) => metric?.cachedAt === 100;
const unexpectedRequest = async () => { assert.fail("should not request a route"); };

test("printing collects routes from every day without adding overnight connections", () => {
  assert.deepEqual(legs.map(({ key }) => key), ["a>b", "c>d"]);
  assert.deepEqual(collectPrintLegs({ days: [{ stops: [] }, { stops: [a] }] }, keyForLeg), []);
});

test("printing reuses fresh distance/time metrics without requiring map paths or tolls", async () => {
  const result = await preparePrintMetrics({
    legs, cachedLegs: { "a>b": fresh, "c>d": fresh }, isFresh, requestLeg: unexpectedRequest,
  });
  assert.equal(result.missingCount, 0);
  assert.deepEqual(result.metrics["a>b"], { distance: 12500, duration: 1200 });
});

test("printing waits for unvisited dates and refreshes expired routes", async () => {
  const calls = [];
  const progress = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let finished = false;
  const preparation = preparePrintMetrics({
    legs,
    cachedLegs: { "a>b": { ...fresh, cachedAt: 1 } },
    isFresh,
    onProgress: (completed, total) => progress.push([completed, total]),
    requestLeg: async ({ key }) => {
      calls.push(key);
      await gate;
      return fresh;
    },
  }).then((result) => { finished = true; return result; });
  await Promise.resolve();
  assert.equal(finished, false);
  assert.deepEqual(calls, ["a>b", "c>d"]);
  release();
  const result = await preparation;
  assert.equal(result.missingCount, 0);
  assert.deepEqual(progress, [[0, 2], [1, 2], [2, 2]]);
});

test("shared roadbooks print saved metrics with an empty browser cache and no map requests", async () => {
  const result = await preparePrintMetrics({
    legs, cachedLegs: {}, sharedLegs: { a: fresh, c: { distance: 0, duration: 0 } },
    isFresh: () => false, requestLeg: unexpectedRequest,
  });
  assert.equal(result.missingCount, 0);
  assert.deepEqual(result.metrics["c>d"], { distance: 0, duration: 0 });
});

test("incomplete shares do not substitute local routes or call the map service", async () => {
  const result = await preparePrintMetrics({
    legs, cachedLegs: { "a>b": fresh, "c>d": fresh }, sharedLegs: { a: fresh, c: { distance: 100 } },
    isFresh, requestLeg: unexpectedRequest,
  });
  assert.equal(result.missingCount, 1);
  assert.equal(result.metrics["c>d"], undefined);
});

test("failed routes leave preparation incomplete even if an expired metric exists", async () => {
  const result = await preparePrintMetrics({
    legs, cachedLegs: { "a>b": { ...fresh, cachedAt: 1 } }, isFresh,
    requestLeg: async ({ key }) => {
      if (key === "a>b") throw new Error("offline");
      return { distance: 123, duration: NaN };
    },
  });
  assert.equal(result.missingCount, 2);
  assert.deepEqual(result.metrics, {});
});

test("preparation limits concurrent requests and calculates repeated routes once", async () => {
  const repeatedLegs = [...legs, ...legs, { from: b, to: c, key: "b>c" }];
  const calls = [];
  let active = 0;
  let peak = 0;
  const result = await preparePrintMetrics({
    legs: repeatedLegs, cachedLegs: {}, isFresh, concurrency: 2,
    requestLeg: async ({ key }) => {
      calls.push(key);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return fresh;
    },
  });
  assert.equal(peak, 2);
  assert.deepEqual(calls, ["a>b", "c>d", "b>c"]);
  assert.equal(result.missingCount, 0);
});

test("print snapshots copy valid metrics and exclude invalid numeric values", () => {
  const cached = { "a>b": { ...fresh }, "c>d": { distance: Infinity, duration: -1 } };
  const metrics = readPrintMetrics(legs, cached);
  cached["a>b"].distance = 1;
  assert.deepEqual(metrics, { "a>b": { distance: 12500, duration: 1200 } });
});
