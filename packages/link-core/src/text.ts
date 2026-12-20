/** Display-safe text for peer-supplied values printed to terminals or agent output. */

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** True when the string contains C0/C1 control characters (NUL, ESC, CR, LF, DEL, ...). */
export function hasControlChars(value: string): boolean {
  return CONTROL_CHARS.test(value);
}

/**
 * Replace C0/C1 control characters in peer-supplied text with spaces, collapse
 * whitespace runs, trim, and bound the result. Discovery and pairing values end
 * up in terminal output, log lines, and MCP text blocks, so an ESC sequence from
 * a hostile peer must never reach the display, and an oversized value must not
 * flood it.
 */
export function sanitizeDisplayText(value: string, maxLength = 128): string {
  if (typeof value !== "string") return "";
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : 128;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return "";
  if (cleaned.length <= limit) return cleaned;
  if (limit <= 3) return cleaned.slice(0, limit);
  return `${cleaned.slice(0, limit - 3).trimEnd()}...`;
}
