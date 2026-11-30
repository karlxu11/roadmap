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

test("admin copies an editable itinerary and its saved routes without overwriting either library", async t => {
  const upstream = t.mock.method(globalThis, "fetch", async () => { throw new Error("copy must not calculate directions"); });
  const worker = await loadWorker(), kv = makeKv();
  const env = { ROADBOOK_KV: kv, allowregister: "1", ROADBOOK_ADMIN_PASSWORD: crypto.randomUUID() };
  const request = (path, init = {}) => worker.fetch(new Request("http://localhost" + path, init), env, context());
  const originalAdminBook = { id: "overlap", title: "管理员自己的原稿", days: [] };
  await kv.put("roadbooks:admin-starters-v1", "1");
  await kv.put("roadbooks:user:u_admin", [originalAdminBook]);
  const login = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "admin", password: env.ROADBOOK_ADMIN_PASSWORD }) });
  const admin = { cookie: cookieFrom(login) };
  const owner = { id: "u_reader", username: "reader", amap: {} };
  const token = "z".repeat(32);
  await kv.put("roadbook-user:id:" + owner.id, owner);
  await kv.put("roadbook-session:" + token, { userId: owner.id, user: owner });
  const reader = { cookie: "roadbook_session=" + token };
  const stops = [{ id: "one", name: "起点", lng: 121, lat: 30, note: "带水" }, { id: "two", name: "终点", lng: 121.1, lat: 30.1 }];
  const original = { id: "overlap", title: "北京路书", description: "保留原始说明", startDate: "2026-11-30", days: [{ id: "day", stops }] };
  const paths = { "121.000000,30.000000|121.100000,30.100000": [[121, 30], [121.04, 30.05], [121.1, 30.1]] };
  const metric = { distance: 12345, duration: 1250, tolls: 0 };
  const save = (books, headers, query = "") => request("/api/roadbooks" + query, { method: "PUT", headers, body: JSON.stringify(books) });
  assert.equal((await save({ roadbooks: [original], map: { roadbookId: original.id, legs: { one: metric }, paths } }, reader)).status, 200);
  const copy = (id, headers = admin) => request("/api/admin/roadbooks/copy?ownerId=u_reader&roadbookId=overlap", { method: "POST", headers, body: JSON.stringify({ requestId: id }) });
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  assert.equal((await copy(ids[0], {})).status, 401);
  assert.equal((await copy(ids[0], reader)).status, 403);
  assert.equal((await copy("bad-id")).status, 400);

  const put = kv.put;
  let failInsertion = true;
  kv.put = async (key, ...args) => {
    if (key.startsWith("roadbook-library-copy:") && failInsertion) {
      failInsertion = false;
      throw new Error("simulated interrupted insertion");
    }
    return put(key, ...args);
  };
  const adminBooks = async () => (await (await request("/api/roadbooks", { headers: admin })).json()).roadbooks;
  assert.equal((await copy(ids[0])).status, 503);
  assert.deepEqual(await adminBooks(), [originalAdminBook]);
  const created = await Promise.all(ids.map(id => copy(id)));
  assert.deepEqual(created.map(r => r.status), [201, 201]);
  const [first, second] = await Promise.all(created.map(r => r.json()));
  const body = first.roadbook;
  assert.equal(body.title, original.title + " 副本");
  assert.equal(body.description, original.description);
  assert.equal(body.startDate, original.startDate);
  assert.notEqual(body.id, original.id);
  assert.notEqual(body.id, second.roadbook.id);
  assert.notEqual(body.days[0].id, original.days[0].id);
  assert.notEqual(body.days[0].stops[0].id, stops[0].id);
  assert.equal(body.days[0].stops[0].note, "带水");
  assert.deepEqual(first.legs, { [body.days[0].stops[0].id]: metric });
  assert.deepEqual(first.paths, paths);
  const savedCopy = async () => (await (await request("/api/roadbooks/map?roadbookId=" + body.id, { headers: admin })).json());
  assert.deepEqual((await savedCopy()).paths, paths);
  assert.deepEqual((await savedCopy()).legs, first.legs);
  assert.equal((await copy(ids[0])).status, 200);
  assert.equal((await adminBooks()).length, 3);
  // A stale tab saves just the library it knew before either copy completed.
  assert.equal((await save([originalAdminBook], admin)).status, 200);
  assert.equal((await adminBooks()).length, 3);
  const edited = { ...body, title: "独立编辑" };
  assert.equal((await save([edited, originalAdminBook], admin)).status, 200);
  assert.equal((await adminBooks()).find(book => book.id === body.id).title, "独立编辑");
  assert.equal((await adminBooks()).length, 3);
  // A yet older device also cannot delete a copy another device has edited.
  assert.equal((await save([originalAdminBook], admin)).status, 200);
  assert.equal((await adminBooks()).find(book => book.id === body.id).title, "独立编辑");
  assert.deepEqual((await savedCopy()).paths, paths);
  assert.deepEqual((await savedCopy()).legs, first.legs);
  // Simulate a region that still only sees the old whole-library value.
  await kv.put("roadbooks:user:u_admin", [originalAdminBook]);
  assert.equal((await adminBooks()).find(book => book.id === body.id).title, "独立编辑");
  assert.deepEqual((await savedCopy()).paths, paths);
  assert.equal((await save([edited, originalAdminBook], admin, "?deletedCopy=" + second.roadbook.id)).status, 200);
  assert.deepEqual(await adminBooks(), [edited, originalAdminBook]);
  assert.equal((await save([originalAdminBook], admin, "?deletedCopy=" + edited.id)).status, 200);
  assert.deepEqual(await adminBooks(), [originalAdminBook]);
  assert.equal((await request("/api/roadbooks/map?roadbookId=" + edited.id, { headers: admin })).status, 404);
  assert.equal((await kv.list({ prefix: "roadbook-private-map:u_admin:" })).keys.length, 0);
  assert.equal((await kv.list({ prefix: "roadbook-library-copy:u_admin:" })).keys.length, 0);
  assert.deepEqual((await (await request("/api/roadbooks", { headers: reader })).json()).roadbooks, [original]);
  assert.deepEqual((await (await request("/api/roadbooks/map?roadbookId=overlap", { headers: reader })).json()).legs, { one: metric });
  assert.equal((await request("/api/roadbooks/map?roadbookId=" + body.id, { headers: reader })).status, 404);
  assert.equal(upstream.mock.callCount(), 0);
});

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
  const readerToken = "x".repeat(32);
  await kv.put("roadbook-session:" + readerToken, { userId: "u_alice" });
  const openOwn = () => request("/api/roadbooks/map?roadbookId=shared-book-id", { headers: { cookie: "roadbook_session=" + readerToken } });
  const own = await openOwn();
  assert.equal(own.status, 200);
  assert.deepEqual(await own.json(), { ok: true, roadbook: book, legs: complete.legs, paths: complete.paths });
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
  assert.equal((await openOwn()).status, 503);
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

