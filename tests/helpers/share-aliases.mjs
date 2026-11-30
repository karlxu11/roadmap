import { ShareAlias } from "../../worker/share-alias.ts";

export function createAliasNamespace() {
  const objects = new Map();
  return {
    idFromName: (name) => name,
    get(name) {
      if (!objects.has(name)) {
        const values = new Map();
        objects.set(name, new ShareAlias({ storage: {
          kv: { get: (key) => values.get(key), put: (key, value) => values.set(key, value) },
          transactionSync: (action) => action(),
        } }));
      }
      return { fetch: (url, init) => objects.get(name).fetch(new Request(url, init)) };
    },
  };
}
