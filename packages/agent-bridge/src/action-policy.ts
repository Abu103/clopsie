/**
 * Shared v1.2 action policy: package and URL validators plus URL summary
 * redaction. Used by both wire validation and Eye action parsing so the rules
 * exist once (docs/contracts/agent-bridge-v1.md, v1.2 additions).
 */

import { BridgeError } from "./errors.js";
import {
  BRIDGE_LAUNCH_PACKAGE_PATTERN,
  BRIDGE_MAX_LAUNCH_PACKAGE_CHARS,
  BRIDGE_MAX_URL_CHARS,
  type BridgeShadeMode,
} from "./protocol.js";

/** Whitespace, C0/C1 control characters, and backslash are never valid in an openUrl value. */
const FORBIDDEN_URL_CHARS = /[\s\\\u0000-\u001f\u007f-\u009f]/u;
const SHADE_MODES = new Set<BridgeShadeMode>(["open", "dismiss"]);

/**
 * Validate a launchApp package: 1-255 chars, at least two dot-separated
 * segments, each starting with an ASCII letter and continuing with letters,
 * digits, or underscore. Returns the value unchanged.
 */
export function validateLaunchPackage(value: unknown, field = "package"): string {
  if (typeof value !== "string") {
    throw new BridgeError("invalid_argument", `${field} must be a string`);
  }
  if (value.length === 0 || value.length > BRIDGE_MAX_LAUNCH_PACKAGE_CHARS) {
    throw new BridgeError(
      "invalid_argument",
      `${field} must be 1-${BRIDGE_MAX_LAUNCH_PACKAGE_CHARS} characters`,
    );
  }
  if (!BRIDGE_LAUNCH_PACKAGE_PATTERN.test(value)) {
    throw new BridgeError(
      "invalid_argument",
      `${field} must be a dotted Android package name such as com.example.app`,
    );
  }
  return value;
}

/**
 * Validate an openUrl value: 1-2048 chars, an absolute http or https URL with a
 * non-empty host, no userinfo, no whitespace, control characters, or backslash,
 * and accepted by the platform URI parser equivalent. The scheme is canonicalized
 * to lower case and the URL is returned in canonical form.
 */
export function validateOpenUrl(value: unknown, field = "url"): string {
  if (typeof value !== "string") {
    throw new BridgeError("invalid_argument", `${field} must be a string`);
  }
  if (value.length === 0 || value.length > BRIDGE_MAX_URL_CHARS) {
    throw new BridgeError("invalid_argument", `${field} must be 1-${BRIDGE_MAX_URL_CHARS} characters`);
  }
  if (FORBIDDEN_URL_CHARS.test(value)) {
    throw new BridgeError(
      "invalid_argument",
      `${field} must not contain whitespace, control characters, or a backslash`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BridgeError("invalid_argument", `${field} must be an absolute http or https URL with a host`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BridgeError("invalid_argument", `${field} must use the http or https scheme`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new BridgeError("invalid_argument", `${field} must not embed credentials`);
  }
  // The URL parser drops an empty userinfo marker (http://@host), so check the
  // raw authority too: any "@" before the path is userinfo syntax.
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(value);
  if (authority !== null && authority[1].includes("@")) {
    throw new BridgeError("invalid_argument", `${field} must not embed credentials`);
  }
  if (parsed.hostname.length === 0) {
    throw new BridgeError("invalid_argument", `${field} must have a non-empty host`);
  }
  return parsed.href;
}

/**
 * Reduce a URL to its origin for logs, timelines, and model context. Path,
 * query, and fragment are dropped because they can carry tokens or personal
 * data. Invalid values never echo back; they return a fixed marker.
 */
export function redactUrlToOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "(invalid URL)";
    return parsed.origin;
  } catch {
    return "(invalid URL)";
  }
}

/** Validate a notificationShade mode (open or dismiss). */
export function validateShadeMode(value: unknown, field = "mode"): BridgeShadeMode {
  if (typeof value !== "string" || !SHADE_MODES.has(value as BridgeShadeMode)) {
    throw new BridgeError("invalid_argument", `${field} must be "open" or "dismiss"`);
  }
  return value as BridgeShadeMode;
}