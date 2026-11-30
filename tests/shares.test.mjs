import assert from "node:assert/strict";
import test from "node:test";
import { manageShares, readPublicShare, revokeUserShares, sharePageAvailable } from "../worker/shares.ts";
import { changeShareAccess } from "../worker/share-registry.ts";
import { planShareRoutes, routeCacheKey } from "../app/prepare-share-routes.ts";

import { createAliasNamespace } from "./helpers/share-aliases.mjs";

function setup() {
  const rows = new Map();
  const writes = [];
  const reads = [];
  const lists = [];
  function live(row) {
    return row && (row.expiration === undefined || row.expiration * 1000 > Date.now());
  }
  const kv = {
    async get(key, type) {
      reads.push(key);
      const row = rows.get(key);
      return live(row) ? (type === "json" ? JSON.parse(row.value) : row.value) : null;
    },
    async put(key, value, options = {}) {
      if (options.metadata !== undefined) {
        const wire = JSON.stringify(options.metadata);
        assert.ok([...wire].every((character) => character.charCodeAt(0) < 128));
        assert.ok(Buffer.byteLength(wire) <= 1024);
      }
      writes.push(key);
      rows.set(key, { value, ...options });
    },
    async list({ prefix, limit = 1000, cursor }) {
      lists.push(prefix);
      const keys = [...rows].filter(([name, row]) => name.startsWith(prefix) && live(row)).map(([name, row]) => ({ name, metadata: row.metadata, expiration: row.expiration }));
      keys.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const offset = Number(cursor ?? 0);
      const next = offset + limit;
      return { keys: keys.slice(offset, next), list_complete: next >= keys.length, cursor: String(next) };
    },
    async delete(key) { rows.delete(key); },
  };
  const aliases = createAliasNamespace(kv);
  const call = (ownerId, method, token, body, params = {}) => manageShares(new Request("https://example.com/api/shares?" + new URLSearchParams({ token: token ?? "", ...params }), {
    method, body: body === undefined ? undefined : JSON.stringify(body),
  }), kv, ownerId, aliases);
  const list = async (ownerId, params) => (await (await call(ownerId, "GET", "", undefined, params)).json()).links;
  const renew = (ownerId, token, body) => call(ownerId, "POST", "", body, { renew: token });
  return { kv, call, list, renew, writes, reads, lists, rows, aliases };
}

const trip = (id, title) => ({ version: 1, createdAt: new Date().toISOString(), roadbook: { id, title, days: [] }, legs: {} });

test("parallel creates and saves keep each user's links independent and write once per save", async () => {
  const { kv, call, writes, lists, aliases } = setup();
  const [left, right, other] = await Promise.all(["left", "right", "other"].map(async (alias) =>
    (await call(alias === "other" ? "bob" : "alice", "POST", "", { alias, snapshot: trip(alias, "old") })).json()));
  writes.length = 0;
  const updates = await Promise.all([left, right, other].map((link) =>
    call(link === other ? "bob" : "alice", "PUT", link.token, trip(link.alias, link.alias + " updated"))));
  assert.ok(updates.every((r) => r.ok));
  assert.equal(writes.length, 3);
  assert.equal(new Set(writes).size, 3);
  assert.equal(lists.length, 0);
  const list = await (await call("alice", "GET")).json();
  assert.deepEqual(list.links.map((l) => l.roadbookTitle).sort(), ["left updated", "right updated"]);
  assert.deepEqual(lists, ["roadbook-share-content:alice:"]);
  assert.equal((await call("bob", "PUT", left.token, trip("fake", "discard"))).status, 404);
  assert.equal((await (await readPublicShare(kv, left.alias, aliases)).json()).snapshot.roadbook.title, "left updated");
  await revokeUserShares(kv, "bob", aliases);
  assert.equal((await readPublicShare(kv, other.token)).status, 404);
  assert.equal((await readPublicShare(kv, left.token)).status, 200);
});

test("an in-flight save cannot leave private data after revocation or reopen the alias", { timeout: 5000 }, async () => {
  const { call, kv, aliases } = setup();
  const { token } = await (await call("owner", "POST", "", { alias: "trip-1", snapshot: trip("id", "first") })).json();
  const realPut = kv.put;
  let release;
  const pause = new Promise((resolve) => { release = resolve; });
  let started;
  const startedWrite = new Promise((resolve) => { started = resolve; });
  kv.put = async (...args) => {
    if (args[0].endsWith(token)) { started(); await pause; }
    return realPut(...args);
  };
  const oldSave = call("owner", "PUT", token, trip("id", "late"));
  await startedWrite;
  const deletion = call("owner", "DELETE", token);
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const [, revoked] = await Promise.all([oldSave, deletion]);
  assert.equal(revoked.status, 200);
  assert.equal(await kv.get("roadbook-share-content:owner:" + token), null);
  for (const reference of [token, "trip-1"]) assert.equal((await readPublicShare(kv, reference, aliases)).status, 404);
  assert.deepEqual((await (await call("owner", "GET")).json()).links, []);
  assert.equal((await call("owner", "POST", "", { alias: "trip-1", snapshot: trip("id", "again") })).status, 409);
});

test("legacy unowned and permanent aliases read existing snapshots, update in place and remain revoked", async () => {
  const { call, kv, rows, writes } = setup();
  const token = "old-token-123456789";
  const old = trip("id", "first");
  const link = { token, alias: "老路书", createdAt: old.createdAt, expiresAt: "2020-01-01T00:00:00Z", permanent: true, roadbookId: "id", roadbookTitle: "first" };
  await kv.put("roadbook-shares:index", JSON.stringify([link]));
  await kv.put("roadbook-share:" + token, JSON.stringify(old));
  assert.deepEqual((await (await readPublicShare(kv, link.alias)).json()).snapshot, old);
  assert.equal((await call("other", "PUT", token, old)).status, 404);
  writes.length = 0;
  const next = trip("new", "updated");
  assert.ok((await call("u_admin", "PUT", token, next)).ok);
  assert.deepEqual(writes, ["roadbook-share-content:u_admin:" + token]);
  assert.equal(rows.get(writes[0]).expiration, undefined);
  assert.deepEqual((await (await readPublicShare(kv, token)).json()).snapshot, next);
  const links = (await (await call("u_admin", "GET")).json()).links;
  assert.equal(links[0].roadbookId, "new");
  assert.ok((await call("u_admin", "DELETE", token)).ok);
  assert.deepEqual((await (await call("u_admin", "GET")).json()).links, []);
  assert.equal((await readPublicShare(kv, link.alias)).status, 404);
});

test("owners who have never shared skip directory listing", async () => {
  const { call, lists } = setup();
  await call("another", "POST", "", { alias: "unused", snapshot: trip("other", "Other") });
  assert.deepEqual((await (await call("first-time", "GET")).json()).links, []);
  assert.deepEqual(lists, []);
});

