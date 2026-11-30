import { isDeepStrictEqual } from "node:util";
import { readPrivateRoadbookMap } from "./private-roadbook-map.ts";
import { changeShareAccess, claimShareAlias, lookupShareAlias } from "./share-registry.ts";
import { fillMissingShareRoutes, hasCompletePrivateRoadbookMap, shareRouteCoverage } from "../app/share-routes.ts";

// Only publication and explicit renewal create public access. A normal save
// writes content for the lifetime it observed; it cannot restore a revoked URL.
const ACCESS = "roadbook-share:";
const CONTENT = "roadbook-share-content:";
const HISTORY = "roadbook-share-history:";
const OWNER = "roadbook-share-owner:";
const LEGACY_INDEX = "roadbook-shares:index";
const TTL = 30 * 24 * 60 * 60;
const ADMIN = "u_admin";

type Snapshot = {
  version: 1;
  roadbook: { id?: string; title?: string; days: unknown[] };
  legs: object;
  paths?: object;
  createdAt: string;
};
type Duration = "30d" | "3m" | "6m" | "1y";
type Renewal = { at: number; duration: Duration };
type Link = {
  renewal?: Renewal;
  token: string; alias?: string; revoked?: boolean; ownerId?: string;
  roadbookId: string; roadbookTitle: string; createdAt: string; expiresAt: string; permanent?: boolean;
};
type ListedLink = Link & { unavailable?: true };
type Access = { format: 2; link: Link };
type Located = { link: Link; original?: Snapshot; indexed?: boolean };
type Summary = Link & { needsSummary?: boolean };
type Revocation = { token: string; revoked: true };
type SummaryReference = { token: string; needsAccess: true };
type DirectoryEntry = Summary | Revocation | SummaryReference;
type Lifetime = Pick<Link, "token" | "ownerId" | "expiresAt" | "permanent" | "renewal">;
type ContentRef = Pick<Lifetime, "token" | "ownerId" | "renewal">;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const missing = () => json({ ok: false, error: "share_not_found" }, 404);
const isToken = (value: string) => /^[A-Za-z0-9_-]{16,64}$/.test(value);
const scope = (link: Pick<Link, "ownerId">) => link.ownerId || ADMIN;
const historyKey = (link: Pick<Link, "ownerId" | "token">) => HISTORY + scope(link) + ":" + link.token;
const contentPrefix = (link: Pick<Link, "ownerId" | "token">) => CONTENT + scope(link) + ":" + link.token;
const keyFor = (link: ContentRef) => contentPrefix(link) + (link.renewal ? ":r" + link.renewal.at : "");

function isSnapshot(value: unknown): value is Snapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<Snapshot>;
  return snapshot.version === 1 && typeof snapshot.createdAt === "string"
    && Array.isArray(snapshot.roadbook?.days) && !!snapshot.legs && typeof snapshot.legs === "object";
}

function isLink(value: unknown): value is Link {
  if (!value || typeof value !== "object") return false;
  const link = value as Partial<Link>;
  return typeof link.token === "string" && typeof link.roadbookTitle === "string"
    && typeof link.createdAt === "string" && typeof link.expiresAt === "string";
}

function active(link: Pick<Link, "expiresAt" | "permanent" | "revoked">) {
  return !link.revoked && (link.permanent || Date.parse(link.expiresAt) > Date.now());
}

async function legacyLinks(kv: KVNamespace) {
  const value = await kv.get(LEGACY_INDEX, "json");
  return Array.isArray(value) ? value.filter(isLink) : [];
}

function normalizeAlias(input: string) {
  const trimmed = input.normalize("NFKC").trim();
  if (!trimmed) return "";
  const alias = trimmed.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
  return [...alias].length >= 2 && [...alias].length <= 32 ? alias : null;
}

async function locate(kv: KVNamespace, reference: string, allowAlias: boolean, aliases?: DurableObjectNamespace): Promise<Located | null> {
  if (!reference || reference.length > 128) return null;
  let token = reference;
  let legacy: Link[] | undefined;
  let registryError: unknown;
  if (allowAlias && normalizeAlias(reference) === reference) {
    let registered: string | null = null;
    try { if (aliases) registered = await lookupShareAlias(aliases, reference); }
    catch (error) { registryError = error; }
    if (registered) token = registered;
    else {
      legacy = await legacyLinks(kv);
      const link = legacy.find((item) => item.alias === reference || item.token === reference);
      if (link?.revoked) return null;
      if (link) token = link.token;
      else if (registryError && !isToken(reference)) throw registryError;
    }
  }
  if (!isToken(token)) return null;
  const value = await kv.get<Access | Snapshot>(ACCESS + token, "json");
  if (!value) {
    if (registryError) throw registryError;
    return null;
  }
  if ("format" in value) return value.format === 2 && active(value.link) ? { link: value.link } : null;
  if (!isSnapshot(value)) return null;

  const link = (legacy ?? await legacyLinks(kv)).find((item) => item.token === token);
  if (link?.revoked) return null;
  // Older snapshots occasionally predate the management index. Keep their
  // direct URLs readable for their original KV lifetime.
  return { original: value, indexed: Boolean(link), link: link ?? {
    token, createdAt: value.createdAt, expiresAt: new Date(Date.now() + TTL * 1000).toISOString(),
    roadbookTitle: value.roadbook.title ?? "", roadbookId: value.roadbook.id ?? "",
  } };
}

