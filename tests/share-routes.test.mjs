import assert from "node:assert/strict";
import test from "node:test";
import { fillMissingShareRoutes, hasDetailedSharePath, shareRouteCoverage } from "../app/share-routes.ts";
import { planShareRoutes, routeCacheKey } from "../app/prepare-share-routes.ts";

const a = { id: "a", lng: 110, lat: 24 };
const b = { id: "b", lng: 111, lat: 24 };
const c = { id: "c", lng: 113, lat: 26 };
function snapshot(days, legs = {}, paths = {}) {
  return { roadbook: { days: days.map(stops => ({ stops })) }, legs, paths };
}

test("ambiguous stop IDs and placeholder gaps do not donate metrics to different routes", () => {
  const duplicate = snapshot([[a, b], [a, c]], { a: { distance: 12, duration: 3, tolls: 9 } });
  const missing = snapshot([[a, b]]);
  assert.strictEqual(fillMissingShareRoutes(missing, duplicate), missing);
  assert.deepEqual(shareRouteCoverage(duplicate), { missingLegs: 2, missingTolls: 2, missingPaths: 2 });
  const placeholder = { ...b, area: "点击右侧搜索添加" };
  assert.deepEqual(shareRouteCoverage(snapshot([[a, placeholder, c]])), { missingLegs: 0, missingTolls: 0, missingPaths: 0 });
});

test("straight placeholders and paths cut off at either end do not count as day routes", () => {
  assert.equal(hasDetailedSharePath([[110, 24], [111, 24]], [a, b]), false);
  assert.equal(hasDetailedSharePath([[110, 24], [110.2, 24], [110.4, 24]], [a, b]), false);
  assert.equal(hasDetailedSharePath([[110.5, 24], [110.7, 24], [111, 24]], [a, b]), false);
  assert.equal(hasDetailedSharePath([[110, 24], [110.5, 24.1], [111, 24]], [a, b]), true);
});

test("coincident stops can reuse AMap's two identical snapped road points on a fresh device", () => {
  const arrival = { ...a, id: "arrival" };
  const stops = [a, arrival];
  const snapped = [[110, 24.0003], [110, 24.0003]];
  const key = routeCacheKey(stops);
  const original = snapshot([stops], { a: { distance: 1, duration: 2, tolls: 0 } }, { [key]: snapped });
  const retained = fillMissingShareRoutes(snapshot([stops]), original);
  assert.deepEqual(retained, original);
  assert.deepEqual(shareRouteCoverage(retained), { missingLegs: 0, missingTolls: 0, missingPaths: 0 });
  const plan = planShareRoutes(retained.roadbook.days, retained, () => undefined, {});
  assert.deepEqual(plan.requests, []);
  assert.deepEqual(plan.paths[key], snapped);
  assert.equal(hasDetailedSharePath(snapped, [a, { ...arrival, lng: a.lng + 0.00001 }]), false);
  assert.equal(hasDetailedSharePath(snapped, [a, b, arrival]), false);
  assert.equal(hasDetailedSharePath([[111, 24], [111, 24]], stops), false);
  assert.equal(hasDetailedSharePath([[110, 24], [110, 24.0003]], stops), false);
});

test("a pending stop does not discard the known geometry of adjacent navigable stops in the same day", () => {
  const pending = { ...c, name: "添加一个地点" };
  const days = [[a, b, pending, c]];
  const ab = routeCacheKey([a, b]), bc = routeCacheKey([b, c]);
  const pathAB = [[110, 24], [110.5, 24.1], [111, 24]];
  const pathBC = [[111, 24], [112, 25], [113, 26]];
  const target = snapshot(days);
  const result = fillMissingShareRoutes(target, snapshot(days, {}, { [ab]: pathAB, [bc]: pathBC }));
  assert.deepEqual(result.paths, { [ab]: pathAB });
  assert.equal(shareRouteCoverage(result).missingPaths, 0);
});