test("a failed publication cleans up and retries; two owners concurrently claiming the same alias have one winner", async () => {
  const { call, kv, aliases } = setup();
  const put = kv.put;
  kv.put = async (...args) => {
    if (args[0].startsWith("roadbook-share:")) throw new Error("daily quota");
    return put(...args);
  };
  const body = { alias: "same-alias", snapshot: trip("one", "One") };
  assert.equal((await call("alice", "POST", "", body)).status, 503);
  assert.deepEqual((await (await call("alice", "GET")).json()).links, []);
  kv.put = put;
  const results = await Promise.all(["alice", "bob"].map((owner) => call(owner, "POST", "", body)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winner = await results.find((r) => r.ok).json();
  assert.deepEqual((await (await readPublicShare(kv, "same-alias", aliases)).json()).snapshot, body.snapshot);
  const active = [];
  for (const owner of ["alice", "bob"]) active.push(...(await (await call(owner, "GET")).json()).links);
  assert.deepEqual(active.map((link) => link.token), [winner.token]);
});

test("legacy snapshots whose old index stamp was not renewed remain readable while their KV value exists", async () => {
  const { kv, call, renew, aliases } = setup();
  const token = "legacy-token-still-valid";
  const snapshot = trip("trip", "renewed");
  await kv.put("roadbook-shares:index", JSON.stringify([{ token, alias: "renewed", ownerId: "alice", createdAt: snapshot.createdAt,
    expiresAt: "2020-01-01T00:00:00Z", roadbookId: "trip", roadbookTitle: "renewed" }]));
  await kv.put("roadbook-share:" + token, JSON.stringify(snapshot));
  assert.equal((await renew("alice", token, { duration: "1y", snapshot: trip("trip", "draft") })).status, 409);
  assert.equal((await readPublicShare(kv, "renewed")).status, 200);
  assert.equal((await call("alice", "PUT", token, snapshot)).status, 200);
  await revokeUserShares(kv, "alice", aliases);
  assert.equal((await readPublicShare(kv, token)).status, 404);
});

test("a missing alias binding affects creation; a lost reply after a committed claim recovers its token", async () => {
  const { kv, aliases } = setup();
  const body = { alias: "committed", snapshot: trip("trip", "ready") };
  const publish = (registry) => manageShares(new Request("https://example.com/api/shares", {
    method: "POST", body: JSON.stringify(body),
  }), kv, "owner", registry);
  assert.equal((await publish(undefined)).status, 503);
  const get = aliases.get.bind(aliases);
  aliases.get = (name) => ({
    async fetch(url, init) {
      const response = await get(name).fetch(url, init);
      if (init?.method === "PUT") throw new Error("lost response");
      return response;
    },
  });
  const result = await publish(aliases);
  assert.equal(result.status, 200);
  const { token } = await result.json();
  assert.deepEqual((await (await readPublicShare(kv, token)).json()).snapshot, body.snapshot);
});

test("Chinese aliases and short or oversized Unicode titles survive publish, list, read, update and revoke", async () => {
  const { call, kv, aliases, reads } = setup();
  const alias = "江南春游";
  const snapshot = trip("杭州-苏州", "江南春日🌸");
  const result = await call("alice", "POST", "", { alias, snapshot });
  assert.equal(result.status, 200);
  const { token } = await result.json();
  const key = "roadbook-share-content:alice:" + token;
  reads.length = 0;
  let listed = (await (await call("alice", "GET")).json()).links[0];
  assert.equal(listed.alias, alias);
  assert.equal(listed.roadbookTitle, snapshot.roadbook.title);
  assert.equal(reads.includes(key), false);

  const updated = trip("景点".repeat(128), "长标题🌸".repeat(260));
  assert.ok((await call("alice", "PUT", token, updated)).ok);
  reads.length = 0;
  listed = (await (await call("alice", "GET")).json()).links[0];
  assert.equal(listed.roadbookTitle, updated.roadbook.title);
  assert.equal(listed.roadbookId, updated.roadbook.id);
  assert.ok(reads.includes(key));
  assert.deepEqual((await (await readPublicShare(kv, alias, aliases)).json()).snapshot, updated);
  assert.ok((await call("alice", "DELETE", token)).ok);
  assert.deepEqual((await (await call("alice", "GET")).json()).links, []);
  assert.equal((await readPublicShare(kv, alias, aliases)).status, 404);
});

test("listing and interrupted revocation accept existing object metadata", async () => {
  const { call, kv, rows } = setup();
  const snapshot = trip("中文行程", "旧版标题");
  const { token } = await (await call("alice", "POST", "", { alias: "旧别名", snapshot })).json();
  const old = { ownerId: "alice", token, alias: "旧别名", createdAt: snapshot.createdAt,
    expiresAt: new Date(Date.now() + 86400000).toISOString(), roadbookId: "中文行程", roadbookTitle: "旧版标题" };
  rows.get("roadbook-share-content:alice:" + token).metadata = old;
  assert.deepEqual((await (await call("alice", "GET")).json()).links, [old]);
  await kv.delete("roadbook-share:" + token);
  assert.ok((await call("alice", "DELETE", token)).ok);
  assert.deepEqual((await (await call("alice", "GET")).json()).links, []);
});

test("management history distinguishes renewed, expired, missing permanent and revoked legacy shares within the account", async () => {
  const { kv, list, call, aliases, reads, writes, lists, rows } = setup();
  const oldDate = "2020-01-01T00:00:00.000Z";
  const renewedUntil = Math.floor(Date.now() / 1000) + 86400;
  const snapshot = trip("shared-trip", "原路书");
  const legacy = (label, fields = {}) => ({
    token: "old-token-" + label.padEnd(16, "0"), alias: label, createdAt: oldDate, expiresAt: oldDate,
    roadbookId: "shared-trip", roadbookTitle: "原路书", ...fields,
  });
  const renewed = legacy("renewed");
  const expired = legacy("expired");
  const missingPermanent = legacy("long-gone", { permanent: true });
  const revoked = legacy("revoked", { revoked: true });
  const other = legacy("private", { ownerId: "another-user" });
  await kv.put("roadbook-shares:index", JSON.stringify([renewed, expired, missingPermanent, revoked, other]));
  await kv.put("roadbook-share:" + renewed.token, JSON.stringify(snapshot), { expiration: renewedUntil });
  await kv.put("roadbook-share:" + other.token, JSON.stringify(snapshot));
  writes.length = 0;
  reads.length = 0;
  lists.length = 0;
  const history = await list("u_admin", { history: "1" });
  assert.deepEqual(history.map((link) => link.alias).sort(), ["expired", "long-gone", "renewed"]);
  assert.equal(history.find((link) => link.alias === "renewed").expiresAt, new Date(renewedUntil * 1000).toISOString());
  assert.equal(history.find((link) => link.alias === "renewed").unavailable, undefined);
  assert.ok(history.filter((link) => link.alias !== "renewed").every((link) => link.unavailable));
  assert.deepEqual(writes, []);
  assert.deepEqual(reads, ["roadbook-shares:index"]);
  assert.deepEqual(lists, ["roadbook-share-content:u_admin:", "roadbook-share-history:u_admin:", "roadbook-share:"]);
  assert.deepEqual((await list("u_admin")).map((link) => link.alias), ["renewed"]);
  assert.deepEqual((await list("another-user", { history: "1" })).map((link) => link.alias), ["private"]);
  assert.equal((await readPublicShare(kv, renewed.alias, aliases)).status, 200);
  assert.equal((await readPublicShare(kv, expired.alias, aliases)).status, 404);
  assert.equal((await readPublicShare(kv, missingPermanent.alias, aliases)).status, 404);

  lists.length = 0;
  assert.deepEqual(await list("u_admin", { roadbookId: "never-shared" }), []);
  assert.deepEqual(lists, ["roadbook-share-content:u_admin:"]);
  assert.deepEqual((await list("u_admin", { roadbookId: "shared-trip" })).map((link) => link.alias), ["renewed"]);
  assert.ok((await call("u_admin", "PUT", renewed.token, trip("copy", "我的副本"), { relink: "1" })).ok);
  assert.equal(rows.get("roadbook-share-content:u_admin:" + renewed.token).expiration, undefined);
  assert.equal(rows.get("roadbook-share:" + renewed.token).expiration, renewedUntil);
  await kv.delete("roadbook-share:" + renewed.token);
  await kv.delete("roadbook-share-content:u_admin:" + renewed.token);
  const rebound = (await list("u_admin", { history: "1" })).find((link) => link.alias === "renewed");
  assert.equal(rebound.unavailable, true);
  assert.equal(rebound.roadbookId, "copy");

  assert.equal((await call("another-user", "DELETE", expired.token)).status, 404);
  assert.ok((await call("u_admin", "DELETE", expired.token)).ok);
  assert.equal(rows.get("roadbook-share-content:u_admin:" + expired.token + ":revoked").expiration, undefined);
  assert.ok(!(await list("u_admin", { history: "1" })).some((link) => link.token === expired.token));
});

test("partial access directory pages continue or check the exact remaining legacy token", async () => {
  const { kv, list } = setup();
  const candidates = ["a", "b", "x", "z"].map((letter) => ({
    token: letter.repeat(16), alias: letter, createdAt: "2020-01-01", expiresAt: "2020-02-01",
    roadbookId: "trip", roadbookTitle: "Trip", ownerId: "owner",
  }));
  await kv.put("roadbook-shares:index", JSON.stringify(candidates));
  for (const name of ["b", "m", "n", "x", "z"]) await kv.put("roadbook-share:" + name.repeat(16), JSON.stringify(trip("trip", name)));
  const originalList = kv.list;
  kv.list = (options) => originalList(options.prefix === "roadbook-share:" ? { ...options, limit: 1 } : options);
  const history = await list("owner", { history: "1" });
  assert.deepEqual(history.filter((link) => !link.unavailable).map((link) => link.alias).sort(), ["b", "x", "z"]);
  assert.ok(history.filter((link) => !link.unavailable).every((link) => link.permanent));
  assert.deepEqual(history.filter((link) => link.unavailable).map((link) => link.alias), ["a"]);
});

test("pre-retention shares whose snapshot is gone keep their last explicit binding and can be removed by their owner", async () => {
  const { kv, rows, list, call, writes } = setup();
  const { token } = await (await call("alice", "POST", "", { alias: "history-alias", snapshot: trip("source", "Title") })).json();
  const receiptKey = "roadbook-share-history:alice:" + token;
  const contentKey = "roadbook-share-content:alice:" + token;
  const accessKey = "roadbook-share:" + token;
  const oversizedTitle = "多日自驾".repeat(300);
  assert.ok((await call("alice", "PUT", token, trip("independent", oversizedTitle), { relink: "1" })).ok);
  assert.equal(rows.get(receiptKey).metadata, undefined);
  writes.length = 0;
  assert.ok((await call("alice", "PUT", token, trip("independent", "当前标题"))).ok);
  assert.deepEqual(writes, [contentKey]);
  assert.equal((await list("alice", { history: "1" }))[0].roadbookTitle, "当前标题");
  await kv.delete(accessKey);
  await kv.delete(contentKey);
  writes.length = 0;
  const [history] = await list("alice", { history: "1" });
  assert.equal(history.roadbookId, "independent");
  assert.equal(history.roadbookTitle, oversizedTitle);
  assert.equal(history.unavailable, true);
  assert.deepEqual(await list("alice", { roadbookId: "independent" }), []);
  assert.deepEqual(await list("bob", { history: "1" }), []);
  assert.deepEqual(writes, []);
  assert.equal((await readPublicShare(kv, token)).status, 404);
  assert.equal(JSON.parse(rows.get(receiptKey).value).roadbook, undefined);
  assert.equal((await call("bob", "DELETE", token)).status, 404);
  assert.ok((await call("alice", "DELETE", token)).ok);
  assert.deepEqual(await list("alice", { history: "1" }), []);
  assert.equal(rows.has(receiptKey), false);
});

test("failed publication leaves no receipt, and account cleanup removes expired and hidden receipts", async () => {
  const { kv, call, list, rows, aliases } = setup();
  const realPut = kv.put;
  kv.put = async (...args) => {
    if (args[0].startsWith("roadbook-share-history:")) throw new Error("quota exceeded");
    return realPut(...args);
  };
  const body = { alias: "retry-history", snapshot: trip("id", "Title") };
  assert.equal((await call("owner", "POST", "", body)).status, 503);
  assert.deepEqual(await list("owner", { history: "1" }), []);
  kv.put = realPut;
  const { token } = await (await call("owner", "POST", "", body)).json();
  await kv.delete("roadbook-share:" + token);
  await kv.delete("roadbook-share-content:owner:" + token);
  const receiptKey = "roadbook-share-history:owner:" + token;
  const receipt = rows.get(receiptKey);
  await revokeUserShares(kv, "owner", aliases);
  assert.equal(rows.has(receiptKey), false);
  rows.set(receiptKey, receipt); // Simulate a stale in-flight rebind after deletion.
  assert.deepEqual(await list("owner", { history: "1" }), []);
  await revokeUserShares(kv, "owner", aliases);
  assert.equal(rows.has(receiptKey), false);
});

const expiredLegacy = (fields = {}) => ({
  token: "historic-share-123456", alias: "旧行程", roadbookId: "trip", roadbookTitle: "旧路线",
  createdAt: "2020-01-01T00:00:00.000Z", expiresAt: "2020-01-31T00:00:00.000Z", ...fields,
});

for (const [duration, start, end] of [
  ["30d", "2027-01-31T12:34:56Z", "2027-03-02T12:34:56Z"],
  ["3m", "2027-11-30T12:34:56Z", "2028-02-29T12:34:56Z"],
  ["6m", "2027-08-31T12:34:56Z", "2028-02-29T12:34:56Z"],
  ["1y", "2028-02-29T12:34:56Z", "2029-02-28T12:34:56Z"],
  // 00:15 on January 31 in China renews until 00:15 on April 30.
  ["3m", "2027-01-30T16:15:00Z", "2027-04-29T16:15:00Z"],
]) {
  test(`renewing a legacy URL for ${duration} from ${start} uses the requested calendar term`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(start) });
    const { kv, renew, list, aliases, call } = setup();
    // Some missing snapshots had been marked permanent, despite no remaining public data.
    const old = expiredLegacy({ permanent: duration === "1y" });
    await kv.put("roadbook-shares:index", JSON.stringify([old]));
    const snapshot = trip("trip", "当前可编辑路线");
    const response = await renew("u_admin", old.token, { duration, snapshot });
    assert.equal(response.status, 200);
    const { link } = await response.json();
    assert.equal(link.token, old.token);
    assert.equal(link.alias, old.alias);
    assert.equal(link.createdAt, old.createdAt);
    assert.equal(link.expiresAt, new Date(end).toISOString());
    assert.ok(!link.permanent && !link.unavailable);
    for (const ref of [old.alias, old.token]) {
      assert.deepEqual((await (await readPublicShare(kv, ref, aliases)).json()).snapshot, snapshot);
    }
    const edited = trip("trip", "续期后更新");
    assert.ok((await call("u_admin", "PUT", old.token, edited)).ok);
    assert.deepEqual((await (await readPublicShare(kv, old.alias, aliases)).json()).snapshot, edited);
    const [listed] = await list("u_admin", { history: "1" });
    assert.equal(listed.expiresAt, link.expiresAt);
    assert.equal(listed.roadbookTitle, edited.roadbook.title);
    t.mock.timers.setTime(Date.parse(link.expiresAt));
    assert.equal((await readPublicShare(kv, old.token, aliases)).status, 404);
    assert.deepEqual(await list("u_admin", { roadbookId: old.roadbookId }), []);
  });
}

