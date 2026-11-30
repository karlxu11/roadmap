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
};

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
