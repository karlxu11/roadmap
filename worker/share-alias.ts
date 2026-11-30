const objectUrl = "https://alias.internal/";
const tokenKey = "token";

// Each normalized alias addresses one SQLite-backed Durable Object. There is
// deliberately no release operation: a previously issued URL stays reserved.
export class ShareAlias {
  private storage: DurableObjectStorage;

  constructor(state: DurableObjectState) {
    this.storage = state.storage;
  }

  async fetch(request: Request) {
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

export async function lookupShareAlias(namespace: DurableObjectNamespace, alias: string): Promise<string | null> {
  const stub = namespace.get(namespace.idFromName(alias));
  const response = await stub.fetch(objectUrl);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("Share alias lookup failed");
  return response.text();
}

export async function claimShareAlias(namespace: DurableObjectNamespace, alias: string, token: string): Promise<boolean> {
  const stub = namespace.get(namespace.idFromName(alias));
  const response = await stub.fetch(objectUrl, { method: "PUT", body: token });
  if (response.status === 409) return false;
  if (response.status !== 204) throw new Error("Share alias registration failed");
  return true;
}
