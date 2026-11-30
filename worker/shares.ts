import { claimShareAlias, lookupShareAlias } from "./share-alias.ts";

// A token's access record is created once and removed on revoke. Snapshot saves
// only touch that token's owner-scoped content, so a late save cannot reopen it.
const ACCESS = "roadbook-share:";
const CONTENT = "roadbook-share-content:";
const OWNER = "roadbook-share-owner:";
const LEGACY_INDEX = "roadbook-shares:index";
const TTL = 30 * 24 * 60 * 60;
const ADMIN = "u_admin";

type Snapshot = {
  version: 1;
  roadbook: { id?: string; title?: string; days: unknown[] };
  legs: object;
  createdAt: string;
};
type Link = {
  token: string; alias?: string; revoked?: boolean; ownerId?: string;
  roadbookId: string; roadbookTitle: string; createdAt: string; expiresAt: string; permanent?: boolean;
};
type Access = { format: 2; link: Link };
type Located = { link: Link; original?: Snapshot; indexed?: boolean };
type Summary = Link & { needsSummary?: boolean };
type Revocation = { token: string; revoked: true };
type SummaryReference = { token: string; needsAccess: true };
type DirectoryEntry = Summary | Revocation | SummaryReference;
type Lifetime = Pick<Link, "token" | "ownerId" | "expiresAt" | "permanent">;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const missing = () => json({ ok: false, error: "share_not_found" }, 404);
const isToken = (value: string) => /^[A-Za-z0-9_-]{16,64}$/.test(value);
const scope = (link: Pick<Link, "ownerId">) => link.ownerId || ADMIN;
const keyFor = (link: Lifetime) => CONTENT + scope(link) + ":" + link.token;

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

function active(link: Link) {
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
  // Legacy saves renewed the KV value's TTL without updating the index date.
  // A still-present value is authoritative. The old access key retains its
  // existing expiration; the updated content can never prolong public access.
  if (link && !active(link)) link.expiresAt = new Date(Date.now() + TTL * 1000).toISOString();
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

async function store(kv: KVNamespace, link: Link, snapshot: Snapshot) {
  const full = summary(link, snapshot);
  // An oversized title or ID can be read back from the snapshot; unusually
  // large legacy link metadata can also be recovered from the access record.
  const metadata = encodeSummary(full)
    ?? encodeSummary({ ...full, roadbookId: "", roadbookTitle: "", needsSummary: true })
    ?? { token: link.token, needsAccess: true } satisfies SummaryReference;
  await kv.put(keyFor(link), JSON.stringify(snapshot), { ...expiration(link), metadata });
}

async function listLinks(kv: KVNamespace, ownerId?: string, includeExpired = false) {
  const links = new Map((await legacyLinks(kv)).filter((link) => !ownerId || ownerId === scope(link)).map((link) => [link.token, link]));
  // Saving an unshared roadbook is common. An owner who has never published
  // has no new directory to list, even if other users have many links.
  if (!links.size && !await kv.get(OWNER + (ownerId ?? ADMIN))) return [];
  const revoked = new Set<string>();
  const prefix = ownerId ? CONTENT + ownerId + ":" : CONTENT;
  let cursor: string | undefined;
  do {
    const page = await kv.list<unknown>({ prefix, cursor });
    for (const item of page.keys) {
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
      links.set(link.token, link);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return [...links.values()].filter((link) => !revoked.has(link.token) && !link.revoked && (includeExpired || active(link))).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function revoke(kv: KVNamespace, link: Lifetime) {
  await kv.delete(ACCESS + link.token);
  // A distinct list marker survives a stale writer on a different edge. The
  // permanent alias reservation is separate and can never point at new data.
  const marker = { token: link.token, revoked: true };
  await kv.put(keyFor(link) + ":revoked", "null", { metadata: marker, ...expiration(link) });
  await kv.delete(keyFor(link));
}

export async function revokeUserShares(kv: KVNamespace, ownerId: string) {
  // Old saves could extend the raw KV lifetime without updating its index
  // date. Remove those snapshots when deleting the account as well.
  for (const link of await listLinks(kv, ownerId, true)) await revoke(kv, link);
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
      await kv.delete(keyFor(link));
      throw error;
    }
    await kv.delete(ACCESS + token);
    await kv.delete(keyFor(link));
    if (requested) break;
  }
  return json({ ok: false, error: "alias_taken" }, 409);
}

export async function manageShares(request: Request, kv: KVNamespace | undefined, ownerId?: string, aliases?: DurableObjectNamespace) {
  if (!kv) return json({ ok: false, error: "storage_unconfigured" }, 503);
  if (request.method === "GET") return json({ ok: true, links: await listLinks(kv, ownerId) });
  let body: unknown;
  if (request.method !== "DELETE") {
    try { body = await request.json(); }
    catch { return json({ ok: false, error: "invalid_json" }, 400); }
  }
  const input = body && typeof body === "object" ? body as { snapshot?: unknown; alias?: unknown } : {};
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
    const prefix = CONTENT + (ownerId ?? ADMIN) + ":" + token;
    const page = await kv.list<unknown>({ prefix });
    const item = page.keys.find((key) => key.name === prefix);
    const content = readDirectoryEntry(item?.metadata);
    if (content && content.token === token && item) {
      // The access record was already removed. KV still supplies the content
      // key's expiration even if its metadata only contains a compact pointer.
      await revoke(kv, isLink(content) ? content : {
        token, ownerId, permanent: item.expiration === undefined,
        expiresAt: new Date((item.expiration ?? 0) * 1000).toISOString(),
      });
      return json({ ok: true });
    }
    if (page.keys.some((key) => key.name === prefix + ":revoked")) return json({ ok: true });
    const legacy = (await legacyLinks(kv)).find((link) => link.token === token);
    if (legacy && (!ownerId || ownerId === scope(legacy))) {
      await revoke(kv, legacy);
      return json({ ok: true });
    }
  }
  if (!located || (ownerId && (ownerId !== scope(located.link) || (located.original && !located.indexed)))) return missing();
  if (request.method === "DELETE") await revoke(kv, located.link);
  else if (isSnapshot(snapshot)) await store(kv, located.link, snapshot);
  return json({ ok: true });
}
