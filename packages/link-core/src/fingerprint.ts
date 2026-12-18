/** Certificate and SHA-256 fingerprint normalization helpers. */

/**
 * Normalize a SHA-256 fingerprint to canonical lowercase hex without
 * separators. Accepts colon, dash, or whitespace separated input.
 */
export function normalizeFingerprint(value: string): string {
  return value.replace(/[:\s-]/g, "").toLowerCase();
}

export function isValidFingerprint(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return /^[0-9a-f]{64}$/.test(normalizeFingerprint(value));
}

export function fingerprintMatches(a: string, b: string): boolean {
  const left = normalizeFingerprint(a);
  const right = normalizeFingerprint(b);
  if (!/^[0-9a-f]{64}$/.test(left) || !/^[0-9a-f]{64}$/.test(right)) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

export function normalizeSha256(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidSha256(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return /^[0-9a-f]{64}$/.test(normalizeSha256(value));
}