test("a pre-upgrade share can use its source after KV expiry; retries never add a second term", async (t) => {
  const initial = Date.parse("2027-06-01T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: initial });
  const { kv, call, renew, aliases, rows } = setup();
  const saved = trip("source", "起初版本");
  const { token, alias } = await (await call("owner", "POST", "", { alias: "retained", snapshot: saved })).json();
  // Before retention, both keys expired together.
  rows.get("roadbook-share-content:owner:" + token).expiration = rows.get("roadbook-share:" + token).expiration;
  const fallback = trip("source", "当前原稿");
  const body = { duration: "30d", snapshot: fallback };
  assert.equal((await renew("owner", token, body)).status, 409);
  t.mock.timers.setTime(initial + 31 * 86400000);
  assert.equal((await readPublicShare(kv, alias, aliases)).status, 404);
  const first = await renew("owner", token, body);
  assert.equal(first.status, 200);
  const { link } = await first.json();
  assert.equal(link.roadbookTitle, fallback.roadbook.title);
  t.mock.timers.setTime(Date.now() + 2 * 86400000);
  const retry = await renew("owner", token, { ...body, snapshot: saved });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).link.expiresAt, link.expiresAt);
  assert.deepEqual((await (await readPublicShare(kv, alias, aliases)).json()).snapshot, fallback);

  const copy = trip("imported-copy", "独立编辑的副本");
  assert.ok((await call("owner", "PUT", token, copy, { relink: "1" })).ok);
  t.mock.timers.setTime(Date.parse(link.expiresAt) + 86400000);
  const renewedCopy = await renew("owner", token, { duration: "6m", prepareRoutes: true });
  assert.equal(renewedCopy.status, 200);
  assert.deepEqual((await (await readPublicShare(kv, alias, aliases)).json()).snapshot, copy);
});

