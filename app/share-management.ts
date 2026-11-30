export type ShareLink = {
  token?: string;
  alias?: string;
  url: string;
  roadbookId: string;
  roadbookTitle: string;
  createdAt: string;
  expiresAt: string;
  permanent?: boolean;
  unavailable?: boolean;
  storage: "cloud" | "browser";
  renewalConfirmedAt?: number;
  renewal?: { at: number; duration: RenewalDuration };
};

export const renewalDurations = { "30d": "30 天", "3m": "3 个月", "6m": "6 个月", "1y": "1 年" } as const;
export type RenewalDuration = keyof typeof renewalDurations;
export type CloudShareLink = Omit<ShareLink, "url" | "storage" | "renewalConfirmedAt"> & { token: string };

export function shareAvailability(link: ShareLink, now: number) {
  // Inline links carry the snapshot in their URL, including older links that
  // were cached locally with a nominal 30-day expiry.
  if (link.storage === "browser") return "available";
  if (!link.permanent && Date.parse(link.expiresAt) <= now) return "expired";
  return link.unavailable ? "unavailable" : "available";
}

export function shareManagementRows(links: ShareLink[], roadbooks: { id: string }[], now = Date.now()) {
  const editableIds = new Set(roadbooks.map((roadbook) => roadbook.id));
  const rows = links.map((link) => ({ link, availability: shareAvailability(link, now) }));
  const activeCounts = new Map<string, number>();
  for (const { link, availability } of rows) {
    if (availability === "available") {
      activeCounts.set(link.roadbookId, (activeCounts.get(link.roadbookId) ?? 0) + 1);
    }
  }
  return rows.map(({ link, availability }) => {
    const hasSource = editableIds.has(link.roadbookId);
    const needsImport = availability === "available" && (!hasSource || activeCounts.get(link.roadbookId) !== 1);
    return { link, availability, hasSource, needsImport };
  });
}

export function mergeShareHistory(cloud: ShareLink[], cached: ShareLink[], now = Date.now()): ShareLink[] {
  const cachedByToken = new Map(cached.filter((link) => link.storage === "cloud").map((link) => [link.token, link]));
  const links = cloud.map((link) => {
    const previous = cachedByToken.get(link.token);
    // A different KV edge can still list the expired receipt just after a renewal.
    if (previous?.renewalConfirmedAt && now - previous.renewalConfirmedAt < 60_000
      && shareAvailability(previous, now) === "available" && shareAvailability(link, now) !== "available") return previous;
    return link;
  });
  const cloudTokens = new Set(cloud.map((link) => link.token));
  return [...links, ...cached.filter((link) => link.storage === "browser" && !cloudTokens.has(link.token))];
}
