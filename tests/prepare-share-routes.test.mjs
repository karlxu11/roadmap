import assert from "node:assert/strict";
import test from "node:test";
import { cachedRoadbookMap, legCacheKey, mergeCachedLeg, planShareRoutes, recordedDayPaths, routeCacheKey, totalRecordedMetric } from "../app/prepare-share-routes.ts";
import { fillMissingShareRoutes, shareRouteCoverage } from "../app/share-routes.ts";

const a = { id: "a", lng: 114, lat: 22 };
const b = { id: "b", lng: 115, lat: 23 };
const c = { id: "c", lng: 116, lat: 24 };

test("an owner save includes only locally recorded data for the selected itinerary", () => {
  const book = { id: "private-trip", days: [{ stops: [a, b, c] }] };
  const path = [[a.lng, a.lat], [114.6, 22.7], [b.lng, b.lat]];
  const ab = { distance: 1500, duration: 120, tolls: 0, path };
  const cache = { legs: { [legCacheKey(a, b)]: ab, [legCacheKey(c, b)]: ab }, paths: {} };
  assert.deepEqual(cachedRoadbookMap(book, cache), {
    roadbookId: book.id, legs: { a: { distance: 1500, duration: 120, tolls: 0 } },
    paths: { [routeCacheKey([a, b])]: path },
  });
  assert.equal(cachedRoadbookMap(book, { legs: {}, paths: { [routeCacheKey([a, b])]: path.toReversed() } }), undefined);
});

const days = [{ stops: [a, b, c] }];
const dayKey = routeCacheKey(days[0].stops);
const path = [[114, 22], [114.05, 22.01], [115, 23], [115.5, 23.6], [116, 24]];
const recorded = { legs: { a: { distance: 12, duration: 6, tolls: 0 } } };

test("reads a saved day path or its available segments without connecting missing legs", () => {
  const segment = path.slice(0, 3);
  const saved = { [routeCacheKey([a, b])]: segment };
  assert.deepEqual(recordedDayPaths([a, b, c], saved), [segment]);
  assert.deepEqual(recordedDayPaths([a, b, c], { ...saved, [dayKey]: path }), [path]);
  assert.deepEqual(recordedDayPaths([c, b, a], saved), []);
});

test("totals each recorded metric independently and preserves genuine zeroes", () => {
  const partial = [{ tolls: 0, distance: 15 }, { tolls: 0, duration: 5 }];
  assert.equal(totalRecordedMetric(partial, "tolls"), 0);
  assert.equal(totalRecordedMetric(partial, "distance"), undefined);
  assert.equal(totalRecordedMetric(partial, "duration"), undefined);
  assert.equal(totalRecordedMetric([...partial, undefined], "tolls"), undefined);
  assert.equal(totalRecordedMetric([], "duration"), undefined);
});

test("complete archived day geometry avoids fetching paths and existing zero tolls survive", () => {
  const cached = { [legCacheKey(a, b)]: { distance: 99, duration: 45, tolls: 10 } };
  const plan = planShareRoutes(days, recorded, (key) => cached[key], { [dayKey]: path });
  assert.deepEqual(plan.requests.map(({ key, includePath }) => [key, includePath]), [[legCacheKey(b, c), false]]);
  assert.deepEqual(plan.legs.a, recorded.legs.a);
  assert.deepEqual(plan.paths[dayKey], path);
});

test("missing metrics and geometry are fetched once per unique segment across days", () => {
  const repeated = [...days, { stops: [a, b] }];
  const plan = planShareRoutes(repeated, { legs: {} }, () => undefined, {});
  assert.deepEqual(plan.requests.map(({ key, includePath }) => [key, includePath]),
    [[legCacheKey(a, b), true], [legCacheKey(b, c), true]]);
  const cached = {
    [legCacheKey(a, b)]: { distance: 12, duration: 6, tolls: null, path: path.slice(0, 3) },
    [legCacheKey(b, c)]: { distance: 20, duration: 10, tolls: 3, path: path.slice(2) },
  };
  const ready = planShareRoutes(repeated, { legs: {} }, (key) => cached[key], {});
  assert.equal(ready.requests.length, 0);
  assert.deepEqual(shareRouteCoverage({ roadbook: { days: repeated }, ...ready }), { missingLegs: 0, missingPaths: 0, missingTolls: 2 });
  assert.equal(ready.legs.a.tolls, undefined);
  assert.deepEqual(ready.paths[dayKey], path);
});

