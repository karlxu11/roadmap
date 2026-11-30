import assert from "node:assert/strict";
import test from "node:test";
import { failedRoute, nextRouteRetry, restoreRouteRetry, routeCanRun } from "../app/route-retry.ts";
import { readMapResult, storeMapResult } from "../worker/map-cache.ts";

test("map results expire, remain isolated, and evict the least recently used entries", () => {
  const namespace = {};
  storeMapResult(namespace, "expired", "old", 0);
  assert.equal(readMapResult(namespace, "expired"), undefined);
  for (let index = 0; index < 128; index++) storeMapResult(namespace, String(index), index, 600);
  assert.equal(readMapResult(namespace, "0"), 0);
  storeMapResult(namespace, "next", true, 600);
  assert.equal(readMapResult(namespace, "1"), undefined);
  assert.equal(readMapResult(namespace, "0"), 0);
  assert.equal(readMapResult({}, "0"), undefined);
});

test("route retries back off, stop on permanent errors and support old numeric timestamps", () => {
  let retry;
  for (const delay of [15_000, 60_000, 240_000]) {
    retry = failedRoute(retry, true, 500);
    assert.equal(retry.retryAt, 500 + delay);
    assert.equal(routeCanRun(retry, 500), false);
    assert.equal(routeCanRun(retry, retry.retryAt), true);
    assert.ok(nextRouteRetry([retry], retry.retryAt) > retry.retryAt);
  }
  for (const blocked of [failedRoute(retry, true), failedRoute(undefined, false)]) {
    assert.equal(nextRouteRetry([blocked], Date.now()), null);
    assert.equal(routeCanRun(blocked, Date.now()), false);
  }
  assert.deepEqual(restoreRouteRetry(2_000, 1_000), { failures: 1, retryAt: 2_000, retryable: true });
  assert.equal(restoreRouteRetry(2_000, 3_000), null);
});

test("Worker map endpoints reuse successful results without KV writes and retry incomplete service-area searches", async (t) => {
  const { default: worker } = await import("../dist/server/index.js");
  const kv = {
    async get(key) {
      assert.ok(!key.startsWith("amap-"), "cache miss must not read any map keys from KV");
      return null;
    },
    async put() { assert.fail("map results must not spend a durable write"); },
  };
  const env = { ROADBOOK_KV: kv, AMAP_WEB_SERVICE_KEY: "test-key" };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const request = (path) => worker.fetch(new Request("https://roadbook.example" + path), env, ctx);
  let drivingCalls = 0;
  let searchCalls = 0;
  let aroundCalls = 0;
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/driving")) {
      drivingCalls++;
      return Response.json({ status: "1", route: { paths: [{ distance: "1000", cost: { duration: "120" },
        steps: [{ road_name: "测试高速", polyline: "100,36;100.1,36;100.2,36" }] }] } });
    }
    if (url.pathname.endsWith("/around")) {
      aroundCalls++;
      if (aroundCalls === 1) return Response.json({ status: "0", info: "temporary failure" });
      return Response.json({ status: "1", pois: [] });
    }
    searchCalls++;
    return Response.json({ status: "1", pois: [] });
  });
  const coords = "?origin=100,36&destination=100.2,36";
  const route = "/api/amap/route" + coords;
  assert.equal((await request(route)).headers.get("X-Route-Cache"), "MISS");
  assert.equal((await request(route)).headers.get("X-Route-Cache"), "HIT");
  assert.equal(drivingCalls, 1);
  const search = "/api/amap/search?keywords=test";
  assert.equal((await request(search)).headers.get("X-Search-Cache"), "MISS");
  assert.equal((await request(search)).headers.get("X-Search-Cache"), "HIT");
  assert.equal(searchCalls, 1);
  const serviceAreas = "/api/amap/service-areas" + coords;
  const failure = await request(serviceAreas);
  assert.equal(failure.status, 502);
  assert.equal(failure.headers.get("Cache-Control"), "no-store");
  assert.equal((await request(serviceAreas)).headers.get("X-Service-Area-Cache"), "MISS");
  assert.equal((await request(serviceAreas)).headers.get("X-Service-Area-Cache"), "HIT");
  assert.equal(aroundCalls, 2);
});
