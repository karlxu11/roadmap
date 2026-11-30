import assert from "node:assert/strict";
import test from "node:test";

async function loadWorker() {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("accounts", `${process.pid}-${Date.now()}-${Math.random()}`);
  const { default: worker } = await import(workerUrl.href);
  return worker;
}

function makeKv() {
  const records = new Map();
  const metadata = new Map();
  return {
    async put(key, value, options = {}) {
      records.set(key, typeof value === "string" ? value : JSON.stringify(value));
      metadata.set(key, options.metadata);
    },
    async get(key, type) {
      const value = records.get(key);
      if (value == null) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async list({ prefix = "", limit = 1000, cursor = "" } = {}) {
      const matching = [...records.keys()].filter((key) => key.startsWith(prefix)).sort();
      const offset = Number(cursor);
      const next = offset + limit;
      return {
        keys: matching.slice(offset, next).map((name) => ({ name, metadata: metadata.get(name) })),
        list_complete: next >= matching.length,
        cursor: next < matching.length ? String(next) : "",
      };
    },
    async delete(key) { records.delete(key); metadata.delete(key); },
  };
}

function context() {
  return { waitUntil() {}, passThroughOnException() {} };
}

function cookieFrom(response) {
  return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

test("only admin can browse paginated account libraries and open a selected owner's roadbook", async () => {
  const worker = await loadWorker();
  const kv = makeKv();
  const env = { ROADBOOK_KV: kv, allowregister: "1", ROADBOOK_ADMIN_PASSWORD: crypto.randomUUID() };
  const request = (path, init = {}) => worker.fetch(new Request(`http://localhost${path}`, init), env, context());
  const endpoint = "/api/admin/roadbooks";
  const legacy = { id: "overlap", title: "旧管理员路书", days: [] };
  await kv.put("roadbooks:admin-starters-v1", "1");
  await kv.put("roadbooks:default", [legacy]);
  const login = await request("/api/auth/login", {
    method: "POST", body: JSON.stringify({ username: "admin", password: env.ROADBOOK_ADMIN_PASSWORD }),
  });
  assert.equal(login.status, 200);
  const asAdmin = { headers: { cookie: cookieFrom(login) } };
  const token = "r".repeat(32);
  const asReader = { headers: { cookie: `roadbook_session=${token}` } };
  const detail = `${endpoint}?ownerId=u_reader00&roadbookId=overlap`;
  for (let index = 0; index < 14; index++) {
    const username = `reader${String(index).padStart(2, "0")}`;
    const id = `u_${username}`;
    const owner = { id, username, amap: { webKey: "private-key" }, passwordHash: "private-hash" };
    await kv.put(`roadbook-user:username:${username}`, owner);
    await kv.put(`roadbook-user:id:${id}`, owner);
    if (index === 0) await kv.put(`roadbook-session:${token}`, { userId: id, user: owner });
    if (index < 13) await kv.put(`roadbooks:user:${id}`, [{
      id: "overlap", title: username, region: "测试", startDate: "2026-11-30",
      days: [{ id: "day1", stops: [{ note: "private-itinerary" }] }],
    }]);
  }
  for (const path of [endpoint, detail]) {
    assert.equal((await request(path)).status, 401);
    assert.equal((await request(path, asReader)).status, 403);
    for (const method of ["PUT", "POST", "DELETE"]) {
      const response = await request(path, { ...asAdmin, method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "GET");
    }
  }
  const first = await request(endpoint, asAdmin);
  assert.match(first.headers.get("cache-control"), /no-store/);
  const page = await first.json();
  assert.ok(page.nextCursor);
  const last = await (await request(`${endpoint}?cursor=${encodeURIComponent(page.nextCursor)}`, asAdmin)).json();
  assert.equal(last.nextCursor, null);
  const all = [...page.roadbooks, ...last.roadbooks];
  assert.equal(all.length, 14);
  assert.equal(new Set(all.map(({ ownerId }) => ownerId)).size, 14);
  assert.deepEqual(all.find(({ username }) => username === "reader00"), {
    ownerId: "u_reader00", username: "reader00", id: "overlap", title: "reader00",
    region: "测试", startDate: "2026-11-30", dayCount: 1, stopCount: 1,
  });
  assert.doesNotMatch(JSON.stringify(all), /private-key|private-hash|private-itinerary/);
  const original = await kv.get("roadbooks:user:u_reader00", "json");
  const opened = await request(detail, asAdmin);
  assert.match(opened.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await opened.json(), { ok: true, owner: { id: "u_reader00", username: "reader00" }, roadbook: original[0], legs: {}, paths: {} });
  const adminDetail = `${endpoint}?ownerId=u_admin&roadbookId=overlap`;
  assert.deepEqual((await (await request(adminDetail, asAdmin)).json()).roadbook, legacy);
  await kv.put("roadbooks:user:u_admin", []);
  assert.equal((await request(adminDetail, asAdmin)).status, 404);
  for (const params of ["?ownerId=u_missing&roadbookId=overlap", "?ownerId=u_reader13&roadbookId=overlap", "?ownerId=u_reader00&roadbookId=missing"]) {
    assert.equal((await request(endpoint + params, asAdmin)).status, 404);
  }
  assert.equal((await request(endpoint + "?roadbookId=overlap", asAdmin)).status, 400);
  assert.deepEqual(await kv.get("roadbooks:user:u_reader00", "json"), original);
  const legacyMode = await worker.fetch(new Request(`http://localhost${endpoint}`), { ROADBOOK_KV: makeKv() }, context());
  assert.equal(legacyMode.status, 401);
});

test("admin detail reads matching routes from the selected owner's expired archive without changing access", async () => {
  const kv = makeKv(), worker = await loadWorker();
  const env = { ROADBOOK_KV: kv, allowregister: "1", ROADBOOK_ADMIN_PASSWORD: crypto.randomUUID() };
  const request = (path, init = {}) => worker.fetch(new Request(`http://localhost${path}`, init), env, context());
  const login = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "admin", password: env.ROADBOOK_ADMIN_PASSWORD }) });
  const asAdmin = { headers: { cookie: cookieFrom(login) } };
  const stops = [{ id: "a", lng: 120, lat: 30 }, { id: "b", lng: 121, lat: 30 }, { id: "c", lng: 122, lat: 30 }];
  const book = { id: "shared-book-id", title: "最新原稿", days: [{ stops }] };
  const pathKey = stops.map(s => `${s.lng.toFixed(6)},${s.lat.toFixed(6)}`).join("|");
  const path = [[120, 30], [120.5, 30], [121, 30], [122, 30]];
  const metric = distance => ({ distance, duration: 3600, tolls: 0 });
  async function archive(owner, token, date, distance, legacy = false) {
    const link = { token, ownerId: owner, roadbookId: book.id, roadbookTitle: "旧标题", createdAt: date, expiresAt: "2020-12-31" };
    const snapshot = { version: 1, roadbook: { ...book, title: "旧标题" }, legs: { a: metric(distance), b: metric(distance + 1) }, paths: { [pathKey]: path }, createdAt: date };
    if (legacy) {
      await kv.put("roadbook-shares:index", [link]);
      await kv.put("roadbook-share:" + token, snapshot);
      return;
    }
    await kv.put("roadbook-share-owner:" + owner, "1");
    await kv.put(`roadbook-share-content:${owner}:${token}`, snapshot, { metadata: link });
    await kv.put(`roadbook-share-history:${owner}:${token}`, link, { metadata: link });
  }
  for (const owner of ["alice", "bob"]) {
    const id = "u_" + owner;
    const user = { id, username: owner };
    await kv.put("roadbook-user:id:" + id, user);
    await kv.put("roadbook-user:username:" + owner, user);
    await kv.put("roadbooks:user:" + id, [book]);
  }
  const token = "a".repeat(32);
  await archive("u_alice", token, "2020-01-02", 200);
  await archive("u_alice", "z".repeat(32), "2020-01-01", 100);
  await archive("u_bob", "b".repeat(32), "2020-01-03", 900, true);
  const reads = [];
  const get = kv.get;
  kv.get = async (key, type) => { reads.push(key); return get(key, type); };
  const endpoint = "/api/admin/roadbooks";
  const open = async username => (await request(`${endpoint}?ownerId=u_${username}&roadbookId=shared-book-id`, asAdmin)).json();
  const publicLink = "/api/shares?token=" + token;
  assert.equal((await request(publicLink)).status, 404);
  reads.length = 0;
  await request(endpoint, asAdmin);
  assert.ok(reads.every(key => !key.startsWith("roadbook-share")));
  const complete = await open("alice");
  assert.deepEqual(complete.roadbook, book);
  assert.deepEqual(complete.legs, { a: metric(200), b: metric(201) });
  assert.deepEqual(complete.paths, { [pathKey]: path });
  assert.equal(reads.filter(key => key.startsWith("roadbook-share-content:")).length, 1);
  assert.deepEqual((await open("bob")).legs, { a: metric(900), b: metric(901) });
  assert.equal((await request(publicLink)).status, 404);
  const updated = { ...book, days: [{ stops: [stops[0], stops[1], { ...stops[2], lng: 123 }] }] };
  await kv.put("roadbooks:user:u_alice", [updated]);
  const partial = await open("alice");
  assert.deepEqual(partial.roadbook, updated);
  assert.deepEqual(partial.legs, { a: metric(200) });
  assert.deepEqual(partial.paths, {});
  kv.get = async (key, type) => {
    if (key.startsWith("roadbook-share-content:")) throw new Error("Archive unavailable");
    return get(key, type);
  };
  const withoutMap = await open("alice");
  assert.deepEqual(withoutMap.roadbook, updated);
  assert.deepEqual([withoutMap.legs, withoutMap.paths], [{}, {}]);
});