export async function sharePageAvailable(reference: string, kv?: KVNamespace, aliases?: DurableObjectNamespace) {
  try {
    const data = reference.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    if (isSnapshot(JSON.parse(new TextDecoder().decode(bytes)))) return true;
  } catch { /* Cloud links carry a token or alias. */ }
  return kv ? Boolean(await locate(kv, reference, true, aliases)) : false;
}

export async function readPublicShare(kv: KVNamespace | undefined, reference: string, aliases?: DurableObjectNamespace) {
  if (!kv) return json({ ok: false, error: "storage_unconfigured" }, 503);
  let located: Located | null;
  try { located = await locate(kv, reference, true, aliases); }
  catch { return json({ ok: false, error: "storage_unavailable" }, 503); }
  if (!located) return missing();
  const stored = await kv.get<Snapshot>(keyFor(located.link), "json");
  const snapshot = stored ?? located.original;
  return isSnapshot(snapshot) ? json({ ok: true, snapshot }) : missing();
}

function summary(link: Link, snapshot: Snapshot): Link {
  const { id, title } = snapshot.roadbook;
  return { ...link, roadbookId: typeof id === "string" ? id : link.roadbookId,
    roadbookTitle: typeof title === "string" ? title : link.roadbookTitle };
}

function expiration(link: Lifetime): KVNamespacePutOptions {
  return link.permanent ? {} : { expiration: Math.max(Math.ceil(Date.parse(link.expiresAt) / 1000), Math.ceil(Date.now() / 1000) + 60) };
}

function encodeSummary(value: Summary): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  // Workerd sends JSON.stringify(metadata) in an HTTP header. Base64 uses
  // four ASCII bytes per three input bytes; the serialized string adds quotes.
  if (4 * Math.ceil(bytes.length / 3) + 2 > 1024) return null;
  return btoa(String.fromCharCode(...bytes));
}