test("saves private maps without shares and preserves route contributions across devices", async t => {
  const external = t.mock.method(globalThis, "fetch", async () => { throw new Error("private map storage should not request directions"); });
  const worker = await loadWorker();
  const kv = makeKv();
  const env = { ROADBOOK_KV: kv, allowregister: "1", ROADBOOK_ADMIN_PASSWORD: crypto.randomUUID() };
  const request = (url, init = {}) => worker.fetch(new Request("http://localhost" + url, init), env, context());
  const login = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "admin", password: env.ROADBOOK_ADMIN_PASSWORD }) });
  const admin = { headers: { cookie: cookieFrom(login) } };
  const users = new Map();
  for (const name of ["alice", "bob"]) {
    const created = await request("/api/auth/register", { method: "POST", body: JSON.stringify({
      username: name, password: "test-pass-123", passwordConfirm: "test-pass-123", jsKey: "test-js", webKey: "test-web", securityCode: "test-code",
    }) });
    assert.equal(created.status, 201);
    users.set(name, { id: (await created.json()).user.id, cookie: cookieFrom(created) });
  }
  const stops = [{ id: "a", lng: 120, lat: 30 }, { id: "b", lng: 121, lat: 31 }, { id: "c", lng: 122, lat: 32 }];
  const book = { id: "book", title: "私有路书", days: [{ stops }] };
  const save = (name, body) => request("/api/roadbooks", { method: "PUT", headers: { cookie: users.get(name).cookie }, body: JSON.stringify(body) });
  const detail = async name => (await request("/api/admin/roadbooks?" + new URLSearchParams({ ownerId: users.get(name).id, roadbookId: book.id }), admin)).json();
  const prefix = name => "roadbook-private-map:" + users.get(name).id + ":";
  const map = (legs, paths = {}) => ({ roadbooks: [book], map: { roadbookId: book.id, legs, paths } });
  const metric = n => ({ distance: n, duration: n + 10, tolls: 0 });
  const dayKey = stops.map(s => s.lng.toFixed(6) + "," + s.lat.toFixed(6)).join("|");
  const line = [[120, 30], [120.4, 30.5], [121, 31], [122, 32]];
  const originalList = kv.list;
  let blankReads = 0;
  kv.list = async options => {
    if (options.prefix.startsWith(prefix("alice")) && blankReads++ < 2) {
      return { keys: [], list_complete: true, cursor: "" };
    }
    return originalList(options);
  };
  const responses = await Promise.all([
    save("alice", map({ a: metric(1) })), save("alice", map({ b: metric(2) }, { [dayKey]: line })),
  ]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  kv.list = originalList;
  assert.deepEqual((await detail("alice")).legs, { a: metric(1), b: metric(2) });
  assert.deepEqual((await detail("alice")).paths, { [dayKey]: line });
  assert.equal((await save("bob", [book])).status, 200);
  assert.deepEqual((await detail("bob")).legs, {});
  const ownerEndpoint = "/api/roadbooks/map?roadbookId=book";
  const ownerMap = (name, init = {}, path = ownerEndpoint) => request(path, { ...init, headers: { cookie: users.get(name).cookie } });
  const putMap = (name, draft) => ownerMap(name, { method: "PUT", body: JSON.stringify(draft) });
  assert.equal((await request(ownerEndpoint)).status, 401);
  const unbound = await worker.fetch(new Request("http://localhost" + ownerEndpoint), {}, context());
  assert.equal(unbound.status, 503);
  assert.equal((await unbound.json()).error, "storage_unconfigured");
  assert.equal((await ownerMap("alice", {}, "/api/roadbooks/map")).status, 400);
  assert.equal((await ownerMap("alice", {}, "/api/roadbooks/map?roadbookId=unknown")).status, 404);
  assert.equal((await ownerMap("alice", {}, ownerEndpoint + "&ownerId=" + users.get("bob").id)).status, 400);
  assert.equal((await ownerMap("alice", { method: "POST" })).status, 405);
  const own = await ownerMap("alice");
  assert.match(own.headers.get("cache-control"), /private, no-store/);
  assert.deepEqual(await own.json(), { ok: true, roadbook: book, legs: { a: metric(1), b: metric(2) }, paths: { [dayKey]: line } });
  assert.deepEqual((await (await ownerMap("bob")).json()).legs, {});
  const contribution = { roadbook: book, legs: { b: metric(6) } };
  assert.equal((await putMap("bob", { ...contribution, roadbook: { ...book, days: [{ stops: stops.slice().reverse() }] } })).status, 409);
  assert.equal((await putMap("bob", { ...contribution, legs: { unrelated: metric(9) } })).status, 400);
  assert.deepEqual((await (await putMap("bob", contribution)).json()).legs, contribution.legs);
  const trackPut = t.mock.method(kv, "put");
  assert.equal((await putMap("bob", contribution)).status, 200);
  assert.equal(trackPut.mock.callCount(), 0);
  trackPut.mock.restore();
  assert.deepEqual((await (await ownerMap("alice")).json()).legs, { a: metric(1), b: metric(2) });
  const repair = "/api/admin/roadbooks/map?" + new URLSearchParams({ ownerId: users.get("bob").id, roadbookId: book.id });
  const post = (headers, routebook, legs, paths = {}) => request(repair, {
    headers, method: "POST", body: JSON.stringify({ roadbook: routebook, legs, paths }),
  });
  assert.equal((await request(repair, admin)).status, 405);
  assert.equal((await post({}, book, {})).status, 401);
  assert.equal((await post({ cookie: users.get("alice").cookie }, book, {})).status, 403);
  assert.equal((await post(admin.headers, { ...book, id: "wrong" }, {})).status, 409);
  assert.equal((await post(admin.headers, { ...book, days: [{ stops: stops.slice().reverse() }] }, {})).status, 409);
  assert.equal((await post(admin.headers, book, { other: metric(99) })).status, 400);
  const repaired = await post(admin.headers, book, { a: metric(5) }, { [dayKey]: line });
  assert.equal(repaired.status, 200);
  assert.deepEqual((await repaired.json()).legs, { a: metric(5), b: metric(6) });
  assert.deepEqual((await detail("bob")).legs, { a: metric(5), b: metric(6) });
  assert.deepEqual((await (await ownerMap("bob")).json()).legs, { a: metric(5), b: metric(6) });
  assert.deepEqual((await detail("alice")).legs, { a: metric(1), b: metric(2) });
  assert.equal((await save("alice", { roadbooks: [book], map: { roadbookId: "wrong", legs: {} } })).status, 400);
  assert.equal((await save("alice", [book])).status, 200);
  assert.deepEqual((await detail("alice")).paths, { [dayKey]: line });
  const count = (await kv.list({ prefix: prefix("alice") })).keys.length;
  assert.equal((await save("alice", map({ a: metric(1) }))).status, 200);
  assert.equal((await kv.list({ prefix: prefix("alice") })).keys.length, count);
  const changed = { ...book, days: [{ stops: [stops[0], stops[1], { ...stops[2], lat: 33 }] }] };
  assert.equal((await save("alice", [changed])).status, 200);
  assert.deepEqual((await detail("alice")).legs, { a: metric(1) });
  assert.deepEqual((await detail("alice")).paths, {});
  assert.deepEqual((await kv.list({ prefix: "roadbook-share:" })).keys, []);
  assert.deepEqual(await kv.get("roadbooks:user:" + users.get("alice").id, "json"), [changed]);
  assert.equal((await save("alice", [{ ...book, id: "new" }])).status, 200);
  assert.deepEqual((await kv.list({ prefix: prefix("alice") })).keys, []);
  assert.equal((await save("bob", map({ a: metric(3) }))).status, 200);
  assert.equal((await request("/api/admin/users?userId=" + users.get("bob").id, { ...admin, method: "DELETE" })).status, 200);
  assert.deepEqual((await kv.list({ prefix: prefix("bob") })).keys, []);
  assert.equal(external.mock.callCount(), 0);
});

