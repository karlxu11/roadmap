import { ShareAlias } from "../../worker/share-alias.ts";

export function createAliasNamespace(kv) {
  const objects = new Map();
  const namespace = {
    idFromName: (name) => name,
    get(name) {
      if (!objects.has(name)) {
        const values = new Map();
        objects.set(name, new ShareAlias({ storage: {
          kv: {
            get: (key) => structuredClone(values.get(key)),
            put: (key, value) => values.set(key, structuredClone(value)),
            delete: (key) => values.delete(key),
          },
          transactionSync: (action) => action(),
        } }, { ROADBOOK_KV: kv, SHARE_ALIASES: namespace }));
      }
      return { fetch: (url, init) => objects.get(name).fetch(new Request(url, init)) };
    },
  };
  return namespace;
}
