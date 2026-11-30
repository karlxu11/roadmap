import assert from "node:assert/strict";
import test from "node:test";
import { inlineShareUrl, publishShare } from "../app/share-url.ts";

test("small inline links round-trip Unicode and oversized snapshots leave no link", () => {
  const snapshot = { roadbook: { title: "小路书" }, legs: {} };
  const link = new URL(inlineShareUrl("https://example.org/?other=1#old", snapshot));
  assert.equal(link.hash, "");
  assert.deepEqual([...link.searchParams.keys()], ["share"]);
  assert.deepEqual(JSON.parse(Buffer.from(link.searchParams.get("share"), "base64url").toString()), snapshot);
  assert.equal(inlineShareUrl("https://example.org/", { note: "长".repeat(5000) }), null);
});

test("only an explicit missing binding allows an inline fallback", async (t) => {
  const response = t.mock.method(globalThis, "fetch");
  for (const [status, error, expected] of [
    [503, "storage_unconfigured", "storage_unconfigured"],
    [503, "storage_unavailable", "unavailable"],
    [429, "rate_limited", "unavailable"],
    [409, "alias_taken", "alias_taken"],
    [400, "invalid_alias", "invalid_alias"],
    [200, "unexpected", "unavailable"],
  ]) {
    response.mock.mockImplementation(async () => Response.json({ error }, { status }));
    assert.deepEqual(await publishShare({}, ""), { status: expected });
  }
  response.mock.mockImplementation(async () => { throw new Error("offline"); });
  assert.deepEqual(await publishShare({}, ""), { status: "unavailable" });
  response.mock.mockImplementation(async () => Response.json({ token: "token", alias: "周末" }));
  assert.deepEqual(await publishShare({}, "周末"), { status: "created", token: "token", alias: "周末" });
});
