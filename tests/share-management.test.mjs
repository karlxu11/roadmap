import assert from "node:assert/strict";
import test from "node:test";
import { mergeShareHistory, shareManagementRows } from "../app/share-management.ts";

const now = Date.parse("2026-11-30T12:00:00Z");
const cloud = { roadbookId: "trip", storage: "cloud", expiresAt: "2026-12-01T12:00:00Z" };
const expired = { ...cloud, expiresAt: new Date(now).toISOString() };

test("expired and missing snapshots remain in history and do not make an editable roadbook need importing", () => {
  const links = [cloud, expired, { ...cloud, permanent: true, unavailable: true }];
  const rows = shareManagementRows(links, [{ id: "trip" }], now);
  assert.deepEqual(rows.map((row) => row.availability), ["available", "expired", "unavailable"]);
  assert.deepEqual(rows.map((row) => row.needsImport), [false, false, false]);
  assert.ok(rows.every((row) => row.hasSource));
});

test("only available snapshots need importing when the editable source is missing or shared", () => {
  const links = [cloud, { ...expired, permanent: true }, { ...expired, storage: "browser", roadbookId: "inline" }, expired];
  const rows = shareManagementRows(links, [{ id: "trip" }], now);
  assert.deepEqual(rows.filter((row) => row.needsImport).map((row) => row.link), links.slice(0, 3));
  assert.deepEqual(shareManagementRows([expired], [], now)[0], {
    link: expired, availability: "expired", hasSource: false, needsImport: false,
  });
});

test("a confirmed renewal survives a stale history read without bringing back deleted records", () => {
  const stale = { ...expired, token: "old-link", unavailable: true };
  const renewed = { ...cloud, token: stale.token, renewalConfirmedAt: now };
  const browser = { ...cloud, storage: "browser", url: "https://example.com/?share=embedded" };
  assert.deepEqual(mergeShareHistory([stale], [browser, renewed], now + 1), [renewed, browser]);
  assert.deepEqual(mergeShareHistory([], [browser, renewed], now + 1), [browser]);
  assert.deepEqual(mergeShareHistory([stale], [renewed], now + 60_001), [stale]);
  assert.deepEqual(mergeShareHistory([{ ...cloud, token: stale.token }], [renewed], now + 1), [{ ...cloud, token: stale.token }]);
});