test("renewal prefers a surviving owner-scoped snapshot to a newer browser draft", async () => {
  const { kv, renew, aliases } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const retained = trip(old.roadbookId, "原分享快照");
  await kv.put("roadbook-share-content:alice:" + old.token, JSON.stringify(retained));
  const res = await renew("alice", old.token, { duration: "3m", snapshot: trip(old.roadbookId, "未发布修改") });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).link.roadbookTitle, retained.roadbook.title);
  assert.deepEqual((await (await readPublicShare(kv, old.alias, aliases)).json()).snapshot, retained);
});

test("missing sources, wrong owners, invalid terms and revoked records cannot publish a share", async () => {
  const { kv, call, renew, aliases, writes } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  const revoked = expiredLegacy({ token: "revoked-legacy-222", alias: "撤销过", ownerId: "alice", revoked: true });
  await kv.put("roadbook-shares:index", JSON.stringify([old, revoked]));
  writes.length = 0;
  const snapshot = trip(old.roadbookId, "原稿");
  assert.equal((await renew("bob", old.token, { duration: "30d", snapshot })).status, 404);
  assert.equal((await renew("alice", revoked.token, { duration: "30d", snapshot })).status, 404);
  assert.equal((await renew("alice", "never-issued-token", { duration: "30d", snapshot })).status, 404);
  assert.equal((await renew("alice", old.token, { duration: "forever", snapshot })).status, 400);
  assert.equal((await renew("alice", old.token, { duration: "3m" })).status, 409);
  assert.ok(!(await renew("alice", old.token, { duration: "30d", snapshot: trip("unrelated", "另一条路线") })).ok);
  assert.deepEqual(writes, []);
  assert.equal((await readPublicShare(kv, old.token, aliases)).status, 404);

  assert.ok((await call("alice", "DELETE", old.token)).ok);
  // Model an edge that can still read the old index before the KV tombstone arrives.
  await kv.delete("roadbook-share-content:alice:" + old.token + ":revoked");
  assert.equal((await renew("alice", old.token, { duration: "30d", snapshot })).status, 404);
  assert.equal((await readPublicShare(kv, old.alias, aliases)).status, 404);
});

