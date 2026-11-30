import assert from "node:assert/strict";
import test from "node:test";
import { manageShares, readPublicShare, revokeUserShares } from "../worker/shares.ts";

import { createAliasNamespace } from "./helpers/share-aliases.mjs";

function setup() {
  const aliases = createAliasNamespace();
  const rows = new Map();
  const writes = [];
  const reads = [];
  const lists = [];
  const kv = {
    async get(key, type) {
      reads.push(key);
      const row = rows.get(key);
      return row ? (type === "json" ? JSON.parse(row.value) : row.value) : null;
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
      const keys = [...rows].filter(([name]) => name.startsWith(prefix)).map(([name, row]) => ({ name, metadata: row.metadata, expiration: row.expiration }));
      keys.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      const offset = Number(cursor ?? 0);
      const next = offset + limit;
      return { keys: keys.slice(offset, next), list_complete: next >= keys.length, cursor: String(next) };
    },
    async delete(key) { rows.delete(key); },
  };
  const call = (ownerId, method, token, body, params = {}) => manageShares(new Request("https://example.com/api/shares?" + new URLSearchParams({ token: token ?? "", ...params }), {
    method, body: body === undefined ? undefined : JSON.stringify(body),
  }), kv, ownerId, aliases);
  const list = async (ownerId, params) => (await (await call(ownerId, "GET", "", undefined, params)).json()).links;
  return { kv, call, list, writes, reads, lists, rows, aliases };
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
  await revokeUserShares(kv, "bob");
  assert.equal((await readPublicShare(kv, other.token)).status, 404);
  assert.equal((await readPublicShare(kv, left.token)).status, 200);
});

test("a late save after revocation cannot reopen either URL, and alias remains reserved", async () => {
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
  await call("owner", "DELETE", token);
  release();
  await oldSave;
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
  const { kv, call } = setup();
  const token = "legacy-token-still-valid";
  const snapshot = trip("trip", "renewed");
  await kv.put("roadbook-shares:index", JSON.stringify([{ token, alias: "renewed", ownerId: "alice", createdAt: snapshot.createdAt,
    expiresAt: "2020-01-01T00:00:00Z", roadbookId: "trip", roadbookTitle: "renewed" }]));
  await kv.put("roadbook-share:" + token, JSON.stringify(snapshot));
  assert.equal((await readPublicShare(kv, "renewed")).status, 200);
  assert.equal((await call("alice", "PUT", token, snapshot)).status, 200);
  await revokeUserShares(kv, "alice");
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
  assert.equal(rows.get("roadbook-share-content:u_admin:" + renewed.token).expiration, renewedUntil);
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

test("expired new publications retain only their last explicit binding and can be removed by their owner", async () => {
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
  const { kv, call, list, rows } = setup();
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
  await revokeUserShares(kv, "owner");
  assert.equal(rows.has(receiptKey), false);
  rows.set(receiptKey, receipt); // Simulate a stale in-flight rebind after deletion.
  assert.deepEqual(await list("owner", { history: "1" }), []);
  await revokeUserShares(kv, "owner");
  assert.equal(rows.has(receiptKey), false);
});