test("legacy straight lines, a changed destination, and placeholder stops are not accepted as driving routes", () => {
  const placeholder = { ...c, name: "添加一个地点" };
  const straight = [a, b, c].map((stop) => [stop.lng, stop.lat]);
  const plan = planShareRoutes([...days, { stops: [a, placeholder] }], { legs: {} }, () => undefined,
    { [dayKey]: straight, [routeCacheKey([c, b, a])]: path });
  assert.deepEqual(plan.paths, {});
  assert.equal(plan.requests.length, 2);
  assert.ok(plan.requests.every((leg) => leg.includePath));
});

test("an invalid cached segment is re-requested even when the day as a whole starts and ends correctly", () => {
  const validAB = path.slice(0, 3), validBC = path.slice(2);
  for (const invalid of [validAB.toReversed(), [validAB[0], validAB.at(-1)], validAB.slice(0, 2)]) {
    const cached = {
      [legCacheKey(a, b)]: { distance: 12, duration: 6, tolls: 0, path: invalid },
      [legCacheKey(b, c)]: { distance: 20, duration: 10, tolls: 3, path: validBC },
    };
    const plan = planShareRoutes(days, { legs: {} }, (key) => cached[key], {});
    assert.deepEqual(plan.paths, { [routeCacheKey([b, c])]: validBC });
    assert.deepEqual(plan.requests.map(({ key, includePath }) => [key, includePath]), [[legCacheKey(a, b), true]]);
  }
});

test("partial route geometry survives renewal on another device and only the missing segment is requested", () => {
  const first = { distance: 12, duration: 6, tolls: 0, path: path.slice(0, 3) };
  const second = { distance: 20, duration: 10, tolls: 3, path: path.slice(2) };
  const base = { roadbook: { days }, legs: {} };
  const partial = planShareRoutes(days, base, (key) => key === legCacheKey(a, b) ? first : undefined, {});
  const retained = fillMissingShareRoutes(base, { roadbook: { days }, legs: partial.legs, paths: partial.paths });
  assert.deepEqual(retained.paths, { [routeCacheKey([a, b])]: first.path });
  const resumed = planShareRoutes(days, retained, () => undefined, {});
  assert.deepEqual(resumed.requests.map(({ key, includePath }) => [key, includePath]), [[legCacheKey(b, c), true]]);
  const completed = planShareRoutes(days, retained, (key) => key === legCacheKey(b, c) ? second : undefined, {});
  assert.deepEqual(completed.requests, []);
  assert.deepEqual(completed.paths[dayKey], path);
  assert.deepEqual(shareRouteCoverage({ ...retained, ...completed }), { missingLegs: 0, missingTolls: 0, missingPaths: 0 });
  assert.deepEqual(planShareRoutes(days, completed, () => undefined, {}).requests, []);
});

test("a missing toll reuses the archived shape and only requests metrics for its own leg", () => {
  const legs = { a: recorded.legs.a, b: { distance: 20, duration: 10 } };
  const plan = planShareRoutes(days, { legs, paths: { [dayKey]: path } }, () => undefined, {});
  assert.deepEqual(plan.requests.map(({ key, includePath }) => [key, includePath]), [[legCacheKey(b, c), false]]);
});