test("interrupted renewal leaves the old URL closed until a successful retry", async () => {
  const { kv, renew, aliases } = setup();
  const old = expiredLegacy();
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const put = kv.put;
  kv.put = async (key, ...rest) => {
    if (key === "roadbook-share:" + old.token) throw new Error("quota exceeded");
    return put(key, ...rest);
  };
  const body = { duration: "6m", snapshot: trip(old.roadbookId, "恢复") };
  assert.equal((await renew("u_admin", old.token, body)).status, 503);
  assert.equal((await readPublicShare(kv, old.token, aliases)).status, 404);
  kv.put = put;
  assert.equal((await renew("u_admin", old.token, body)).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, old.alias, aliases)).json()).snapshot, body.snapshot);
});

test("removing an interrupted renewal erases its staged snapshot", async () => {
  const { kv, rows, renew, call } = setup();
  const old = expiredLegacy();
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const put = kv.put;
  kv.put = async (key, ...args) => {
    if (key.startsWith("roadbook-share-history:")) throw new Error("quota exceeded");
    return put(key, ...args);
  };
  const body = { duration: "6m", snapshot: trip(old.roadbookId, "暂存原稿") };
  assert.equal((await renew("u_admin", old.token, body)).status, 503);
  const prefix = "roadbook-share-content:u_admin:" + old.token;
  const staged = [...rows.keys()].filter((key) => key.startsWith(prefix));
  assert.equal(staged.length, 1);
  assert.equal((await readPublicShare(kv, old.token)).status, 404);
  kv.put = put;
  assert.ok((await call("u_admin", "DELETE", old.token)).ok);
  assert.equal(rows.has(staged[0]), false);
  assert.equal((await renew("u_admin", old.token, body)).status, 404);
});

test("renewal preserves the original destination of an alias already claimed by another link", async () => {
  const { kv, call, renew, aliases } = setup();
  const old = expiredLegacy();
  const published = trip("another-book", "另一条有效分享");
  const winner = await call("other-owner", "POST", "", { alias: old.alias, snapshot: published });
  assert.equal(winner.status, 200);
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const renewal = await renew("u_admin", old.token, { duration: "1y", snapshot: trip(old.roadbookId, "原稿") });
  assert.equal(renewal.status, 409);
  assert.equal((await renewal.json()).error, "share_alias_conflict");
  assert.equal((await readPublicShare(kv, old.token, aliases)).status, 404);
  assert.deepEqual((await (await readPublicShare(kv, old.alias, aliases)).json()).snapshot, published);
});

test("an overlapping renewal and removal leave both the original token and alias revoked", { timeout: 5000 }, async () => {
  const { kv, renew, aliases, call, list } = setup();
  const old = expiredLegacy();
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const put = kv.put;
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  kv.put = async (key, ...rest) => {
    if (key === "roadbook-share:" + old.token) { writing.resolve(); await resume.promise; }
    return put(key, ...rest);
  };
  const body = { duration: "1y", snapshot: trip(old.roadbookId, "恢复") };
  const renewal = renew("u_admin", old.token, body);
  await writing.promise;
  const removal = call("u_admin", "DELETE", old.token);
  // Let the concurrent DELETE reach its handler while the renewal is paused.
  await new Promise((resolve) => setImmediate(resolve));
  resume.resolve();
  const [, deleted] = await Promise.all([renewal, removal]);
  assert.ok(deleted.ok);
  for (const ref of [old.token, old.alias]) assert.equal((await readPublicShare(kv, ref, aliases)).status, 404);
  assert.deepEqual(await list("u_admin", { history: "1" }), []);
  assert.equal((await renew("u_admin", old.token, body)).status, 404);
});

test("a renewal following an in-flight save retains its last committed snapshot for the new term", { timeout: 5000 }, async (t) => {
  const initial = Date.parse("2028-01-03T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: initial });
  const { kv, call, renew, aliases, list } = setup();
  const original = trip("trip", "初次分享");
  const { token, alias } = await (await call("owner", "POST", "", { alias: "late-save", snapshot: original })).json();
  const oldDraft = trip("trip", "过期前尚未完成的保存");
  const renewedSnapshot = trip("trip", "续期选中的版本");
  const originalPut = kv.put;
  const writing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  kv.put = async (key, value, options) => {
    if (value === JSON.stringify(oldDraft)) { writing.resolve(); await resume.promise; }
    return originalPut(key, value, options);
  };
  const saving = call("owner", "PUT", token, oldDraft);
  await writing.promise;
  t.mock.timers.setTime(initial + 31 * 86400000);
  const renewing = renew("owner", token, { duration: "1y", snapshot: renewedSnapshot });
  await new Promise((resolve) => setImmediate(resolve));
  resume.resolve();
  const [save, renewal] = await Promise.all([saving, renewing]);
  assert.equal(save.status, 200);
  assert.equal(renewal.status, 200);
  const { link } = await renewal.json();
  t.mock.timers.setTime(Date.now() + 86400000);
  for (const ref of [token, alias]) {
    assert.deepEqual((await (await readPublicShare(kv, ref, aliases)).json()).snapshot, oldDraft);
  }
  const [listed] = await list("owner", { roadbookId: "trip" });
  assert.equal(listed.expiresAt, link.expiresAt);
  assert.equal(listed.roadbookTitle, oldDraft.roadbook.title);
});

function mapFixture(title, ids = ["from", "to"]) {
  const stops = [{ id: ids[0], lng: 114, lat: 23 }, { id: ids[1], lng: 106, lat: 30 }];
  const key = stops.map((stop) => stop.lng.toFixed(6) + "," + stop.lat.toFixed(6)).join("|");
  return { ...trip("trip", title), roadbook: { id: "trip", title, days: [{ stops }] },
    legs: { [ids[0]]: { distance: 600, duration: 120, tolls: 0 } }, paths: { [key]: [[114, 23], [110, 26], [106, 30]] } };
}

test("expiry closes the page and API while the owner can renew the exact retained map for successive terms", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-02-10T08:00:00.123Z") });
  const { kv, rows, list, call, renew, aliases } = setup();
  const snapshot = mapFixture("私有保存的路线");
  const { token, alias } = await (await call("alice", "POST", "", { snapshot, alias: "saved-map" })).json();
  const publicKey = "roadbook-share:" + token;
  const contentPrefix = "roadbook-share-content:alice:" + token;
  const savedMaps = () => [...rows].filter(([key, value]) => key.startsWith(contentPrefix) && JSON.parse(value.value)?.roadbook);
  let [link] = await list("alice");
  for (const duration of ["30d", "1y"]) {
    assert.equal(savedMaps().length, 1);
    assert.equal(savedMaps()[0][1].expiration, undefined);
    assert.equal(rows.get(publicKey).expiration, Math.ceil(Date.parse(link.expiresAt) / 1000));
    t.mock.timers.setTime(Date.parse(link.expiresAt));
    for (const reference of [token, alias]) {
      assert.equal(await sharePageAvailable(reference, kv, aliases), false);
      const denied = await readPublicShare(kv, reference, aliases);
      assert.equal(denied.status, 404);
      assert.equal((await denied.json()).snapshot, undefined);
    }
    assert.deepEqual(await list("alice"), []);
    const [expired] = await list("alice", { history: "1" });
    assert.equal(expired.token, token);
    assert.equal(expired.expiresAt, link.expiresAt);
    assert.ok(!expired.permanent);
    // Allow even the extra sub-second from rounding KV expiry to elapse.
    t.mock.timers.setTime(Date.now() + 86400000);
    assert.equal(await kv.get(publicKey), null);
    assert.deepEqual(await kv.get(savedMaps()[0][0], "json"), snapshot);
    const term = { duration, prepareRoutes: true };
    const foreign = await renew("bob", token, term);
    assert.equal(foreign.status, 404);
    assert.equal((await foreign.json()).snapshot, undefined);
    const renewed = await renew("alice", token, term);
    assert.equal(renewed.status, 200);
    const result = await renewed.json();
    assert.deepEqual(result.coverage, { missingLegs: 0, missingPaths: 0, missingTolls: 0 });
    link = result.link;
    assert.equal(link.token, token);
    assert.equal(link.alias, alias);
    for (const reference of [token, alias]) {
      assert.equal(await sharePageAvailable(reference, kv, aliases), true);
      assert.deepEqual((await (await readPublicShare(kv, reference, aliases)).json()).snapshot, snapshot);
    }
  }
  assert.equal(savedMaps().length, 1);
  t.mock.timers.setTime(Date.parse(link.expiresAt) + 1000);
  assert.equal((await call("alice", "DELETE", token)).status, 200);
  assert.equal(savedMaps().length, 0);
  assert.equal((await renew("alice", token, { duration: "30d" })).status, 404);
});

