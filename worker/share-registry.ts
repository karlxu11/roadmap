const objectUrl = "https://alias.internal/";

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

// Alias names cannot contain a colon. Each token has its own object for the
// operations that change access or the roadbook bound to that lifetime.
export function changeShareAccess(namespace: DurableObjectNamespace, token: string, method: "POST" | "PUT" | "DELETE", body: object) {
  const stub = namespace.get(namespace.idFromName("access:" + token));
  return stub.fetch(objectUrl + "access", { method, body: JSON.stringify(body) });
}