test("matching directed legs with different stop IDs share missing fields while keeping individually recorded values", () => {
  const otherA = { ...a, id: "return-visit" }, otherB = { ...b, id: "return-destination" };
  const repeated = [{ stops: [otherA, otherB] }, { stops: [a, b] }, { stops: [b, a] }];
  const legs = { a: recorded.legs.a, [otherA.id]: { duration: 9 } };
  const paths = { [routeCacheKey([a, b])]: path.slice(0, 3), [routeCacheKey([b, a])]: path.slice(0, 3).toReversed() };
  const plan = planShareRoutes(repeated, { legs, paths }, () => undefined, {});
  assert.deepEqual(plan.requests.map(({ key }) => key), [legCacheKey(b, a)]);
  assert.deepEqual(plan.legs[otherA.id], { distance: 12, duration: 9, tolls: 0 });
  assert.deepEqual(plan.legs.a, recorded.legs.a);

  const ambiguous = [{ stops: [a, c] }, { stops: [a, b] }, { stops: [otherA, otherB] }];
  const uncertain = planShareRoutes(ambiguous, { legs: recorded.legs, paths }, () => undefined, {});
  assert.equal(uncertain.legs[otherA.id], undefined);
  assert.ok(uncertain.requests.some(({ key }) => key === legCacheKey(a, b)));
});

test("a later basic map response preserves the detailed geometry and toll already captured for the same key", () => {
  const detailed = { cachedAt: 100, distance: 12, duration: 5, path, tolls: 3 };
  const later = { cachedAt: 101, distance: 14, duration: 6, path: [], tolls: null };
  assert.deepEqual(mergeCachedLeg(detailed, later), { ...later, path, tolls: 3 });
  const updated = { ...later, path: path.slice(0, 3), tolls: 0 };
  assert.deepEqual(mergeCachedLeg(detailed, updated), updated);
});

test("owner hydration reuses a full-day archive across devices and only requests a changed directed leg", async () => {
  const { hydrateRecordedMap, editorDayPaths } = await import("../app/prepare-share-routes.ts");
  const metrics = { a: { distance: 100, duration: 20, tolls: 0 }, b: { distance: 22, duration: 8, tolls: 1 } };
  const cache = { legs: {}, paths: {} };
  hydrateRecordedMap({ roadbook: { days }, legs: metrics, paths: { [dayKey]: path } }, cache);
  const plan = stops => planShareRoutes([{ stops }], { legs: {} }, key => cache.legs[key], cache.paths);
  assert.deepEqual(plan([a, b, c]).requests, []);
  assert.deepEqual(editorDayPaths([a, b, c], cache.paths, cache.legs), [path]);
  assert.deepEqual(plan([a, b, c]).legs, metrics);
  const moved = { ...c, lng: 116.4 };
  assert.deepEqual(plan([a, b, moved]).requests.map(s => s.key), [legCacheKey(b, moved)]);
  assert.deepEqual(editorDayPaths([a, b, moved], cache.paths, cache.legs), [path.slice(0, 3)]);
  assert.deepEqual(plan([b, a]).requests.map(s => s.key), [legCacheKey(b, a)]);
});

test("the editor draws individually saved paths across gaps and never assigns an ambiguous stop's metric", async () => {
  const { hydrateRecordedMap, editorDayPaths } = await import("../app/prepare-share-routes.ts");
  const first = path.slice(0, 3), second = [[b.lng + 0.002, b.lat], ...path.slice(3)];
  const archived = { [routeCacheKey([a, b])]: first, [routeCacheKey([b, c])]: second };
  const cache = { legs: {}, paths: {} };
  const book = { id: "book", days: [...days, { stops: [a, c] }] };
  hydrateRecordedMap({ roadbook: book, legs: { a: { distance: 24 }, b: { distance: 0, duration: 0, tolls: 0 } }, paths: archived }, cache);
  assert.equal(cache.legs[legCacheKey(a, b)]?.distance, undefined);
  assert.equal(cache.legs[legCacheKey(a, c)]?.distance, undefined);
  assert.deepEqual(editorDayPaths([a, b, c], cache.paths, cache.legs), [first, second]);
  assert.deepEqual(cachedRoadbookMap(book, cache).paths, archived);
  const afterFetch = mergeCachedLeg(cache.legs[legCacheKey(b, c)], { distance: 23, duration: 2, tolls: 1, cachedAt: Date.now(), path: second });
  assert.equal(afterFetch.distance, 0);
  assert.equal(afterFetch.tolls, 0);
});