test("after natural expiry a fresh browser needs to request only the missing route in the retained map", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-03-01T08:00:00Z") });
  const { kv, call, renew, aliases } = setup();
  const saved = mapFixture("两段行程");
  const stops = saved.roadbook.days[0].stops;
  stops.push({ id: "next", lng: 104, lat: 31 });
  saved.paths = { [routeCacheKey(stops)]: [[114, 23], [110, 26], [106, 30], [105, 30.2], [104, 31]] };
  const { token, alias } = await (await call("alice", "POST", "", { snapshot: saved, alias: "one-gap" })).json();
  t.mock.timers.setTime(Date.now() + 31 * 86400000);
  const term = { duration: "3m", prepareRoutes: true };
  const preflight = await renew("alice", token, term);
  assert.equal(preflight.status, 409);
  const { snapshot, coverage, error } = await preflight.json();
  assert.equal(error, "share_routes_incomplete");
  assert.deepEqual(coverage, { missingLegs: 1, missingPaths: 0, missingTolls: 1 });
  assert.deepEqual(snapshot, saved);
  const plan = planShareRoutes(snapshot.roadbook.days, snapshot, () => undefined, {});
  assert.deepEqual(plan.requests.map(({ from, to, includePath }) => [from.id, to.id, includePath]), [["to", "next", false]]);
  assert.equal(await sharePageAvailable(alias, kv, aliases), false);
  const missing = { distance: 290, duration: 80, tolls: 3 };
  const completed = { ...snapshot, legs: { ...plan.legs, to: missing }, paths: plan.paths };
  assert.equal((await renew("alice", token, { ...term, snapshot: completed })).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, alias, aliases)).json()).snapshot, completed);
});

test("account deletion erases its expired retained routes while other owners can still renew theirs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-03-01T08:00:00Z") });
  const { kv, rows, call, renew, aliases } = setup();
  const snapshot = mapFixture("私有路线");
  const publish = async (owner, alias) => (await (await call(owner, "POST", "", { alias, snapshot })).json()).token;
  const alice = await publish("alice", "alice-map"), bob = await publish("bob", "bob-map");
  t.mock.timers.setTime(Date.now() + 31 * 86400000);
  await revokeUserShares(kv, "alice", aliases);
  assert.ok([...rows].filter(([key]) => key.includes(alice)).every(([, row]) => !JSON.parse(row.value)?.roadbook));
  const term = { duration: "3m", prepareRoutes: true };
  assert.equal((await renew("alice", alice, term)).status, 404);
  assert.equal((await renew("bob", bob, term)).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, "bob-map", aliases)).json()).snapshot, snapshot);
});

test("retention upgrades an existing expiring snapshot once without modifying access or the published itinerary", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-03-01T08:00:00Z") });
  const { kv, rows, call, renew, writes, aliases } = setup();
  const saved = mapFixture("之前发布的地图");
  const { token, alias } = await (await call("alice", "POST", "", { alias: "old-storage", snapshot: saved })).json();
  const contentKey = "roadbook-share-content:alice:" + token;
  const access = structuredClone(rows.get("roadbook-share:" + token));
  const history = structuredClone(rows.get("roadbook-share-history:alice:" + token));
  rows.get(contentKey).expiration = access.expiration;
  const retain = (owner) => call(owner, "PATCH", token, undefined, { retainRoutes: "1" });
  writes.length = 0;
  assert.equal((await retain("bob")).status, 404);
  assert.deepEqual(writes, []);
  const first = await retain("alice");
  assert.equal(first.status, 200);
  assert.equal((await first.json()).changed, true);
  assert.equal(rows.get(contentKey).expiration, undefined);
  assert.deepEqual(await kv.get(contentKey, "json"), saved);
  assert.deepEqual(rows.get("roadbook-share:" + token), access);
  assert.deepEqual(rows.get("roadbook-share-history:alice:" + token), history);
  writes.length = 0;
  assert.equal((await (await retain("alice")).json()).changed, false);
  assert.deepEqual(writes, []);
  t.mock.timers.setTime(access.expiration * 1000 + 1);
  assert.equal(await sharePageAvailable(alias, kv, aliases), false);
  assert.equal((await renew("alice", token, { duration: "3m", prepareRoutes: true })).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, alias, aliases)).json()).snapshot, saved);
});

test("retention migrates an already-renewed link using its latest generation and keeps its public expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-03-01T08:00:00Z") });
  const { kv, rows, call, renew, aliases } = setup();
  const old = expiredLegacy({ ownerId: "alice" }), saved = mapFixture("已经续期的路线");
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const { link } = await (await renew("alice", old.token, { duration: "6m", snapshot: saved })).json();
  const key = "roadbook-share-content:alice:" + old.token + ":r" + link.renewal.at;
  const access = structuredClone(rows.get("roadbook-share:" + old.token));
  rows.get(key).expiration = access.expiration;
  const response = await call("alice", "PATCH", old.token, undefined, { retainRoutes: "1" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).changed, true);
  assert.equal(rows.get(key).expiration, undefined);
  assert.deepEqual(rows.get("roadbook-share:" + old.token), access);
  t.mock.timers.setTime(Date.parse(link.expiresAt) + 1000);
  assert.equal((await readPublicShare(kv, old.alias, aliases)).status, 404);
  assert.equal((await renew("alice", old.token, { duration: "1y", prepareRoutes: true })).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, old.alias, aliases)).json()).snapshot, saved);
});