test("a confirmed private map repair routes only adjacent stops with the selected owner's key", async t => {
  const kv = makeKv();
  const env = { ROADBOOK_KV: kv, allowregister: "1", ROADBOOK_ADMIN_PASSWORD: crypto.randomUUID(), AMAP_WEB_SERVICE_KEY: "deployment-key" };
  const worker = await loadWorker();
  const request = (path, init = {}) => worker.fetch(new Request("http://localhost" + path, init), env, context());
  const login = await request("/api/auth/login", { method: "POST", body: JSON.stringify({ username: "admin", password: env.ROADBOOK_ADMIN_PASSWORD }) });
  assert.equal(login.status, 200);
  const admin = cookieFrom(login);
  const stops = [{ id: "a", lng: 110, lat: 30 }, { id: "b", lng: 111, lat: 31 }];
  for (const [username, webKey] of [["one", "first-user-key"], ["two", "second-user-key"], ["empty", ""]]) {
    const id = "u_" + username;
    await kv.put("roadbook-user:id:" + id, { id, username, amap: { webKey } });
    await kv.put("roadbooks:user:" + id, [{ id: "trip", days: [{ stops }] }]);
  }
  const seen = [];
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input);
    assert.equal(url.origin, "https://restapi.amap.com");
    seen.push(url.searchParams.get("key"));
    return Response.json({ status: "1", route: { paths: [{ distance: "42", cost: { duration: "15", tolls: "0" }, steps: [] }] } });
  });
  const route = (owner, origin = "110,30", destination = "111,31", cookie = admin) =>
    request("/api/admin/roadbooks/route?roadbookId=trip&ownerId=u_" + owner, {
      method: "POST", headers: { cookie }, body: JSON.stringify({ origin, destination, includePath: true }),
    });
  assert.equal((await route("one", "110,30", "111,31", "")).status, 401);
  const reader = { id: "u_one", username: "one", amap: {} };
  const readerToken = "x".repeat(32);
  await kv.put("roadbook-session:" + readerToken, { userId: reader.id, user: reader });
  assert.equal((await route("two", "110,30", "111,31", "roadbook_session=" + readerToken)).status, 403);
  assert.equal((await route("one", "111,31", "110,30")).status, 409);
  assert.equal((await route("two", "110,30", "112,31")).status, 409);
  const missing = await route("empty");
  assert.equal(missing.status, 422);
  assert.equal((await missing.json()).error, "owner_key_missing");
  assert.deepEqual(seen, []);
  for (const owner of ["one", "two", "one"]) {
    const result = await route(owner);
    assert.equal(result.status, 200);
    assert.match(result.headers.get("cache-control"), /no-store/);
    assert.deepEqual((await result.json()).route, { distance: 42, duration: 15, tolls: 0, path: [] });
  }
  assert.deepEqual(seen, ["first-user-key", "second-user-key"]);
});

