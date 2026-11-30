import assert from "node:assert/strict";
import test from "node:test";
import { legCacheKey, mergeCachedLeg, planShareRoutes, routeCacheKey } from "../app/prepare-share-routes.ts";
import { shareRouteCoverage } from "../app/share-routes.ts";

const a = { id: "a", lng: 114, lat: 22 };
const b = { id: "b", lng: 115, lat: 23 };
const c = { id: "c", lng: 116, lat: 24 };
const days = [{ stops: [a, b, c] }];
const dayKey = routeCacheKey(days[0].stops);
const path = [[114, 22], [114.05, 22.01], [115, 23], [115.5, 23.6], [116, 24]];
const recorded = { legs: { a: { distance: 12, duration: 6, tolls: 0 } } };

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
    assert.deepEqual(plan.paths, {});
    assert.deepEqual(plan.requests.map(({ key, includePath }) => [key, includePath]), [[legCacheKey(a, b), true]]);
  }
});


test("a later basic map response preserves the detailed geometry and toll already captured for the same key", () => {
  const detailed = { cachedAt: 100, distance: 12, duration: 5, path, tolls: 3 };
  const later = { cachedAt: 101, distance: 14, duration: 6, path: [], tolls: null };
  assert.deepEqual(mergeCachedLeg(detailed, later), { ...later, path, tolls: 3 });
  const updated = { ...later, path: path.slice(0, 3), tolls: 0 };
  assert.deepEqual(mergeCachedLeg(detailed, updated), updated);
});
