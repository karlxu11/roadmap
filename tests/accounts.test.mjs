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
  return {
    async put(key, value) { records.set(key, typeof value === "string" ? value : JSON.stringify(value)); },
    async get(key, type) {
      const value = records.get(key);
      if (value == null) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    async list({ prefix = "" } = {}) {
      return {
        keys: [...records.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: "",
      };
    },
    async delete(key) { records.delete(key); },
  };
}

function context() {
  return { waitUntil() {}, passThroughOnException() {} };
}

function cookieFrom(response) {
  return response.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
}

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
