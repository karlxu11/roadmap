import { mutateShareAccess } from "./shares.ts";
export { claimShareAlias, lookupShareAlias } from "./share-registry.ts";

const tokenKey = "token";

// Alias registrations and token lifetimes use disjoint Durable Object names.
// Once registered, an alias stays reserved for its original token.
export class ShareAlias {
  private storage: DurableObjectStorage;
  private env: { ROADBOOK_KV?: KVNamespace; SHARE_ALIASES?: DurableObjectNamespace };
  private pending: Promise<unknown> = Promise.resolve();

  constructor(state: DurableObjectState, env: { ROADBOOK_KV?: KVNamespace; SHARE_ALIASES?: DurableObjectNamespace } = {}) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request: Request) {
    if (new URL(request.url).pathname === "/access") {
      const kv = this.env.ROADBOOK_KV;
      if (!kv) return new Response(null, { status: 503 });
      // KV I/O can yield to a later object request. Keep grants and revocations
      // ordered until the last access-key write has actually finished.
      const result = this.pending.then(() => mutateShareAccess(request, kv, this.storage, this.env.SHARE_ALIASES));
      this.pending = result.catch(() => {});
      return result;
    }
    if (request.method === "GET") {
      const token = this.storage.kv.get<string>(tokenKey);
      return token === undefined ? new Response(null, { status: 404 }) : new Response(token);
    }
    if (request.method !== "PUT") return new Response(null, { status: 405 });
    const token = await request.text();
    if (!token || token.length > 128) return new Response(null, { status: 400 });
    const accepted = this.storage.transactionSync(() => {
      const existing = this.storage.kv.get<string>(tokenKey);
      if (existing !== undefined) return existing === token;
      this.storage.kv.put(tokenKey, token);
      return true;
    });
    return new Response(null, { status: accepted ? 204 : 409 });
  }
}
