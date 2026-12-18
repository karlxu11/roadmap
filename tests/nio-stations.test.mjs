import assert from "node:assert/strict";
import test from "node:test";
import { nioStations } from "../worker/nio-stations.ts";

const resource = "h5_charge_map_power_swap_resource_cdn_link";
const url = "https://cdn-udp-public.nio.com/app-touchpoint/resources/test-layer/points.json";
const config = value => Response.json({ result_code: "success", data: [{ key: resource, value }] });

test("the Worker uses the rotating NIO swap layer, omits IDs and caches only valid points", async t => {
  const { default: worker } = await import("../dist/server/index.js");
  const calls = [];
  const env = { ASSETS: {} };
  const request = () => worker.fetch(new Request("https://roadbook.example/api/nio/swap-stations"), env, {});
  t.mock.method(globalThis, "fetch", async (input, options) => {
    const target = new URL(input);
    calls.push(target.host);
    assert.equal(options.redirect, "manual");
    if (target.host === "gateway-front-external.nio.com") {
      assert.equal(target.searchParams.get("codes"), resource);
      assert.equal(target.searchParams.get("brand"), "nio");
      assert.equal(target.searchParams.has("key"), false);
      return config(url);
    }
    assert.equal(target.href, url);
    return Response.json([
      { id: "opaque", location: "114.565,24.445" }, { location: "114.5650,24.4450" },
      { location: "invalid" }, null, { location: "0,0" }, { location: "181,91" },
    ]);
  });
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await request()).json(), { points: [[114.565, 24.445]] });
  assert.equal(calls.length, 2);
});

test("unexpected resource hosts, empty layers and redirects fail closed without caching", async t => {
  const namespace = {};
  const replies = [config("https://example.com/stations.json"), config(url), Response.json([]), config(url), Response.redirect("https://example.com")];
  const calls = [];
  t.mock.method(globalThis, "fetch", async input => {
    calls.push(new URL(input).host);
    return replies.shift();
  });
  for (let i = 0; i < 3; i++) {
    const response = await nioStations(namespace, "", null, "");
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(calls.length, 5);
  assert.ok(!calls.includes("example.com"));
});

test("AMap matches the nearest named swap station, rejects chargers and isolates account caches", async t => {
  const namespace = {};
  const request = (scope, location = "114.565,24.445", key = "test") => nioStations(namespace, scope, location, key);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async input => {
    calls++;
    const target = new URL(input);
    assert.equal(target.host, "restapi.amap.com");
    assert.equal(target.searchParams.get("keywords"), "蔚来换电站");
    if (calls === 1) return Response.json({ status: "0" });
    const pois = [
      { name: "蔚来超充站", location: "114.565,24.445" },
      { name: "其他换电站", location: "114.565,24.445" },
      { name: "蔚来换电站(对向)", location: "114.565,24.448" },
    ];
    if (calls === 2) pois.push({ name: "蔚来换电站", location: "114.565473,24.445354", address: "连平服务区" });
    return Response.json({ status: "1", pois });
  });
  assert.equal((await request("a", "")).status, 400);
  assert.equal((await request("a", "114,24", "")).status, 503);
  assert.equal((await request("a")).status, 502);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await (await request("a")).json()).station,
      { name: "蔚来换电站", lng: 114.565473, lat: 24.445354, area: "连平服务区" });
  }
  assert.equal((await (await request("b")).json()).station, null);
  assert.equal(calls, 3);
});

test("expired station cache is served stale when the upstream fails", async t => {
  const namespace = {};
  let now = 1_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  let upstreamDown = false;
  t.mock.method(globalThis, "fetch", async input => {
    if (upstreamDown) throw new Error("network down");
    return new URL(input).host === "gateway-front-external.nio.com"
      ? config(url)
      : Response.json([{ location: "114.565,24.445" }]);
  });
  const fresh = await nioStations(namespace, "", null, "");
  assert.equal(fresh.status, 200);
  assert.deepEqual(await fresh.json(), { points: [[114.565, 24.445]] });
  // Past the 6-hour TTL with NIO unreachable: stale points, not a 502.
  now += 7 * 60 * 60 * 1000;
  upstreamDown = true;
  const stale = await nioStations(namespace, "", null, "");
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("x-nio-cache"), "STALE");
  assert.deepEqual(await stale.json(), { points: [[114.565, 24.445]] });
  // No cache at all still fails closed.
  assert.equal((await nioStations({}, "", null, "")).status, 502);
});
