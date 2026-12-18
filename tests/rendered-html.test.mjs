import { createAliasNamespace } from "./helpers/share-aliases.mjs";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

test("the generated deployment config keeps the production share hostname enabled", async () => {
  const config = JSON.parse(await readFile(new URL("../dist/server/wrangler.json", import.meta.url), "utf8"));
  assert.equal(config.workers_dev, true);
  assert.equal(config.preview_urls, false);
});

async function render() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  return worker.fetch(
    new Request("http://localhost/", { headers: { accept: "text/html" } }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

test("server-renders the roadbook workspace", async () => {
  const response = await render();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<title>路书 · ROAM NOTE<\/title>/i);
  assert.match(html, /五一伊犁/);
  assert.doesNotMatch(html, /<button[^>]*class="swap-trigger"/, "existing roadbooks retain their original timeline");
  assert.match(html, /在行程末尾添加一天/);
  assert.match(html, /把想去的地方放进来/);
  assert.match(html, /type="time"/);
  assert.match(html, /当日日期/);
  assert.match(html, /value="2026-04-29"/);
  assert.match(html, /总时长/);
  assert.match(html, /游玩停留/);
  assert.match(html, /预计结束/);
  assert.match(html, /全程地图总览/);
  assert.doesNotMatch(html, /全程总里程/);
  assert.match(html, /截至当前累计总里程/);
  assert.match(html, /高德路线已接入|示例路线预览/);
  assert.doesNotMatch(html, /当日路段/);
  assert.match(html, /待计算/);
  assert.match(html, /我的路书/);
  assert.match(html, /<button\b(?=[^>]*class="share-manager-button")(?=[^>]*\bdisabled\b)[^>]*>[^<]*分享管理<\/button>/);
  assert.match(html, /新路书/);
  assert.match(html, /导出 PDF/);
  assert.doesNotMatch(html, /class="print-only roadbook-print"/);
  assert.match(html, /接入高德地图，查看真实路线/);
  assert.match(html, /--editor-track:67fr/);
  assert.match(html, /--map-track:33fr/);
  assert.doesNotMatch(html, /codex-preview|Your site is taking shape|react-loading-skeleton/i);
});

test("does not ship the starter preview surface", async () => {
  const entries = await readdir(new URL("../app/_sites-preview", import.meta.url)).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  assert.deepEqual(entries, []);
});

test("stores share snapshots behind a short token", async () => {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("share", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  const records = new Map();
  const kv = {
    async put(key, value, options = {}) { records.set(key, { value, metadata: options.metadata }); },
    async get(key, type) {
      const row = records.get(key);
      return row ? (type === "json" ? JSON.parse(row.value) : row.value) : null;
    },
    async list({ prefix }) {
      return { list_complete: true, keys: [...records].filter(([key]) => key.startsWith(prefix)).map(([name, row]) => ({ name, metadata: row.metadata })) };
    },
    async delete(key) { records.delete(key); },
  };
  const snapshot = { version: 1, roadbook: { days: [] }, legs: {}, createdAt: new Date().toISOString() };
  const env = { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) }, ROADBOOK_KV: kv, SHARE_ALIASES: createAliasNamespace(kv) };
  const createResponse = await worker.fetch(
    new Request("http://localhost/api/shares", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(snapshot) }),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(createResponse.status, 200);
  const { token } = await createResponse.json();
  assert.ok(token);
  assert.ok(token.length < 80);

  const updatedSnapshot = { ...snapshot, legs: { "stop-1": { distance: 1200, duration: 90 } } };
  const updateResponse = await worker.fetch(
    new Request(`http://localhost/api/shares?token=${token}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(updatedSnapshot) }),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(updateResponse.status, 200);

  const readResponse = await worker.fetch(
    new Request(`http://localhost/api/shares?token=${token}`),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(readResponse.status, 200);
  assert.deepEqual((await readResponse.json()).snapshot, updatedSnapshot);

  const listResponse = await worker.fetch(new Request("http://localhost/api/shares"), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(listResponse.status, 200);
  assert.equal((await listResponse.json()).links.length, 1);

  const revokeResponse = await worker.fetch(new Request(`http://localhost/api/shares?token=${token}`, { method: "DELETE" }), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(revokeResponse.status, 200);
  const revokedReadResponse = await worker.fetch(new Request(`http://localhost/api/shares?token=${token}`), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(revokedReadResponse.status, 404);
});

test("reuses a full route for metrics and path requests without touching map keys in KV", async (t) => {
  const { default: worker } = await import("../dist/server/index.js");
  let upstreamCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    upstreamCalls++;
    return Response.json({ status: "1", route: { paths: [{ distance: "128400", cost: { duration: "7200", tolls: "54" },
      steps: [{ polyline: "114,22;110,26;106.5,29.5" }] }] } });
  });
  const kv = {
    async get(key) { assert.ok(!key.startsWith("amap-")); return null; },
    async put() { assert.fail("cache miss must not write KV"); },
  };
  const env = { ASSETS: {}, ROADBOOK_KV: kv, AMAP_WEB_SERVICE_KEY: "test-key" };
  const request = (includePath) => worker.fetch(
    new Request(`http://localhost/api/amap/route?origin=114,22&destination=106.5,29.5&policy=0&includePath=${includePath}`),
    env, { waitUntil() {}, passThroughOnException() {} },
  );
  const response = await request(0);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-route-cache"), "MISS");
  const metric = { distance: 128400, duration: 7200, tolls: 54, path: [] };
  assert.deepEqual((await response.json()).route, metric);
  const pathResponse = await request(1);
  assert.equal(pathResponse.headers.get("x-route-cache"), "HIT");
  assert.deepEqual((await pathResponse.json()).route, { ...metric, path: [[114, 22], [110, 26], [106.5, 29.5]] });
  assert.equal(upstreamCalls, 1);
});

test("share pages bypass the editor password", async () => {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("share-auth", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  const snapshot = { version: 1, roadbook: { days: [] }, legs: {}, createdAt: new Date().toISOString() };
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  const inlineToken = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const env = { SITE_PASSWORD: "secret", ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } };
  const shareResponse = await worker.fetch(new Request(`http://localhost/?share=${inlineToken}`), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(shareResponse.status, 200);
  const invalidShareResponse = await worker.fetch(new Request("http://localhost/?share=short"), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(invalidShareResponse.status, 401);
  const mapConfigResponse = await worker.fetch(new Request("http://localhost/api/amap-config"), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(mapConfigResponse.status, 200);
  const editorResponse = await worker.fetch(new Request("http://localhost/"), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(editorResponse.status, 401);
  const renewal = await worker.fetch(new Request("http://localhost/api/shares?renew=historic-share-123456", {
    method: "POST", body: JSON.stringify({ duration: "1y", snapshot }),
  }), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(renewal.status, 401);
  const retention = await worker.fetch(new Request("http://localhost/api/shares?token=historic-share-123456&retainRoutes=1", {
    method: "PATCH",
  }), env, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(retention.status, 401);
});
