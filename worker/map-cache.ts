// Each Worker isolate keeps its own bounded cache. Entries can disappear on a
// cold start, so only reproducible map results belong here.
const maxEntries = 128;
const namespaces = new WeakMap<object, Map<string, { value: unknown; expires: number }>>();

export function readMapResult<T>(namespace: object, key: string): T | undefined {
  const entries = namespaces.get(namespace);
  const entry = entries?.get(key);
  if (!entries || !entry) return undefined;
  entries.delete(key);
  entries.set(key, entry);
  // Expired entries stay (until LRU eviction) so callers can serve them
  // stale-if-error instead of failing when the upstream is down.
  if (entry.expires <= Date.now()) return undefined;
  return entry.value as T;
}

export function readStaleMapResult<T>(namespace: object, key: string): T | undefined {
  const entries = namespaces.get(namespace);
  const entry = entries?.get(key);
  if (!entries || !entry) return undefined;
  entries.delete(key);
  entries.set(key, entry);
  return entry.value as T;
}

export function storeMapResult(namespace: object, key: string, value: unknown, ttlSeconds: number) {
  let entries = namespaces.get(namespace);
  if (!entries) {
    entries = new Map();
    namespaces.set(namespace, entries);
  }
  entries.delete(key);
  if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
  entries.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
}