test("private recovery of a missing ordinary-user archive only stores its verified map until the owner renews", async () => {
  const { kv, rows, list, writes, renew, aliases, call } = setup();
  const link = expiredLegacy({ ownerId: "alice", permanent: true });
  const snapshot = mapFixture("用户后来改名的原稿");
  const { id, title, days } = snapshot.roadbook;
  await kv.put("roadbook-shares:index", JSON.stringify([link]));
  await kv.put("roadbook-user:id:alice", JSON.stringify({ id: "alice" }));
  await kv.put("roadbooks:user:alice", JSON.stringify([{ title, days, id }]));
  const previousList = await list("alice", { history: "1" });
  const body = { edit: "restoreArchive", ownerId: "alice", token: link.token, snapshot };
  const restore = () => changeShareAccess(aliases, link.token, "PUT", body);
  const content = "roadbook-share-content:alice:" + link.token;
  writes.length = 0;
  assert.equal((await call("alice", "PUT", link.token, body)).status, 404);
  const first = await restore();
  assert.deepEqual(await first.json(), { ok: true, changed: true, coverage: { missingLegs: 0, missingTolls: 0, missingPaths: 0 } });
  assert.equal((await (await restore()).json()).changed, false);
  assert.deepEqual(writes, [content]);
  assert.equal(rows.get(content).expiration, undefined);
  const saved = await kv.get(content, "json");
  assert.deepEqual(saved.roadbook, snapshot.roadbook);
  assert.deepEqual(saved.legs, snapshot.legs);
  assert.deepEqual(saved.paths, snapshot.paths);
  assert.deepEqual(await list("alice", { history: "1" }), previousList);
  for (const reference of [link.token, link.alias]) {
    assert.equal(await sharePageAvailable(reference, kv, aliases), false);
    assert.equal((await readPublicShare(kv, reference, aliases)).status, 404);
  }
  assert.equal((await renew("alice", link.token, { duration: "1y", prepareRoutes: true })).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, link.alias, aliases)).json()).snapshot, saved);
  writes.length = 0;
  assert.equal((await restore()).status, 409);
  assert.deepEqual(writes, []);
});

test("private recovery rejects other accounts, revoked links, altered originals and incomplete routes", async () => {
  const { kv, writes, aliases, call } = setup();
  const link = expiredLegacy({ ownerId: "alice" }), snapshot = mapFixture("用户原稿");
  const archive = "roadbook-share-content:alice:" + link.token;
  const restore = (ownerId, data = snapshot) => changeShareAccess(aliases, link.token, "PUT",
    { token: link.token, ownerId, edit: "restoreArchive", snapshot: data });
  await kv.put("roadbook-shares:index", JSON.stringify([link]));
  await kv.put("roadbooks:user:bob", JSON.stringify([snapshot.roadbook]));
  await kv.put("roadbook-user:id:bob", JSON.stringify({ id: "bob" }));
  assert.equal((await restore("bob")).status, 404);
  assert.equal((await restore("u_admin")).status, 404);
  assert.equal((await restore("alice")).status, 404);
  await kv.put("roadbook-user:id:alice", JSON.stringify({ id: "alice" }));
  assert.equal((await (await restore("alice")).json()).error, "share_source_missing");
  await kv.put("roadbooks:user:alice", JSON.stringify([snapshot.roadbook]));
  writes.length = 0;
  const changed = { ...snapshot, roadbook: { ...snapshot.roadbook, title: "已过时的原稿" } };
  assert.equal((await (await restore("alice", changed)).json()).error, "share_source_changed");
  assert.equal((await (await restore("alice", { ...snapshot, paths: {} })).json()).error, "share_routes_incomplete");
  assert.deepEqual(writes, []);
  await kv.put(archive, JSON.stringify({ ...snapshot, legs: {} }));
  writes.length = 0;
  assert.equal((await (await restore("alice")).json()).error, "share_routes_incomplete");
  assert.deepEqual(writes, []);
  assert.equal((await call("alice", "DELETE", link.token)).status, 200);
  assert.equal((await restore("alice")).status, 404);
  assert.equal(await kv.get(archive), null);
});

test("retention copies legacy raw data privately while preserving the original access expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2028-03-01T08:00:00Z") });
  const { kv, rows, call, renew, aliases } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  const unavailable = expiredLegacy({ token: "legacy-already-gone", alias: "过期记录", ownerId: "alice" });
  const snapshot = mapFixture("历史原图");
  const expiry = Math.floor(Date.now() / 1000) + 86400;
  await kv.put("roadbook-shares:index", JSON.stringify([old, unavailable]));
  const access = "roadbook-share:" + old.token;
  await kv.put(access, JSON.stringify(snapshot), { expiration: expiry });
  const original = structuredClone(rows.get(access));
  const retain = (token) => call("alice", "PATCH", token, undefined, { retainRoutes: "1" });
  const result = await retain(old.token);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).changed, true);
  assert.deepEqual(rows.get(access), original);
  const missing = await retain(unavailable.token);
  assert.equal(missing.status, 409);
  assert.equal((await missing.json()).error, "share_source_missing");
  t.mock.timers.setTime(expiry * 1000);
  assert.equal(await sharePageAvailable(old.alias, kv, aliases), false);
  assert.equal((await readPublicShare(kv, old.token, aliases)).status, 404);
  assert.equal((await renew("alice", old.token, { duration: "30d", prepareRoutes: true })).status, 200);
  assert.deepEqual((await (await readPublicShare(kv, old.alias, aliases)).json()).snapshot, snapshot);
});

