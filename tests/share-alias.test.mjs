import assert from "node:assert/strict";
import test from "node:test";
import { ShareAlias, claimShareAlias, lookupShareAlias } from "../worker/share-alias.ts";

test("separate stubs preserve the first alias claim across competing requests and object restarts", async () => {
  const databases = new Map();
  let writes = 0;
  const namespace = {
    idFromName(name) { return name; },
    get(name) {
      if (!databases.has(name)) databases.set(name, new Map());
      const rows = databases.get(name);
      const object = new ShareAlias({ storage: {
        kv: {
          get: (key) => rows.get(key),
          put(key, value) { writes++; rows.set(key, value); },
        },
        transactionSync(callback) { return callback(); },
      } });
      return { fetch: (url, init) => object.fetch(new Request(url, init)) };
    },
  };
  assert.equal(await lookupShareAlias(namespace, "公路"), null);
  const candidates = ["first", "second"];
  const outcomes = await Promise.all(candidates.map((token) => claimShareAlias(namespace, "公路", token)));
  assert.deepEqual(outcomes.toSorted(), [false, true]);
  const winner = candidates[outcomes.indexOf(true)];
  assert.equal(await lookupShareAlias(namespace, "公路"), winner);
  assert.equal(await claimShareAlias(namespace, "公路", winner), true);
  assert.equal(writes, 1);
  assert.equal(await claimShareAlias(namespace, "另一条路", "third"), true);
  assert.equal(await lookupShareAlias(namespace, "另一条路"), "third");
});

test("storage or binding failures do not turn into available aliases", async () => {
  const namespace = {
    idFromName: (name) => name,
    get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
  };
  await assert.rejects(lookupShareAlias(namespace, "alias"));
  await assert.rejects(claimShareAlias(namespace, "alias", "candidate"));
});
