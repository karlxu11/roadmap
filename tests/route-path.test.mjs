import assert from "node:assert/strict";
import test from "node:test";
import { combineRoutePaths, hasDrawableRoutePath, normalizeRoutePath, projectRoutePaths } from "../app/route-path.ts";

test("does not draw a misleading partial route when one leg has no path", () => {
  const route = combineRoutePaths([
    [[100, 30], [101, 30]],
    undefined,
    [[102, 30], [103, 30]],
  ]);
  assert.deepEqual(route, []);
});

test("combines every complete leg without duplicating shared endpoints", () => {
  const route = combineRoutePaths([
    [[100, 30], [101, 30]],
    [[101, 30], [102, 30]],
  ]);
  assert.deepEqual(route, [[100, 30], [101, 30], [102, 30]]);
});

test("normalizes invalid cached points before deciding a path is drawable", () => {
  const path = normalizeRoutePath([[100, 30], ["bad", 31], [101, 31]]);
  assert.deepEqual(path, [[100, 30], [101, 31]]);
  assert.equal(hasDrawableRoutePath(path), true);
  assert.equal(hasDrawableRoutePath([[100, 30]]), false);
});

test("projects all days onto one set of bounds, including off-route stops", () => {
  const paths = [[[10, 20], [20, 30]], [[20, 30], [30, 40]]];
  const result = projectRoutePaths(paths, [{ lng: 20, lat: 30 }], [{ lng: 50, lat: 60 }]);
  assert.deepEqual(result, { lines: ["8,92 29,71", "29,71 50,50"], markers: [{ x: 29, y: 71 }] });
  assert.deepEqual(projectRoutePaths([], [{ lng: 20, lat: 30 }]), { lines: [], markers: [] });
});
