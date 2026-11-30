// Allow room within the 16 KB Workers URL limit, including the site URL.
const MAX_INLINE_URL_BYTES = 16_000;

export function inlineShareUrl(pageUrl: string, snapshot: unknown): string | null {
  const url = new URL(pageUrl);
  url.hash = "";
  url.search = "?share=";
  const data = new TextEncoder().encode(JSON.stringify(snapshot));
  const encodedLength = Math.ceil(data.length * 4 / 3);
  if (url.href.length + encodedLength > MAX_INLINE_URL_BYTES) return null;
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return url.href + btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

type SharePublication =
  | { status: "created"; token: string; alias?: string }
  | { status: "alias_taken" | "invalid_alias" | "storage_unconfigured" | "unavailable" };

export async function publishShare(snapshot: unknown, alias: string): Promise<SharePublication> {
  try {
    const response = await fetch("/api/shares", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ snapshot, alias }),
    });
    const payload = await response.json() as { token?: unknown; alias?: unknown; error?: unknown } | null;
    if (response.ok && typeof payload?.token === "string" && payload.token) {
      return { status: "created", token: payload.token, alias: typeof payload.alias === "string" ? payload.alias : undefined };
    }
    if (response.status === 503 && payload?.error === "storage_unconfigured") return { status: "storage_unconfigured" };
    if (response.status === 409 && payload?.error === "alias_taken") return { status: "alias_taken" };
    if (response.status === 400 && payload?.error === "invalid_alias") return { status: "invalid_alias" };
  } catch {
    // A failed publish may be temporary. Keep the draft and allow a retry.
  }
  return { status: "unavailable" };
}
