export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function truncateText(text: string, maxChars: number): string {
  const collapsed = collapseWhitespace(text);
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 1) return collapsed.slice(0, Math.max(0, maxChars));
  return `${collapsed.slice(0, maxChars - 3).trimEnd()}...`;
}

export function normalizeComparableText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function wordsOf(text: string): Set<string> {
  const normalized = normalizeComparableText(text);
  if (normalized.length === 0) return new Set();
  return new Set(normalized.split(" ").filter((word) => word.length > 0));
}

/** Token Jaccard similarity in 0..1. Empty/empty is 1; one empty is 0. */
export function textSimilarity(a: string, b: string): number {
  const aNorm = normalizeComparableText(a);
  const bNorm = normalizeComparableText(b);
  if (aNorm.length === 0 && bNorm.length === 0) return 1;
  if (aNorm.length === 0 || bNorm.length === 0) return 0;
  if (aNorm === bNorm) return 1;
  const aWords = wordsOf(a);
  const bWords = wordsOf(b);
  let intersection = 0;
  for (const word of aWords) {
    if (bWords.has(word)) intersection += 1;
  }
  const union = aWords.size + bWords.size - intersection;
  return union > 0 ? intersection / union : 0;
}

export function estimateTextUnits(text: string): number {
  return Math.ceil(text.length / 4);
}

export function formatClock(tMs: number): string {
  const totalMs = Math.max(0, Math.round(tMs));
  const minutes = Math.floor(totalMs / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const millis = totalMs % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