test("renewal preflights incomplete maps and fills the historical itinerary from the matching route only", async () => {
  const { kv, aliases, renew, writes } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  const retained = { ...mapFixture("保留原行程"), legs: { from: { distance: 330 } }, paths: {} };
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  await kv.put("roadbook-share-content:alice:" + old.token, JSON.stringify(retained));
  writes.length = 0;
  const preflight = await renew("alice", old.token, { duration: "3m", prepareRoutes: true });
  const payload = await preflight.json();
  assert.equal(preflight.status, 409);
  assert.equal(payload.error, "share_routes_incomplete");
  assert.deepEqual(payload.coverage, { missingLegs: 1, missingPaths: 1, missingTolls: 1 });
  assert.deepEqual(payload.snapshot, retained);
  assert.deepEqual(writes, []);
  assert.equal((await readPublicShare(kv, old.token, aliases)).status, 404);
  assert.equal((await renew("bob", old.token, { duration: "3m", prepareRoutes: true })).status, 404);

  const donor = mapFixture("已修改草稿", ["copied-1", "copied-2"]);
  const wrong = structuredClone(donor);
  wrong.roadbook.days[0].stops.reverse();
  assert.equal((await renew("alice", old.token, { duration: "3m", snapshot: wrong })).status, 409);
  const response = await renew("alice", old.token, { duration: "3m", snapshot: donor });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).coverage, { missingLegs: 0, missingPaths: 0, missingTolls: 0 });
  const { snapshot } = await (await readPublicShare(kv, old.alias, aliases)).json();
  assert.deepEqual(snapshot.roadbook, retained.roadbook);
  assert.equal(snapshot.createdAt, retained.createdAt);
  assert.deepEqual(snapshot.legs, { from: { distance: 330, duration: 120, tolls: 0 } });
  assert.deepEqual(snapshot.paths, donor.paths);
});

test("unknown tolls prompt one enrichment attempt and remain unknown if the provider omits them", async () => {
  const { kv, renew } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  const data = mapFixture("没有收费估算");
  delete data.legs.from.tolls;
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  await kv.put("roadbook-share-content:alice:" + old.token, JSON.stringify(data));
  assert.equal((await renew("alice", old.token, { duration: "3m", prepareRoutes: true })).status, 409);
  const response = await renew("alice", old.token, { duration: "3m", prepareRoutes: true, snapshot: data });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).coverage.missingTolls, 1);
  const { snapshot } = await (await readPublicShare(kv, old.token)).json();
  assert.equal(Object.hasOwn(snapshot.legs.from, "tolls"), false);
});

test("map-only repair is owner scoped and cannot replace the itinerary or extend access", async () => {
  const { kv, rows, call, renew, writes } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  const data = mapFixture("原有路线"), donor = mapFixture("不同标题", ["copied-1", "copied-2"]);
  const published = await renew("alice", old.token, { duration: "30d", snapshot: data });
  const { link } = await published.json();
  const contentKey = "roadbook-share-content:alice:" + old.token + ":r" + link.renewal.at;
  const originalAccess = structuredClone(rows.get("roadbook-share:" + old.token));
  // Existing shares renewed by the old build have an otherwise valid snapshot with holes.
  const prior = { ...data, legs: { from: { tolls: 40 } }, paths: {} };
  const metadata = rows.get(contentKey);
  await kv.put(contentKey, JSON.stringify(prior), { metadata: metadata.metadata, expiration: metadata.expiration });
  writes.length = 0;
  const patch = (owner, body) => call(owner, "PATCH", old.token, body, { repairRoutes: "1" });
  assert.equal((await patch("bob", donor)).status, 404);
  assert.equal((await call("alice", "PUT", old.token, donor, { repairRoutes: "1" })).status, 405);
  assert.equal((await call("alice", "PATCH", old.token, donor)).status, 405);
  assert.deepEqual(writes, []);
  assert.equal((await patch("alice", donor)).status, 200);
  const { snapshot } = await (await readPublicShare(kv, old.token)).json();
  assert.deepEqual(snapshot.roadbook, data.roadbook);
  assert.equal(snapshot.createdAt, data.createdAt);
  assert.deepEqual(snapshot.legs, { from: { distance: 600, duration: 120, tolls: 40 } });
  assert.deepEqual(snapshot.paths, data.paths);
  assert.deepEqual(rows.get("roadbook-share:" + old.token), originalAccess);
  assert.deepEqual(writes, [contentKey]);
  assert.equal((await patch("alice", donor)).status, 200);
  assert.deepEqual(writes, [contentKey]);

  // Saving elsewhere with an empty route cache preserves the recorded maps.
  const edited = { ...prior, roadbook: { ...prior.roadbook, title: "新标题" }, paths: {} };
  assert.equal((await call("alice", "PUT", old.token, edited)).status, 200);
  const updated = (await (await readPublicShare(kv, old.token)).json()).snapshot;
  assert.equal(updated.roadbook.title, "新标题");
  assert.deepEqual(updated.legs, snapshot.legs);
  assert.deepEqual(updated.paths, snapshot.paths);
});

test("a repair prepared against an old itinerary cannot undo a simultaneous roadbook save", { timeout: 5000 }, async () => {
  const { kv, renew, call } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  const data = mapFixture("before");
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  assert.equal((await renew("alice", old.token, { duration: "30d", snapshot: data })).status, 200);
  const edited = structuredClone(data);
  edited.roadbook.title = "after";
  edited.roadbook.days[0].stops[1].lng = 120;
  edited.legs = {};
  edited.paths = {};
  const put = kv.put;
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  kv.put = async (key, value, options) => {
    if (value === JSON.stringify(edited)) { started.resolve(); await resume.promise; }
    return put(key, value, options);
  };
  const save = call("alice", "PUT", old.token, edited);
  await started.promise;
  const repair = call("alice", "PATCH", old.token, data, { repairRoutes: "1" });
  await new Promise((resolve) => setImmediate(resolve));
  resume.resolve();
  assert.equal((await save).status, 200);
  const result = await repair;
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).coverage, { missingLegs: 1, missingPaths: 1, missingTolls: 1 });
  assert.deepEqual((await (await readPublicShare(kv, old.token)).json()).snapshot, edited);
});

test("a partially mapped itinerary requires explicit confirmation after the missing routes are reported", async () => {
  const { kv, renew, writes } = setup();
  const old = expiredLegacy({ ownerId: "alice" });
  const partial = { ...mapFixture("保留旧计划"), paths: {}, legs: { from: { distance: 15 } } };
  await kv.put("roadbook-shares:index", JSON.stringify([old]));
  await kv.put("roadbook-share-content:alice:" + old.token, JSON.stringify(partial));
  writes.length = 0;
  for (const body of [
    { duration: "30d", snapshot: partial },
    { duration: "30d", prepareRoutes: true, snapshot: partial },
    { duration: "30d", prepareRoutes: true, allowPartial: true },
    { duration: "30d", prepareRoutes: true, allowPartial: true, snapshot: trip("unrelated", "other") },
  ]) {
    assert.equal((await renew("alice", old.token, body)).status, 409);
  }
  assert.deepEqual(writes, []);
  const res = await renew("alice", old.token, { duration: "30d", prepareRoutes: true, allowPartial: true, snapshot: partial });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).coverage, { missingLegs: 1, missingPaths: 1, missingTolls: 1 });
  assert.deepEqual((await (await readPublicShare(kv, old.token)).json()).snapshot, partial);
});
