import assert from "node:assert/strict";
import test from "node:test";
import { fillMissingShareRoutes, hasDetailedSharePath, shareRouteCoverage } from "../app/share-routes.ts";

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