function readDirectoryEntry(raw: unknown): DirectoryEntry | null {
  let entry = raw;
  if (typeof entry === "string") {
    try {
      const bytes = Uint8Array.from(atob(entry), (character) => character.charCodeAt(0));
      entry = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch { return null; }
  }
  if (!entry || typeof entry !== "object" || !("token" in entry) || typeof entry.token !== "string") return null;
  if ("revoked" in entry && entry.revoked === true) return { token: entry.token, revoked: true };
  if ("needsAccess" in entry && entry.needsAccess === true) return { token: entry.token, needsAccess: true };
  return isLink(entry) ? entry : null;
}

async function store(kv: KVNamespace, link: Link, snapshot: Snapshot, full = summary(link, snapshot)) {
  // An oversized title or ID can be read back from the snapshot; unusually
  // large legacy link metadata can also be recovered from the access record.
  const metadata = encodeSummary(full)
    ?? encodeSummary({ ...full, roadbookId: "", roadbookTitle: "", needsSummary: true })
    ?? { token: link.token, needsAccess: true } satisfies SummaryReference;
  // Only ACCESS expires. Keep the published itinerary and its route data for
  // the owner to reuse even if the editable original or browser cache is gone.
  await kv.put(keyFor(link), JSON.stringify(snapshot), { metadata });
}

async function storeHistory(kv: KVNamespace, link: Link, snapshot: Snapshot) {
  const receipt = summary(link, snapshot);
  const metadata = encodeSummary(receipt);
  await kv.put(historyKey(link), JSON.stringify(receipt), metadata ? { metadata } : undefined);
}

async function shareDirectory(kv: KVNamespace, ownerId: string | undefined, history: boolean, accountCleanup = false) {
  const legacy = (await legacyLinks(kv)).filter((link) => !ownerId || ownerId === scope(link));
  const links = new Map<string, ListedLink>(legacy.map((link) => [link.token, link]));
  const legacyTokens = new Set(links.keys());
  const liveContent = new Set<string>();
  const revoked = new Set(legacy.filter((link) => link.revoked).map((link) => link.token));
  // Saving an unshared roadbook is common. An owner who has never published
  // has no new directory to list, even if other users have many links.
  const hiddenKeys: string[] = [];
  const contentKeys = new Map<string, string>();
  if (!links.size && !accountCleanup && !await kv.get(OWNER + (ownerId ?? ADMIN))) return { links, legacyTokens, hiddenKeys };
  const prefix = ownerId ? CONTENT + ownerId + ":" : CONTENT;
  let cursor: string | undefined;
  do {
    const page = await kv.list<unknown>({ prefix, cursor });
    for (const item of page.keys) {
      if (accountCleanup && !item.name.endsWith(":revoked")) {
        contentKeys.set(item.name, item.name.slice(prefix.length).split(":")[0]);
      }
      const metadata = readDirectoryEntry(item.metadata);
      if (!metadata) continue;
      if ("revoked" in metadata && metadata.revoked) {
        revoked.add(metadata.token);
        continue;
      }
      let link: Link;
      if ("needsAccess" in metadata) {
        const located = await locate(kv, metadata.token, false);
        if (!located) continue;
        link = located.link;
      } else if (isLink(metadata)) link = metadata;
      else continue;
      if ("needsAccess" in metadata || ("needsSummary" in metadata && metadata.needsSummary)) {
        const snapshot = await kv.get<Snapshot>(item.name, "json");
        if (isSnapshot(snapshot)) link = summary(link, snapshot);
      }
      // An old in-flight save can recreate an earlier generation briefly.
      // The newest generation remains authoritative regardless of list order.
      if ((link.renewal?.at ?? 0) < (links.get(link.token)?.renewal?.at ?? 0)) continue;
      links.set(link.token, link);
      liveContent.add(link.token);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  if (history) {
    const prefix = ownerId ? HISTORY + ownerId + ":" : HISTORY;
    do {
      const page = await kv.list<unknown>({ prefix, cursor });
      for (const item of page.keys) {
        const token = item.name.slice(item.name.lastIndexOf(":") + 1);
        if (revoked.has(token)) {
          hiddenKeys.push(item.name);
          continue;
        }
        // Legacy content or a stale save from an earlier generation may still
        // exist after renewal. A newer receipt takes precedence in that case.
        // Older builds could expire the content together with access. The
        // receipt still lists those links even when no snapshot survives.
        const link = readDirectoryEntry(item.metadata) ?? await kv.get(item.name, "json");
        if (isLink(link) && link.token === token && (!ownerId || scope(link) === ownerId)) {
          const current = links.get(token);
          if (liveContent.has(token) && (current?.renewal?.at ?? 0) >= (link.renewal?.at ?? 0)) continue;
          links.set(token, legacyTokens.has(token) && !link.renewal ? link : { ...link, unavailable: true });
        }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  for (const token of revoked) links.delete(token);
  // An interrupted removal can leave an archive hidden behind its tombstone.
  for (const [key, token] of contentKeys) if (!links.has(token)) hiddenKeys.push(key);
  return { links, legacyTokens, hiddenKeys };
}

// Old saves renewed the underlying snapshot without changing the index date.
// list() supplies its actual expiration and avoids loading large snapshot bodies.
async function checkLegacyAccess(kv: KVNamespace, links: ListedLink[]) {
  if (!links.length) return;
  const pending = new Map(links.map((link) => [ACCESS + link.token, link]));
  function found(link: ListedLink, key: KVNamespaceListKey<unknown, string>) {
    const expiration = key.expiration;
    if (link.renewal && (key.metadata as { renewedAt?: number } | undefined)?.renewedAt !== link.renewal.at) {
      link.unavailable = true;
      return;
    }
    link.permanent = expiration === undefined;
    if (expiration !== undefined && !(link.renewal && Math.ceil(Date.parse(link.expiresAt) / 1000) === expiration)) {
      link.expiresAt = new Date(expiration * 1000).toISOString();
    }
  }
  let cursor: string | undefined;
  // Four pages bound work in a large multi-user namespace. A single remaining
  // token is cheaper to look up directly than to page through unrelated keys.
  for (let pages = 0; pending.size > 1 && pages < 4; pages++) {
    // A small deployment can
    // reconcile its entire history in one list operation; no snapshots or
    // other users' records are returned. Direct probes handle a truncated page.
    const page = await kv.list({ prefix: ACCESS, limit: 1000, cursor });
    for (const key of page.keys) {
      const link = pending.get(key.name);
      if (link) {
        found(link, key);
        pending.delete(key.name);
      }
    }
    const last = page.keys.at(-1)?.name;
    for (const [name, link] of pending) {
      if (page.list_complete || (last !== undefined && name <= last)) {
        link.unavailable = true;
        pending.delete(name);
      }
    }
    if (page.list_complete) break;
    cursor = page.cursor;
  }
  await Promise.all([...pending].map(async ([name, link]) => {
    const page = await kv.list({ prefix: name, limit: 1 });
    const key = page.keys.find((item) => item.name === name);
    if (key) found(link, key);
    else link.unavailable = true;
  }));
}

async function listLinks(kv: KVNamespace, ownerId: string | undefined, params: URLSearchParams) {
  const history = params.get("history") === "1";
  const roadbookId = params.get("roadbookId");
  const { links, legacyTokens } = await shareDirectory(kv, ownerId, history);
  const candidates = [...links.values()].filter((link) => roadbookId === null || link.roadbookId === roadbookId);
  await checkLegacyAccess(kv, candidates.filter((link) => legacyTokens.has(link.token) || link.renewal));
  for (const link of candidates) if (!active(link)) link.unavailable = true;
  return candidates.filter((link) => history || (!link.unavailable && active(link)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function readArchivedRoadbookMap(kv: KVNamespace, ownerId: string, roadbook: Snapshot["roadbook"],
  { current, requireSuccessfulRead = false }: { current?: Pick<Snapshot, "legs" | "paths">; requireSuccessfulRead?: boolean } = {}) {
  let map = { roadbook, legs: current?.legs ?? {}, paths: current?.paths ?? {} };
  if (roadbook.id && Array.isArray(roadbook.days) && !hasCompletePrivateRoadbookMap(map)) {
    let readFailed = false;
    try {
      if (!current) {
        const saved = await readPrivateRoadbookMap(kv, ownerId, { id: roadbook.id, days: roadbook.days });
        map = fillMissingShareRoutes(map, saved.map);
      }
    } catch {
      readFailed = true;
    }
    if (hasCompletePrivateRoadbookMap(map)) return { legs: map.legs, paths: map.paths };
    try {
      const { links, legacyTokens } = await shareDirectory(kv, ownerId, false);
      const candidates = [...links.values()]
        .filter((link) => scope(link) === ownerId && link.roadbookId)
        .sort((a, b) => (b.renewal?.at ?? Date.parse(b.createdAt)) - (a.renewal?.at ?? Date.parse(a.createdAt)));
      // Snapshots can be large. Read the latest first and bound archive reads
      // when the current itinerary diverges from every saved version.
      const direct = candidates.filter(link => link.roadbookId === roadbook.id).slice(0, 4);
      // A copied itinerary has a new ID; only its matching directed routes
      // can be donated by this owner's other recent snapshots.
      const others = candidates.filter(link => link.roadbookId !== roadbook.id).slice(0, 3);
      for (const link of [...direct, ...others]) {
        let donor = await kv.get<Snapshot>(keyFor(link), "json");
        // Pre-retention publications stored the entire snapshot in ACCESS.
        // Only an explicitly indexed token belonging to this owner may donate.
        if (donor === null && !link.renewal && legacyTokens.has(link.token)) {
          donor = await kv.get<Snapshot>(ACCESS + link.token, "json");
        }
        if (!isSnapshot(donor) || donor.roadbook.id !== link.roadbookId) continue;
        map = fillMissingShareRoutes(map, donor);
        if (hasCompletePrivateRoadbookMap(map)) break;
      }
    } catch {
      readFailed = true;
    }
    // Interactive editors may request directions for any missing segments.
    // Never turn a failed KV read into an authoritative cache miss for them.
    if (requireSuccessfulRead && readFailed && !hasCompletePrivateRoadbookMap(map)) throw new Error("map_storage_unavailable");
  }
  return { legs: map.legs, paths: map.paths };
}

async function removeSupersededSnapshots(kv: KVNamespace, link: ContentRef, known: ContentRef[], keep?: string) {
  const prefix = contentPrefix(link);
  const keys = new Set([prefix, ...known.map(keyFor)]);
  // Older Workers or an interrupted grant may have left additional revisions.
  // Collect before deleting, so pagination cannot skip keys after a deletion.
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, cursor });
    for (const item of page.keys) {
      if (item.name === prefix || /^:r\d+$/.test(item.name.slice(prefix.length))) keys.add(item.name);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  if (keep) keys.delete(keep);
  for (const key of keys) await kv.delete(key);
}

async function revoke(kv: KVNamespace, link: ContentRef, generations: ContentRef[] = []) {
  await kv.delete(ACCESS + link.token);
  // A distinct marker also hides a pre-upgrade in-flight save or receipt.
  // The permanent alias reservation is separate.
  const marker = { token: link.token, revoked: true };
  await kv.delete(historyKey(link));
  await kv.put(contentPrefix(link) + ":revoked", "null", { metadata: marker });
  await removeSupersededSnapshots(kv, link, [link, ...generations]);
}

async function revokeManaged(kv: KVNamespace, link: ContentRef, aliases?: DurableObjectNamespace) {
  if (!aliases) return revoke(kv, link);
  const response = await changeShareAccess(aliases, link.token, "DELETE", { link });
  if (!response.ok) throw new Error("Share revocation failed");
}

function isDuration(value: unknown): value is Duration {
  return value === "30d" || value === "3m" || value === "6m" || value === "1y";
}

function renewalEnd(now: number, duration: Duration) {
  if (duration === "30d") return new Date(now + TTL * 1000).toISOString();
  // Advance calendar months in China Standard Time, keeping the local hour.
  const offset = 8 * 3600_000;
  const date = new Date(now + offset);
  const day = date.getUTCDate();
  const months = duration === "3m" ? 3 : duration === "6m" ? 6 : 12;
  date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return new Date(date.getTime() - offset).toISOString();
}

async function ownedShare(kv: KVNamespace, token: string, ownerId: string) {
  const target = { token, ownerId };
  const [marker, receipt, oldLinks, access] = await Promise.all([
    kv.get(contentPrefix(target) + ":revoked"),
    kv.get<Link>(historyKey(target), "json"),
    legacyLinks(kv),
    kv.get<Access | Snapshot>(ACCESS + token, "json"),
  ]);
  const legacy = oldLinks.find((item) => item.token === token);
  if (marker !== null || legacy?.revoked || (legacy && scope(legacy) !== ownerId)) return null;
  const accessLink = access && "format" in access && access.format === 2 ? access.link : null;
  // Receipts retain explicit rebinds, including those since the last renewal.
  let reference = receipt ?? legacy ?? accessLink;
  // An edge can see the new grant before the new receipt. Preserve that live
  // snapshot when migrating instead of archiving a superseded generation.
  if (accessLink && (accessLink.renewal?.at ?? 0) > (reference?.renewal?.at ?? 0)) reference = accessLink;
  // Publications from before receipts may still have their original directory
  // entry even after losing the access key. Its owner and token must agree.
  if (!reference) {
    const name = contentPrefix(target);
    const page = await kv.list<unknown>({ prefix: name, limit: 1 });
    const item = page.keys.find((entry) => entry.name === name);
    const old = readDirectoryEntry(item?.metadata);
    if (isLink(old)) reference = old;
  }
  if (!isLink(reference) || reference.revoked || reference.token !== token || scope(reference) !== ownerId
      || (accessLink && scope(accessLink) !== ownerId)) return null;
  return { reference, access, accessLink, oldLinks };
}

// Upgrade one old publication in the token's writer queue. Its public key may
// already have expired; a surviving private snapshot is still worth retaining.
async function retainSnapshot(kv: KVNamespace, token: string, ownerId: string) {
  const owned = await ownedShare(kv, token, ownerId);
  if (!owned) return missing();
  const { reference, access } = owned;
  const key = keyFor(reference);
  const page = await kv.list({ prefix: key, limit: 1 });
  const entry = page.keys.find((item) => item.name === key);
  if (entry && entry.expiration === undefined) return json({ ok: true, retained: true, changed: false });
  const stored = await kv.get<Snapshot>(key, "json");
  const snapshot = isSnapshot(stored) ? stored : access;
  if (!isSnapshot(snapshot)) return json({ ok: false, error: "share_source_missing" }, 409);
  if (isSnapshot(access)) {
    // Legacy raw ACCESS keys can outlive the date in their management index.
    await checkLegacyAccess(kv, [reference]);
  }
  await store(kv, reference, snapshot);
  return json({ ok: true, retained: true, changed: true });
}

// A maintenance binding calls this inside the token's writer queue to recover
// an expired legacy map. Public access is restored only by the owner's renewal.
async function restoreArchive(kv: KVNamespace, token: string, ownerId: string, draft: Snapshot, last?: Lifetime) {
  if (ownerId === ADMIN || !isToken(token)) return missing();
  const owned = await ownedShare(kv, token, ownerId);
  if (!owned) return missing();
  const { reference, access } = owned;
  if (access || (last && (active(last) || last.renewal?.at !== reference.renewal?.at))) {
    return json({ ok: false, error: "share_access_changed" }, 409);
  }
  const user = await kv.get<{ id?: string }>("roadbook-user:id:" + ownerId, "json");
  if (user?.id !== ownerId) return missing();
  const current = await kv.get<Snapshot>(keyFor(reference), "json");
  if (current !== null) {
    if (!isSnapshot(current)) return json({ ok: false, error: "share_archive_invalid" }, 409);
    const coverage = shareRouteCoverage(current);
    if (coverage.missingLegs || coverage.missingPaths || coverage.missingTolls) {
      return json({ ok: false, error: "share_routes_incomplete", coverage }, 409);
    }
    return json({ ok: true, changed: false, coverage });
  }
  const books = await kv.get<Snapshot["roadbook"][]>("roadbooks:user:" + ownerId, "json");
  const matches = reference.roadbookId && Array.isArray(books)
    ? books.filter((book) => book?.id === reference.roadbookId) : [];
  if (!matches.length) return json({ ok: false, error: "share_source_missing" }, 409);
  if (matches.length !== 1 || !isDeepStrictEqual(matches[0], draft.roadbook)) {
    return json({ ok: false, error: "share_source_changed" }, 409);
  }
  const snapshot = fillMissingShareRoutes<Snapshot>({
    version: 1, createdAt: new Date().toISOString(), roadbook: matches[0], legs: {}, paths: {},
  }, draft);
  const coverage = shareRouteCoverage(snapshot);
  if (coverage.missingLegs || coverage.missingPaths || coverage.missingTolls) {
    return json({ ok: false, error: "share_routes_incomplete", coverage }, 409);
  }
  await store(kv, reference, snapshot, reference);
  return json({ ok: true, changed: true, coverage });
}

async function renew(kv: KVNamespace, aliases: DurableObjectNamespace, storage: DurableObjectStorage,
  token: string, ownerId: string, duration: Duration, draft: unknown, prepareRoutes: boolean, allowPartial: boolean,
  last?: Lifetime, pending?: Lifetime) {
  const owned = await ownedShare(kv, token, ownerId);
  if (!owned) return missing();
  const { reference, access, accessLink, oldLinks } = owned;
  const previous = [reference, last, pending].filter((link): link is Lifetime => Boolean(link));
  const key = keyFor(reference);
  const stored = await kv.get<Snapshot>(key, "json");
  const stillActive = () => json({ ok: false, error: "share_still_active" }, 409);
  if (isSnapshot(access)) return stillActive(); // The raw legacy snapshot itself grants access.
  if (accessLink && active(accessLink)) {
    const live = keyFor(accessLink) === key ? stored : await kv.get<Snapshot>(keyFor(accessLink), "json");
    if (isSnapshot(live)) {
      if (accessLink.renewal?.duration !== duration) return stillActive();
      // A Worker restart can occur just after KV granted access.
      if (pending && pending.renewal?.at === accessLink.renewal.at) {
        await removeSupersededSnapshots(kv, accessLink, previous, keyFor(accessLink));
        storage.kv.put("lastRenewal", pending);
        storage.kv.delete("pendingRenewal");
      }
      return json({ ok: true, link: summary(accessLink, live), coverage: shareRouteCoverage(live) });
    }
  }
  const sameGrant = last && active(last) ? last : undefined;
  if (sameGrant && sameGrant.renewal?.duration !== duration) return stillActive();
  const source = isSnapshot(stored) ? stored : draft;
  if (!isSnapshot(source) || (!isSnapshot(stored) && (!reference.roadbookId || source.roadbook.id !== reference.roadbookId))) {
    return json({ ok: false, error: "share_source_missing" }, 409);
  }
  const snapshot = isSnapshot(stored) && isSnapshot(draft) && stored.roadbook.id === draft.roadbook.id
    ? fillMissingShareRoutes(stored, draft) : source;
  const coverage = shareRouteCoverage(snapshot);
  const confirmedPartial = prepareRoutes && allowPartial && isSnapshot(draft) && !!snapshot.roadbook.id
    && snapshot.roadbook.id === draft.roadbook.id;
  if ((!confirmedPartial && (coverage.missingLegs || coverage.missingPaths)) || (prepareRoutes && !draft && coverage.missingTolls)) {
    return json({ ok: false, error: "share_routes_incomplete", snapshot, coverage }, 409);
  }
  if (reference.alias) {
    const designated = await lookupShareAlias(aliases, reference.alias)
      ?? oldLinks.find((candidate) => candidate.alias === reference.alias || candidate.token === reference.alias)?.token;
    if (designated !== token || normalizeAlias(reference.alias) !== reference.alias) {
      return json({ ok: false, error: "share_alias_conflict" }, 409);
    }
  }
  const now = Date.now();
  const retry = pending?.renewal?.duration === duration && active(pending) ? pending : undefined;
  const grant = sameGrant ?? retry ?? { renewal: { at: now, duration }, expiresAt: renewalEnd(now, duration) };
  const link = summary({ ...reference, renewal: grant.renewal, expiresAt: grant.expiresAt, permanent: false }, snapshot);
  // Commit access after the new snapshot and receipt. The previous revision
  // remains recoverable until the replacement has been published successfully.
  const lifetime: Lifetime = { token, ownerId, renewal: link.renewal, expiresAt: link.expiresAt };
  // Keep a pointer through partial KV failures, so removing this history entry
  // also erases its staged snapshot, even before a grant was ever committed.
  storage.kv.put("pendingRenewal", lifetime);
  await store(kv, link, snapshot);
  await storeHistory(kv, link, snapshot);
  await kv.put(ACCESS + token, JSON.stringify({ format: 2, link } satisfies Access), {
    ...expiration(link), metadata: { renewedAt: link.renewal!.at },
  });
  await removeSupersededSnapshots(kv, link, previous, keyFor(link));
  storage.transactionSync(() => {
    storage.kv.put("lastRenewal", lifetime);
    storage.kv.delete("pendingRenewal");
  });
  return json({ ok: true, link, coverage });
}

async function editSnapshot(kv: KVNamespace, located: Located, snapshot: Snapshot, relink: boolean) {
  const link: ListedLink = located.link;
  if (located.original) {
    // Record the actual public lifetime when an old index date is stale.
    await checkLegacyAccess(kv, [link]);
    if (link.unavailable) return missing();
  }
  const coverage = shareRouteCoverage(snapshot);
  if (coverage.missingLegs || coverage.missingPaths || coverage.missingTolls) {
    const current = await kv.get<Snapshot>(keyFor(link), "json");
    if (isSnapshot(current)) snapshot = fillMissingShareRoutes(snapshot, current);
    if (located.original) snapshot = fillMissingShareRoutes(snapshot, located.original);
  }
  await store(kv, link, snapshot);
  if (relink) await storeHistory(kv, link, snapshot);
  return json({ ok: true });
}

// Account checks happen in the Worker. Look up history ownership again inside
// this token's object before making any previously private content accessible.
export async function mutateShareAccess(request: Request, kv: KVNamespace, storage: DurableObjectStorage, aliases?: DurableObjectNamespace) {
  const input = await request.json() as {
    link?: ContentRef; token?: string; ownerId?: string; duration?: Duration; snapshot?: Snapshot;
    generation?: number; edit?: "sync" | "repair" | "retain" | "restoreArchive"; prepareRoutes?: boolean; allowPartial?: boolean;
  };
  const last = storage.kv.get<Lifetime>("lastRenewal");
  const pending = storage.kv.get<Lifetime>("pendingRenewal");
  if (request.method === "DELETE" && input.link) {
    // Record the decision before KV I/O to reject queued or retried grants.
    storage.kv.put("revoked", true);
    await revoke(kv, input.link, [last, pending].filter((link): link is Lifetime => Boolean(link)));
    storage.kv.delete("lastRenewal");
    storage.kv.delete("pendingRenewal");
    return json({ ok: true });
  }
  if (storage.kv.get("revoked") || !input.token || !input.ownerId || (last && scope(last) !== input.ownerId)
      || (pending && scope(pending) !== input.ownerId)) return missing();
  if (request.method === "PUT" && input.edit === "retain") return retainSnapshot(kv, input.token, input.ownerId);
  if (request.method === "PUT" && input.edit === "restoreArchive") {
    if (pending) return json({ ok: false, error: "share_access_changed" }, 409);
    if (!isSnapshot(input.snapshot)) return json({ ok: false, error: "invalid_snapshot" }, 400);
    return restoreArchive(kv, input.token, input.ownerId, input.snapshot, last);
  }
  if (request.method === "PUT" && isSnapshot(input.snapshot)) {
    if (last?.renewal && last.renewal.at !== input.generation) return missing();
    const located = await locate(kv, input.token, false);
    if (!located || scope(located.link) !== input.ownerId || (located.original && !located.indexed)
        || located.link.renewal?.at !== input.generation) return missing();
    if (input.edit === "repair") {
      if (!located.link.renewal) return json({ ok: false, error: "share_not_renewed" }, 409);
      const current = await kv.get<Snapshot>(keyFor(located.link), "json");
      if (!isSnapshot(current)) return missing();
      if (current.roadbook.id !== input.snapshot.roadbook.id) return json({ ok: false, error: "share_source_changed" }, 409);
      const repaired = fillMissingShareRoutes(current, input.snapshot);
      if (repaired !== current) await store(kv, located.link, repaired);
      return json({ ok: true, coverage: shareRouteCoverage(repaired) });
    }
    return editSnapshot(kv, located, input.snapshot, input.edit !== "sync");
  }
  if (request.method !== "POST" || !aliases || !isDuration(input.duration)) return missing();
  return renew(kv, aliases, storage, input.token, input.ownerId, input.duration, input.snapshot,
    input.prepareRoutes === true, input.allowPartial === true, last, pending);
}

export async function revokeUserShares(kv: KVNamespace, ownerId: string, aliases?: DurableObjectNamespace) {
  // Old saves could extend the raw KV lifetime without updating its index
  // date. Remove those snapshots when deleting the account as well.
  const { links, hiddenKeys } = await shareDirectory(kv, ownerId, true, true);
  for (const link of links.values()) await revokeManaged(kv, link, aliases);
  for (const key of hiddenKeys) await kv.delete(key);
}

const adjectives = ["blue", "quiet", "sunny", "happy", "little", "green", "warm", "bright", "swift", "soft", "golden", "gentle"];
const nouns = ["river", "panda", "cloud", "maple", "island", "breeze", "trail", "peach", "harbor", "sunset", "forest", "comet"];
function randomAlias() {
  const [a, b, n] = crypto.getRandomValues(new Uint32Array(3));
  return adjectives[a % adjectives.length] + "-" + nouns[b % nouns.length] + "-" + (1000 + n % 9000);
}

async function create(kv: KVNamespace, snapshot: Snapshot, aliasInput: unknown, ownerId?: string, aliases?: DurableObjectNamespace) {
  if (!aliases) return json({ ok: false, error: "storage_unavailable" }, 503);
  if (aliasInput !== undefined && typeof aliasInput !== "string") return json({ ok: false, error: "invalid_alias" }, 400);
  const requested = normalizeAlias(aliasInput ?? "");
  if (requested === null) return json({ ok: false, error: "invalid_alias" }, 400);
  const legacy = await legacyLinks(kv);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const alias = requested || randomAlias();
    const collision = legacy.some((link) => link.alias === alias || link.token === alias)
      || (isToken(alias) && Boolean(await kv.get(ACCESS + alias)))
      || Boolean(await lookupShareAlias(aliases, alias));
    if (collision) {
      if (requested) break;
      continue;
    }

    const token = "s_" + crypto.randomUUID().replaceAll("-", "");
    const link: Link = { token, alias, ownerId, roadbookTitle: "", roadbookId: "",
      createdAt: snapshot.createdAt, expiresAt: new Date(Date.now() + TTL * 1000).toISOString() };
    let claimStarted = false;
    try {
      const ownerKey = OWNER + scope(link);
      if (!await kv.get(ownerKey)) {
        try { await kv.put(ownerKey, "1"); }
        catch (error) { if (!await kv.get(ownerKey)) throw error; }
      }
      await store(kv, link, snapshot);
      await kv.put(ACCESS + token, JSON.stringify({ format: 2, link } satisfies Access), expiration(link));
      // The receipt keeps the explicit source binding independently of access.
      await storeHistory(kv, link, snapshot);
      // Only a fully written snapshot can claim an alias. The Durable Object
      // serializes claims for this name even across Cloudflare regions.
      claimStarted = true;
      if (await claimShareAlias(aliases, alias, token)) return json({ ok: true, token, alias });
    } catch (error) {
      if (claimStarted) {
        // A lost reply can follow a committed claim. Keep the valid snapshot
        // when the registry itself is unreachable until the outcome is known.
        const winner = await lookupShareAlias(aliases, alias);
        if (winner === token) return json({ ok: true, token, alias });
      }
      await kv.delete(ACCESS + token);
      await kv.delete(historyKey(link));
      await kv.delete(keyFor(link));
      throw error;
    }
    await kv.delete(ACCESS + token);
    await kv.delete(historyKey(link));
    await kv.delete(keyFor(link));
    if (requested) break;
  }
  return json({ ok: false, error: "alias_taken" }, 409);
}

export async function manageShares(request: Request, kv: KVNamespace | undefined, ownerId?: string, aliases?: DurableObjectNamespace) {
  if (!kv) return json({ ok: false, error: "storage_unconfigured" }, 503);
  const params = new URL(request.url).searchParams;
  const repair = request.method === "PATCH" && params.get("repairRoutes") === "1";
  const retain = request.method === "PATCH" && params.get("retainRoutes") === "1";
  if (params.has("retainRoutes") || params.has("repairRoutes") || request.method === "PATCH") {
    if ((!repair && !retain) || (params.has("retainRoutes") && params.has("repairRoutes"))) return json({ ok: false, error: "invalid_method" }, 405);
  }
  if (retain) {
    const token = params.get("token") ?? "";
    if (!isToken(token)) return json({ ok: false, error: "invalid_token" }, 400);
    if (!aliases) return json({ ok: false, error: "storage_unavailable" }, 503);
    try { return await changeShareAccess(aliases, token, "PUT", { token, ownerId: ownerId ?? ADMIN, edit: "retain" }); }
    catch { return json({ ok: false, error: "storage_unavailable" }, 503); }
  }
  if (request.method === "GET") return json({ ok: true, links: await listLinks(kv, ownerId, params) });
  let body: unknown;
  if (request.method !== "DELETE") {
    try { body = await request.json(); }
    catch { return json({ ok: false, error: "invalid_json" }, 400); }
  }
  const input = body && typeof body === "object"
    ? body as { snapshot?: unknown; alias?: unknown; duration?: unknown; prepareRoutes?: boolean; allowPartial?: boolean } : {};
  if (request.method === "POST" && params.has("renew")) {
    const token = params.get("renew") ?? "";
    if (!isToken(token)) return json({ ok: false, error: "invalid_token" }, 400);
    if (!isDuration(input.duration)) return json({ ok: false, error: "invalid_duration" }, 400);
    if (input.snapshot !== undefined && !isSnapshot(input.snapshot)) return json({ ok: false, error: "invalid_snapshot" }, 400);
    if (!aliases) return json({ ok: false, error: "storage_unavailable" }, 503);
    try {
      return await changeShareAccess(aliases, token, "POST", {
        token, ownerId: ownerId ?? ADMIN, duration: input.duration, snapshot: input.snapshot,
        prepareRoutes: input.prepareRoutes === true, allowPartial: input.allowPartial === true,
      });
    } catch { return json({ ok: false, error: "storage_unavailable" }, 503); }
  }
  const snapshot = isSnapshot(body) ? body : input.snapshot;
  if (request.method !== "DELETE" && !isSnapshot(snapshot)) return json({ ok: false, error: "invalid_snapshot" }, 400);
  if (request.method === "POST" && isSnapshot(snapshot)) {
    try { return await create(kv, snapshot, input.alias, ownerId, aliases); }
    catch { return json({ ok: false, error: "storage_unavailable" }, 503); }
  }

  const token = new URL(request.url).searchParams.get("token")?.trim() ?? "";
  if (!isToken(token)) return json({ ok: false, error: "invalid_token" }, 400);
  const located = await locate(kv, token, false);
  if (!located && request.method === "DELETE") {
    const legacy = (await legacyLinks(kv)).find((link) => link.token === token);
    if (legacy && (!ownerId || ownerId === scope(legacy))) {
      await revokeManaged(kv, legacy, aliases);
      return json({ ok: true });
    }
    const prefix = CONTENT + (ownerId ?? ADMIN) + ":" + token;
    const page = await kv.list<unknown>({ prefix });
    const item = page.keys.find((key) => key.name === prefix);
    const content = readDirectoryEntry(item?.metadata);
    if (content && content.token === token && item) {
      // Even a compact directory pointer identifies the owner's stored snapshot.
      await revokeManaged(kv, isLink(content) ? content : { token, ownerId }, aliases);
      return json({ ok: true });
    }
    if (page.keys.some((key) => key.name === prefix + ":revoked")) {
      await revokeManaged(kv, { token, ownerId }, aliases);
      return json({ ok: true });
    }
    const receipt = await kv.get(historyKey({ token, ownerId }), "json");
    if (isLink(receipt) && receipt.token === token && (!ownerId || scope(receipt) === ownerId)) {
      await revokeManaged(kv, receipt, aliases);
      return json({ ok: true });
    }
  }
  if (!located || (ownerId && (ownerId !== scope(located.link) || (located.original && !located.indexed)))) return missing();
  if (repair && scope(located.link) !== (ownerId ?? ADMIN)) return missing();
  if (request.method === "DELETE") await revokeManaged(kv, located.link, aliases);
  else if (isSnapshot(snapshot)) {
    const relink = params.get("relink") === "1";
    if (repair && !located.link.renewal) return json({ ok: false, error: "share_not_renewed" }, 409);
    // A generation now survives expiration, so order every cloud save with
    // removal and renewal to avoid resurrecting a deleted private snapshot.
    if (aliases || repair || located.link.renewal) {
      if (!aliases) return json({ ok: false, error: "storage_unavailable" }, 503);
      try {
        return await changeShareAccess(aliases, token, "PUT", {
          token, ownerId: scope(located.link), snapshot, generation: located.link.renewal?.at,
          edit: repair ? "repair" : relink ? undefined : "sync",
        });
      } catch { return json({ ok: false, error: "storage_unavailable" }, 503); }
    }
    return editSnapshot(kv, located, snapshot, relink);
  }
  return json({ ok: true });
}
