import { fillMissingShareRoutes } from "../app/share-routes.ts";
import { savePrivateRoadbookMap } from "./private-roadbook-map.ts";
import { readArchivedRoadbookMap } from "./shares.ts";

const copiesPrefix = (adminId: string) => "roadbook-library-copy:" + adminId + ":";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const copyPrefix = "roadbook-copy-";

type Book = { id: string; title: string; days: unknown[] };
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// Each new copy has its own key. Two copies, or a save from a device that has
// not seen the copy yet, cannot overwrite one another's additions to the library.
async function listCopyKeys(kv: KVNamespace, adminId: string) {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: copiesPrefix(adminId), cursor });
    keys.push(...page.keys.map(key => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

export function isAdminCopyId(id: unknown): id is string {
  return typeof id === "string" && id.startsWith(copyPrefix) && uuid.test(id.slice(copyPrefix.length));
}

export async function includeAdminCopies(kv: KVNamespace, adminId: string, books: Book[] | null, selectedId?: string) {
  const existing = new Set((books ?? []).map(book => book?.id));
  const prefix = copiesPrefix(adminId);
  if (selectedId) {
    if (existing.has(selectedId) || !isAdminCopyId(selectedId)) return books;
    const copy = await kv.get<Book>(prefix + selectedId, "json");
    return copy ? [copy, ...(books ?? [])] : books;
  }
  const keys = (await listCopyKeys(kv, adminId)).filter(key => !existing.has(key.slice(prefix.length)));
  if (!keys.length) return books;
  const copies = await Promise.all(keys.map(key => kv.get<Book>(key, "json")));
  return [...copies.filter((book): book is Book => !!book), ...(books ?? [])];
}

export async function saveAdminCopyEdits(kv: KVNamespace, adminId: string, books: Book[], previous: Book[] | null) {
  const copies = books.filter(book => isAdminCopyId(book?.id));
  if (!copies.length) return;
  const before = new Map((previous ?? []).map(book => [book?.id, book]));
  for (const book of copies) {
    const body = JSON.stringify(book);
    if (JSON.stringify(before.get(book.id)) === body) continue;
    const key = copiesPrefix(adminId) + book.id;
    if (await kv.get(key) !== body) await kv.put(key, body);
  }
}

export function deleteAdminCopy(kv: KVNamespace, adminId: string, id: string) {
  return kv.delete(copiesPrefix(adminId) + id);
}

export async function copyAdminRoadbook(
  kv: KVNamespace, ownerId: string, source: Book, adminId: string, requestId: unknown, findExisting: (id: string) => Promise<Book | undefined>,
) {
  const headers = { "Cache-Control": "private, no-store" };
  if (typeof requestId !== "string" || !uuid.test(requestId)) {
    return Response.json({ ok: false, error: "invalid_request_id" }, { status: 400, headers });
  }
  const id = copyPrefix + requestId;
  const existing = await findExisting(id) ?? await kv.get<Book>(copiesPrefix(adminId) + id, "json");
  if (existing) {
    const map = await readArchivedRoadbookMap(kv, adminId, existing, { requireSuccessfulRead: true });
    return Response.json({ ok: true, roadbook: existing, ...map }, { headers });
  }

  const days = source.days.filter(record).map((day, dayIndex) => ({
    ...day, id: id + "-d" + dayIndex,
    stops: Array.isArray(day.stops)
      ? day.stops.filter(record).map((stop, index) => ({ ...stop, id: id + "-d" + dayIndex + "-s" + index }))
      : [],
  }));
  if (!days.length) days.push({ id: id + "-d0", stops: [] });
  const roadbook = { ...source, id, title: (source.title || "未命名路书") + " 副本", updated: "刚刚复制", days };
  const oldMap = await readArchivedRoadbookMap(kv, ownerId, source, { requireSuccessfulRead: true });
  const { legs, paths } = fillMissingShareRoutes({ roadbook, legs: {}, paths: {} }, { roadbook: source, ...oldMap });
  await savePrivateRoadbookMap(kv, adminId, roadbook, { roadbookId: id, legs, paths });
  // Publish only after its private map is durable. A retry uses the same IDs.
  await kv.put(copiesPrefix(adminId) + id, JSON.stringify(roadbook));
  return Response.json({ ok: true, roadbook, legs, paths }, { status: 201, headers });
}
