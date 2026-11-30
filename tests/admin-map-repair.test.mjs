import assert from "node:assert/strict";
import test from "node:test";
import { needsAdminMap, planAdminMap, repairAdminMap } from "../app/admin-map-repair.ts";
import { recordedDayPaths, routeCacheKey } from "../app/prepare-share-routes.ts";
import { shareRouteCoverage } from "../app/share-routes.ts";
import { readArchivedRoadbookMap } from "../worker/shares.ts";

const stops = Array.from({ length: 4 }, (_, i) => ({ id: "s" + i, lng: 115 + i, lat: 35 }));
const roadbook = { id: "book", title: "示例", days: [{ stops }, { stops: stops.slice(0, 2) }] };
const line = (a, b) => [[a.lng, 35], [(a.lng + b.lng) / 2, 35], [b.lng, 35]];
const metric = { distance: 7000, duration: 600, tolls: 0 };

test("a privately recorded day with a 1.69 metre gap displays both segments with no lookup or repair", async () => {
  const [a, b, c] = stops;
  const first = [a, b], last = [b, c];
  const ab = line(a, b), bc = line(b, c);
  bc[0] = [b.lng, b.lat + 0.0000152];
  const book = { ...roadbook, days: [{ stops: [a, b, c] }] };
  const legs = { [a.id]: metric, [b.id]: metric };
  const paths = { [routeCacheKey(first)]: ab, [routeCacheKey(last)]: bc };
  const snapshot = { roadbook: book, legs, paths };
  assert.equal(needsAdminMap(snapshot), false);
  assert.deepEqual(planAdminMap(snapshot).requests, []);
  assert.deepEqual(recordedDayPaths(book.days[0].stops, paths), [ab, bc]);
  assert.equal(shareRouteCoverage(snapshot).missingPaths, 1);
  await repairAdminMap(snapshot, new AbortController().signal, {
    route: () => assert.fail("completed segments should not consume quota"),
    save: () => assert.fail("completed segments should not write"), progress() {},
  });
  const reads = [];
  const kv = {
    async list({ prefix }) { return { list_complete: true, keys: [{ name: prefix + ":new" }, { name: prefix + ":old" }] }; },
    async get(key) { reads.push(key); return snapshot; },
  };
  assert.deepEqual(await readArchivedRoadbookMap(kv, "owner", book), { legs, paths });
  assert.equal(reads.length, 1, "complete private segments skip older copies and share archives");

  const onlyFirst = { [routeCacheKey(first)]: ab };
  const incomplete = { ...snapshot, paths: onlyFirst };
  assert.equal(needsAdminMap(incomplete), true);
  assert.deepEqual(planAdminMap(incomplete).requests.map(r => [r.from.id, r.to.id, r.includePath]), [[b.id, c.id, true]]);
  const partialDay = { ...incomplete, roadbook: { ...book, days: [{ stops: [...book.days[0].stops, { ...c, name: "添加一个地点" }] }] } };
  assert.equal(needsAdminMap(partialDay), true);
  assert.deepEqual(planAdminMap(partialDay).requests.map(r => [r.from.id, r.to.id, r.includePath]), [[b.id, c.id, true]]);
  assert.equal(needsAdminMap({ ...partialDay, paths }), false);
});

test("partial admin repairs save successful legs and retry only the remainder", async () => {
  const initial = { roadbook, legs: { s0: metric }, paths: { [routeCacheKey(stops.slice(0, 2))]: line(stops[0], stops[1]) } };
  const firstCalls = [], secondCalls = [], writes = [];
  const first = await repairAdminMap(initial, new AbortController().signal, {
    route: async ({ from, to }) => {
      firstCalls.push(from.id);
      return from.id === "s2" ? null : { ...metric, path: line(from, to) };
    },
    save: async map => { writes.push(map); return map; },
    progress() {},
  });
  assert.deepEqual(firstCalls, ["s1", "s2"]);
  assert.equal(writes.length, 1);
  assert.deepEqual(first.legs.s0, metric);
  assert.deepEqual(first.legs.s1, metric);
  assert.equal(first.legs.s2, undefined);
  const second = await repairAdminMap({ roadbook, ...first }, new AbortController().signal, {
    route: async ({ from, to }) => { secondCalls.push(from.id); return { ...metric, path: line(from, to) }; },
    save: async map => map, progress() {},
  });
  assert.deepEqual(secondCalls, ["s2"]);
  assert.equal(needsAdminMap({ roadbook, ...second }), false);
});

test("a quota or credential error stops new calls while preserving earlier successful results", async () => {
  const calls = [], writes = [];
  await assert.rejects(repairAdminMap({ roadbook, legs: {} }, new AbortController().signal, {
    route: async ({ from, to }) => {
      calls.push(from.id);
      if (from.id === "s1") throw new Error("quota");
      return { ...metric, path: line(from, to) };
    },
    save: async map => { writes.push(map); return map; }, progress() {},
  }), /quota/);
  assert.deepEqual(calls, ["s0", "s1"]);
  assert.deepEqual(writes.map(map => Object.keys(map.legs)), [["s0"]]);
});

test("leaving the reader stops further route requests and stale writes", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(repairAdminMap({ roadbook, legs: {} }, controller.signal, {
    route: async () => { calls++; controller.abort(); return metric; },
    save: () => assert.fail("stale save"), progress: () => assert.fail("stale update"),
  }), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("a day can reuse unsimplified AMap segments snapped to the same remote waypoint across checkpoints", async () => {
  const places = Array.from({ length: 11 }, (_, i) => ({ id: "p" + i, lng: 114 + i * 0.1, lat: 32 }));
  const book = { id: "remote", title: "山间行程", days: [{ stops: places }] };
  const snapshot = { roadbook: book, legs: {} };
  const day = routeCacheKey(places);
  for (const scenario of ["continuous", "gap", "missing", "straight"]) {
    const writes = [];
    const saved = await repairAdminMap(snapshot, new AbortController().signal, {
      route: async ({ from, to }) => {
        if (from.id === "p8" && scenario === "missing") return null;
        const start = [from.lng, from.id === "p8" ? 32.06 + (scenario === "gap" ? 0.0001 : 0.000004) : 32];
        const end = [to.lng, to.id === "p8" ? 32.06 : 32];
        const path = scenario === "straight" && from.id === "p8" ? [start, end] : [start, [(from.lng + to.lng) / 2, 32.01], end];
        return { ...metric, path };
      },
      save: async map => { writes.push(map); return map; }, progress() {},
    });
    assert.equal(writes.length, 2);
    assert.equal(Boolean(writes[0].paths[day]), false);
    if (scenario === "continuous") {
      assert.ok(saved.paths[day].some(p => p[1] === 32.06));
      assert.equal(needsAdminMap({ ...snapshot, ...saved }), false);
    } else {
      assert.equal(saved.paths[day], undefined, scenario);
    }
  }
});
