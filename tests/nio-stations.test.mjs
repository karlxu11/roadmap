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
  const searches = [];
  t.mock.method(globalThis, "fetch", async input => {
    const target = new URL(input);
    searches.push([target.searchParams.get("radius"), target.searchParams.get("extensions")]);
    assert.equal(target.host, "restapi.amap.com");
    assert.equal(target.searchParams.get("keywords"), "蔚来换电站");
    if (searches.length === 1) return Response.json({ status: "0" });
    const pois = [
      { name: "蔚来超充站", location: "114.565,24.445" },
      { name: "其他换电站", location: "114.565,24.445" },
      // ~1.1 km away: outside even the widened 800 m search.
      { name: "蔚来换电站(对向)", location: "114.565,24.455" },
    ];
    if (searches.length === 2) pois.push({ name: "蔚来换电站", location: "114.565473,24.445354", address: "连平服务区" });
    return Response.json({ status: "1", pois });
  });
  assert.equal((await request("a", "")).status, 400);
  assert.equal((await request("a", "114,24", "")).status, 503);
  assert.equal((await request("a")).status, 502);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await (await request("a")).json()).station,
      { name: "蔚来换电站", lng: 114.565473, lat: 24.445354, area: "连平服务区" });
  }
  // No qualified POI for scope b: 300 m first, then one widened 800 m search.
  assert.equal((await (await request("b")).json()).station, null);
  assert.deepEqual(searches, [["300", "all"], ["300", "all"], ["300", "all"], ["800", "all"]]);
});

test("matching widens to 800 m, scores name over distance and filters closed POIs", async t => {
  const namespace = {};
  const searches = [];
  const byLocation = {
    // Only a suspended station and a charger within 300 m; the open station
    // ~500 m away appears once the search widens.
    "114.565,24.445": radius => radius === "300"
      ? [
        { name: "蔚来换电站(暂停站)", location: "114.565,24.445", biz_ext: { opening_hours: "暂停营业" } },
        { name: "蔚来超充站", location: "114.565,24.445" },
      ]
      : [
        { name: "蔚来换电站(暂停站)", location: "114.565,24.445", biz_ext: { opening_hours: "暂停营业" } },
        { name: "蔚来换电站(远站)", location: "114.565,24.4495", biz_ext: { rating: "4.8", opening_hours: "00:00-24:00" } },
      ],
    // A weaker qualified name ~30 m away loses to the contiguous
    // 蔚来换电站 ~120 m away; the charger at 0 m never qualifies.
    "114.575,24.445": () => [
      { name: "蔚来能源充电站", location: "114.575,24.445" },
      { name: "汽车换电站(蔚来服务区站)", location: "114.575,24.44527" },
      { name: "蔚来换电站(服务区)", location: "114.575,24.44608" },
    ],
    // Equal names: the nearer one wins regardless of list order.
    "114.585,24.445": () => [
      { name: "蔚来换电站(远)", location: "114.585,24.44608" },
      { name: "蔚来换电站(近)", location: "114.585,24.44527" },
    ],
    // Closed via top-level opening_hours / biz_ext status at both radii,
    // with only a charger open: no station.
    "114.595,24.445": () => [
      { name: "蔚来换电站(关闭站)", location: "114.595,24.445", opening_hours: "已关闭" },
      { name: "蔚来换电站(停用站)", location: "114.595,24.4495", biz_ext: { business_status: "CLOSED_TEMPORARILY" } },
      { name: "蔚来超充站", location: "114.595,24.445" },
    ],
  };
  t.mock.method(globalThis, "fetch", async input => {
    const target = new URL(input);
    const location = target.searchParams.get("location");
    const radius = target.searchParams.get("radius");
    searches.push([location, radius]);
    assert.equal(target.searchParams.get("extensions"), "all");
    return Response.json({ status: "1", pois: byLocation[location](radius) });
  });
  const stationAt = async location => (await (await nioStations(namespace, "", location, "test")).json()).station;
  assert.equal((await stationAt("114.565,24.445")).name, "蔚来换电站(远站)");
  assert.equal((await stationAt("114.575,24.445")).name, "蔚来换电站(服务区)");
  assert.equal((await stationAt("114.585,24.445")).name, "蔚来换电站(近)");
  assert.equal(await stationAt("114.595,24.445"), null);
  // Widening only where 300 m found nothing qualified and open.
  assert.deepEqual(searches, [
    ["114.565,24.445", "300"], ["114.565,24.445", "800"],
    ["114.575,24.445", "300"],
    ["114.585,24.445", "300"],
    ["114.595,24.445", "300"], ["114.595,24.445", "800"],
  ]);
});

test("match results expire after 1 hour while the layer stays cached for 6", async t => {
  let now = 1_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const counts = { amap: 0, layer: 0 };
  t.mock.method(globalThis, "fetch", async input => {
    const target = new URL(input);
    if (target.host === "restapi.amap.com") {
      counts.amap++;
      return Response.json({ status: "1", pois: [{ name: "蔚来换电站", location: "114.565,24.445" }] });
    }
    counts.layer++;
    return target.host === "gateway-front-external.nio.com"
      ? config(url)
      : Response.json([{ location: "114.565,24.445" }]);
  });
  const matchNamespace = {};
  const layerNamespace = {};
  await nioStations(matchNamespace, "", "114.565,24.445", "test");
  await nioStations(layerNamespace, "", null, "");
  assert.deepEqual(counts, { amap: 1, layer: 2 });
  now += 59 * 60 * 1000;
  await nioStations(matchNamespace, "", "114.565,24.445", "test");
  await nioStations(layerNamespace, "", null, "");
  assert.deepEqual(counts, { amap: 1, layer: 2 });
  // Past 1 hour the match is re-searched; the layer is still fresh.
  now += 2 * 60 * 1000;
  await nioStations(matchNamespace, "", "114.565,24.445", "test");
  await nioStations(layerNamespace, "", null, "");
  assert.deepEqual(counts, { amap: 2, layer: 2 });
  // The layer only expires at 6 hours (stale-if-error covers that path in
  // the next test); just before, it is still served from cache.
  now += 5 * 60 * 60 * 1000 - 2 * 60 * 1000;
  await nioStations(layerNamespace, "", null, "");
  assert.equal(counts.layer, 2);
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
