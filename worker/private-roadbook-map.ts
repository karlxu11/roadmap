import { fillMissingShareRoutes, hasDetailedSharePath, isNavigableShareStop, shareRouteCoverage } from "../app/share-routes.ts";

type Book = { id: string; days: unknown[] };
type MapData = { roadbook: Book; legs: object; paths?: object };
export type SavedRoadbookMap = { roadbookId: string; legs: object; paths?: object };

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function isSavedRoadbookMap(value: unknown): value is SavedRoadbookMap {
  return record(value) && typeof value.roadbookId === "string" && !!value.roadbookId &&
    record(value.legs) && (value.paths === undefined || record(value.paths));
}

function isMapData(value: unknown): value is MapData {
  return record(value) && record(value.roadbook) && Array.isArray(value.roadbook.days) &&
    typeof value.roadbook.id === "string" && record(value.legs) && (value.paths === undefined || record(value.paths));
}

export const ownerMapPrefix = (ownerId: string) => "roadbook-private-map:" + ownerId + ":";

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map(n => n.toString(16).padStart(2, "0")).join("");
}

export async function privateMapKey(ownerId: string, bookId: string) {
  return ownerMapPrefix(ownerId) + await digest(bookId);
}

// Keep the original stop IDs and the gaps between navigable stops. The owner's
// titles, notes and other itinerary fields already live in the main library.
function mapBook(book: Book): Book {
  return { id: book.id, days: book.days.map(day => ({
    stops: record(day) && Array.isArray(day.stops) ? day.stops.map(stop =>
      isNavigableShareStop(stop) ? { id: stop.id, lng: stop.lng, lat: stop.lat } : null) : [],
  })) };
}

export function matchesMapBook(value: unknown, book: Book) {
  if (!record(value) || value.id !== book.id || !Array.isArray(value.days)) return false;
  return JSON.stringify(mapBook({ id: book.id, days: value.days })) === JSON.stringify(mapBook(book));
}

export function mapTargetsBook(map: SavedRoadbookMap, book: Book) {
  const legIds = new Set<string>();
  const paths = new Map<string, { lng: number; lat: number }[]>();
  const remember = (stops: { lng: number; lat: number }[]) => {
    paths.set(stops.map(s => s.lng.toFixed(6) + "," + s.lat.toFixed(6)).join("|"), stops);
  };
  for (const day of book.days) {
    if (!record(day) || !Array.isArray(day.stops) || day.stops.length < 2) continue;
    if (day.stops.every(isNavigableShareStop)) remember(day.stops);
    for (let i = 1; i < day.stops.length; i++) {
      const from = day.stops[i - 1], to = day.stops[i];
      if (!isNavigableShareStop(from) || !isNavigableShareStop(to)) continue;
      legIds.add(from.id);
      remember([from, to]);
    }
  }
  return Object.keys(map.legs).every(id => legIds.has(id)) && Object.entries(map.paths ?? {}).every(([key, path]) => {
    const stops = paths.get(key);
    return stops && hasDetailedSharePath(path, stops);
  });
}

type MapMetadata = { layout: string; savedAt: number };

async function listMapKeys(kv: KVNamespace, prefix: string) {
  const rows = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list<MapMetadata>({ prefix, cursor });
    rows.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return rows;
}

export async function readPrivateRoadbookMap(kv: KVNamespace, ownerId: string, book: Book) {
  const prefix = await privateMapKey(ownerId, book.id);
  let map: MapData = { roadbook: mapBook(book), legs: {}, paths: {} };
  const layout = JSON.stringify(map.roadbook);
  const sameLayoutKeys: string[] = [];
  const layoutHash = await digest(layout);
  const keys = await listMapKeys(kv, prefix);
  keys.sort((a, b) => Number(b.metadata?.layout === layoutHash) - Number(a.metadata?.layout === layoutHash) ||
    (b.metadata?.savedAt ?? 0) - (a.metadata?.savedAt ?? 0));
  for (const { name } of keys) {
    const stored: unknown = await kv.get(name, "json");
    if (!isMapData(stored) || stored.roadbook.id !== book.id) continue;
    map = fillMissingShareRoutes(map, stored);
    if (name !== prefix && JSON.stringify(stored.roadbook) === layout &&
      Object.keys(stored.paths ?? {}).every(key => Object.hasOwn(map.paths ?? {}, key))) sameLayoutKeys.push(name);
    const { missingLegs, missingTolls, missingPaths } = shareRouteCoverage(map);
    if (!(missingLegs || missingTolls || missingPaths)) break;
  }
  return { map, prefix, layoutHash, sameLayoutKeys };
}

export async function savePrivateRoadbookMap(kv: KVNamespace, ownerId: string, book: Book, supplied: SavedRoadbookMap) {
  const { map, prefix, layoutHash, sameLayoutKeys } = await readPrivateRoadbookMap(kv, ownerId, book);
  const merged = fillMissingShareRoutes(map, { roadbook: map.roadbook, legs: supplied.legs, paths: supplied.paths });
  if (merged === map) return map;

  // Distinct contributions have distinct keys. Even when two devices read a
  // stale KV listing, both writes survive and a later read merges their legs.
  const body = JSON.stringify(merged);
  const key = prefix + ":" + await digest(body);
  await kv.put(key, body, { metadata: { layout: layoutHash, savedAt: Date.now() } satisfies MapMetadata });
  // Compact only versions already merged into this result for this exact
  // itinerary. Keep other layouts for shared segments after a future edit.
  await Promise.all(sameLayoutKeys.filter(old => old !== key).map(old => kv.delete(old)));
  return merged;
}

export async function deletePrivateRoadbookMap(kv: KVNamespace, ownerId: string, bookId: string) {
  const prefix = await privateMapKey(ownerId, bookId);
  const keys = await listMapKeys(kv, prefix);
  await Promise.all(keys.map(key => kv.delete(key.name)));
}