test("ordinary editor directions only use the logged-in account's credentials", async t => {
  const worker = await loadWorker();
  const kv = makeKv();
  const env = { ROADBOOK_KV: kv, allowregister: "1", AMAP_WEB_SERVICE_KEY: "deployment-key", AMAP_JS_KEY: "deployment-js" };
  const seen = [];
  t.mock.method(globalThis, "fetch", async input => {
    seen.push(new URL(input).searchParams.get("key"));
    return Response.json({ status: "1", route: { paths: [{ distance: "42", cost: { duration: "15", tolls: "0" }, steps: [] }] } });
  });
  for (const [username, amap] of [["first", { webKey: "first-key" }], ["second", { webKey: "second-key" }], ["legacy", undefined]]) {
    const user = { id: "u_" + username, username, amap };
    const token = username[0].repeat(32);
    await kv.put("roadbook-user:id:" + user.id, user);
    await kv.put("roadbook-session:" + token, { userId: user.id, user });
    const request = path => worker.fetch(new Request("http://localhost" + path, { headers: { cookie: "roadbook_session=" + token } }), env, context());
    const route = await request("/api/amap/route?origin=110,30&destination=111,31");
    if (amap) {
      assert.equal(route.status, 200);
    } else {
      assert.equal(route.status, 422);
      assert.equal((await route.json()).error, "owner_key_missing");
      assert.deepEqual(await (await request("/api/amap-config")).json(), { jsKey: "", securityCode: "", webKey: "" });
    }
  }
  assert.deepEqual(seen, ["first-key", "second-key"]);
});