test("admin upgrades preserve account data and bind login sessions to the current secret", async () => {
  const worker = await loadWorker();
  const env = { ROADBOOK_KV: makeKv(), allowregister: "0" };
  const oldAdmin = {
    id: "u_admin",
    username: "admin",
    passwordHash: "legacy-admin-hash",
    amap: { jsKey: "personal-js", securityCode: "personal-security", webKey: "personal-web" },
    createdAt: "2025-01-01",
  };
  await env.ROADBOOK_KV.put("roadbook-user:id:u_admin", JSON.stringify(oldAdmin));
  await env.ROADBOOK_KV.put("roadbook-user:username:admin", JSON.stringify(oldAdmin));
  const oldBook = [{ id: "my-existing-book", title: "旧路书", days: [] }];
  await env.ROADBOOK_KV.put("roadbooks:user:u_admin", JSON.stringify(oldBook));
  await env.ROADBOOK_KV.put("roadbooks:admin-starters-v1", "1");
  const oldToken = "a".repeat(32);
  const oldCookie = `roadbook_session=${oldToken}`;
  await env.ROADBOOK_KV.put(`roadbook-session:${oldToken}`, JSON.stringify({ userId: "u_admin", user: oldAdmin }));
  const oldMinimalToken = "b".repeat(32);
  await env.ROADBOOK_KV.put(`roadbook-session:${oldMinimalToken}`, JSON.stringify({ userId: "u_admin" }));
  const regularToken = "c".repeat(32);
  await env.ROADBOOK_KV.put(`roadbook-session:${regularToken}`, JSON.stringify({
    userId: "u_regular", user: { id: "u_regular", username: "regular", amap: {}, createdAt: "2025-01-01" },
  }));
  const request = (path, init = {}) => worker.fetch(new Request(`http://localhost${path}`, init), env, context());
  const login = (password) => request("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "admin", password }) });
  const me = (cookie) => request("/api/auth/me", { headers: { cookie } });
  assert.equal((await login("legacy-password")).status, 401);
  assert.equal((await me(oldCookie)).status, 401);
  assert.equal((await me(`roadbook_session=${regularToken}`)).status, 200);
  env.ROADBOOK_ADMIN_PASSWORD = crypto.randomUUID();
  assert.equal((await me(oldCookie)).status, 401);
  assert.equal((await me(`roadbook_session=${oldMinimalToken}`)).status, 401);
  const previousPassword = env.ROADBOOK_ADMIN_PASSWORD;
  const newLogin = await login(previousPassword);
  assert.equal(newLogin.status, 200);
  const cookie = cookieFrom(newLogin);
  assert.equal((await me(cookie)).status, 200);
  assert.deepEqual(await (await request("/api/amap-config", { headers: { cookie } })).json(), oldAdmin.amap);
  assert.deepEqual((await (await request("/api/roadbooks", { headers: { cookie } })).json()).roadbooks, oldBook);
  env.ROADBOOK_ADMIN_PASSWORD = crypto.randomUUID();
  assert.equal((await me(cookie)).status, 401);
  assert.equal((await login(previousPassword)).status, 401);
  assert.equal((await login(env.ROADBOOK_ADMIN_PASSWORD)).status, 200);
  delete env.ROADBOOK_ADMIN_PASSWORD;
  assert.equal((await login(previousPassword)).status, 401);
  assert.equal((await me(`roadbook_session=${regularToken}`)).status, 200);
});

test("registered users receive isolated roadbooks and AMap settings", async () => {
  const worker = await loadWorker();
  const env = {
    allowregister: "1",
    ROADBOOK_ADMIN_PASSWORD: crypto.randomUUID(),
    ROADBOOK_KV: makeKv(),
    AMAP_JS_KEY: "admin-js",
    AMAP_SECURITY_CODE: "admin-security",
    AMAP_WEB_SERVICE_KEY: "admin-web",
    ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
  };
  const request = (path, init = {}) => worker.fetch(new Request(`http://localhost${path}`, init), env, context());

  const registerAlice = await request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "alice-pass-123", passwordConfirm: "alice-pass-123", jsKey: "alice-js", securityCode: "alice-security", webKey: "alice-web" }),
  });
  assert.equal(registerAlice.status, 201);
  const aliceId = (await registerAlice.json()).user.id;
  const aliceCookie = cookieFrom(registerAlice);
  assert.ok(aliceCookie);
  assert.equal(await env.ROADBOOK_KV.get(`roadbooks:user:${aliceId}`), null);
  const newLibrary = await request("/api/roadbooks", { headers: { cookie: aliceCookie } });
  assert.deepEqual((await newLibrary.json()).roadbooks, []);
  assert.equal(await env.ROADBOOK_KV.get(`roadbooks:user:${aliceId}`), null);

  const aliceConfig = await request("/api/amap-config", { headers: { cookie: aliceCookie } });
  assert.deepEqual(await aliceConfig.json(), { jsKey: "alice-js", securityCode: "alice-security", webKey: "alice-web" });
  const configEdit = await request("/api/amap-config", {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: aliceCookie },
    body: JSON.stringify({ jsKey: "alice-js-updated", securityCode: "alice-security" }),
  });
  assert.equal(configEdit.status, 200);
  const updatedConfig = { jsKey: "alice-js-updated", securityCode: "alice-security", webKey: "alice-web" };
  const aliceLogin = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "alice-pass-123" }),
  });
  assert.equal(aliceLogin.status, 200);
  assert.deepEqual(await (await request("/api/amap-config", { headers: { cookie: cookieFrom(aliceLogin) } })).json(), updatedConfig);
  const aliceSave = await request("/api/roadbooks", {
    method: "PUT",
    headers: { "content-type": "application/json", cookie: aliceCookie },
    body: JSON.stringify([{ id: "alice-roadbook" }]),
  });
  assert.equal(aliceSave.status, 200);

  const registerBob = await request("/api/auth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "bob", password: "bob-pass-123", passwordConfirm: "bob-pass-123", jsKey: "bob-js", securityCode: "bob-security", webKey: "bob-web" }),
  });
  assert.equal(registerBob.status, 201);
  const bobPayload = await registerBob.json();
  const bobCookie = cookieFrom(registerBob);
  const editedStarters = [
    { id: "roadbook-69defbdbf04061086bd0cf71", title: "我的行程", days: [{ stops: [{ note: "新地点" }] }] },
    { id: "roadbook-amap-686f74ae52f2600e6d48cbdd" },
    { id: "roadbook-amap-6a6ac8888244b107b7cfb234" },
  ];
  await env.ROADBOOK_KV.put(`roadbooks:user:${bobPayload.user.id}`, JSON.stringify(editedStarters));
  const bobBooks = await request("/api/roadbooks", { headers: { cookie: bobCookie } });
  assert.deepEqual((await bobBooks.json()).roadbooks, editedStarters);
  assert.deepEqual(await env.ROADBOOK_KV.get(`roadbooks:user:${bobPayload.user.id}`, "json"), editedStarters);
  const bobConfig = await request("/api/amap-config", { headers: { cookie: bobCookie } });
  assert.deepEqual(await bobConfig.json(), { jsKey: "bob-js", securityCode: "bob-security", webKey: "bob-web" });

  const adminLogin = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: env.ROADBOOK_ADMIN_PASSWORD }),
  });
  assert.equal(adminLogin.status, 200);
  const regularAdminUsers = await request("/api/admin/users", { headers: { cookie: aliceCookie } });
  assert.equal(regularAdminUsers.status, 403);
  const adminUsersResponse = await request("/api/admin/users", { headers: { cookie: cookieFrom(adminLogin) } });
  const adminUsersPayload = await adminUsersResponse.json();
  assert.deepEqual(adminUsersPayload.users.map(({ username }) => username), ["admin", "alice", "bob"]);
  const aliceAdminUser = adminUsersPayload.users.find(({ username }) => username === "alice");
  const adminUser = adminUsersPayload.users.find(({ username }) => username === "admin");
  assert.deepEqual(aliceAdminUser.amap, updatedConfig);
  assert.ok(adminUsersPayload.users.every((user) => !("passwordHash" in user)));
  const regularDelete = await request(`/api/admin/users?userId=${encodeURIComponent(aliceAdminUser.id)}`, { method: "DELETE", headers: { cookie: bobCookie } });
  assert.equal(regularDelete.status, 403);
  const adminDelete = await request(`/api/admin/users?userId=${encodeURIComponent(adminUser.id)}`, { method: "DELETE", headers: { cookie: cookieFrom(adminLogin) } });
  assert.equal(adminDelete.status, 400);
  const deleteAlice = await request(`/api/admin/users?userId=${encodeURIComponent(aliceAdminUser.id)}`, { method: "DELETE", headers: { cookie: cookieFrom(adminLogin) } });
  assert.equal(deleteAlice.status, 200);
  const usersAfterDelete = await request("/api/admin/users", { headers: { cookie: cookieFrom(adminLogin) } });
  assert.deepEqual((await usersAfterDelete.json()).users.map(({ username }) => username), ["admin", "bob"]);
  const aliceLoginAfterDelete = await request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "alice", password: "alice-pass-123" }),
  });
  assert.equal(aliceLoginAfterDelete.status, 401);
  const adminBooks = await request("/api/roadbooks", { headers: { cookie: cookieFrom(adminLogin) } });
  const adminRoadbooks = (await adminBooks.json()).roadbooks;
  assert.deepEqual(adminRoadbooks.map(({ id }) => id).sort(), [
    "roadbook-69defbdbf04061086bd0cf71",
    "roadbook-amap-686f74ae52f2600e6d48cbdd",
    "roadbook-amap-6a6ac8888244b107b7cfb234",
  ].sort());
  const adminConfig = await request("/api/amap-config", { headers: { cookie: cookieFrom(adminLogin) } });
  assert.deepEqual(await adminConfig.json(), { jsKey: "admin-js", securityCode: "admin-security", webKey: "admin-web" });

  env.allowregister = "0";
  const protectedHome = await request("/");
  assert.equal(protectedHome.status, 401);
  assert.doesNotMatch(await protectedHome.text(), /立即注册/);
  const closedRegistration = await request("/api/auth/register", { method: "POST" });
  assert.equal(closedRegistration.status, 403);
});
