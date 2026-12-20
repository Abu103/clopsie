/** Eye action argument validation, target resolution, and safe action summaries. */

import { redactUrlToOrigin, validateLaunchPackage, validateOpenUrl, validateShadeMode } from "./action-policy.js";
import { BridgeError } from "./errors.js";
import {
  EYE_ACT_MAX_QUIET_MS,
  EYE_ACT_MAX_SETTLE_TIMEOUT_MS,
  EYE_ACT_MIN_SETTLE_TIMEOUT_MS,
  type EyeActAction,
  type EyeActInput,
} from "./eye-types.js";
import {
  BRIDGE_MAX_ACTION_COORDINATE,
  BRIDGE_MAX_ACTION_TEXT_BYTES,
  BRIDGE_MAX_DURATION_MS,
  BRIDGE_REF_PATTERN,
  type BridgeActionMessage,
  type BridgeScrollDirection,
  type BridgeShadeMode,
} from "./protocol.js";
import type { BridgeActionInput } from "./session.js";

const ACTION_NAMES = new Set<EyeActAction>([
  "tap",
  "longPress",
  "swipe",
  "type",
  "scroll",
  "focus",
  "back",
  "home",
  "recents",
  "launchApp",
  "openUrl",
  "notificationShade",
  "imeAction",
]);
const SCROLL_DIRECTIONS = new Set<BridgeScrollDirection>(["forward", "backward", "left", "right"]);
const INPUT_KEYS = new Set([
  "action",
  "ref",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "text",
  "durationMs",
  "direction",
  "package",
  "url",
  "mode",
  "settleTimeoutMs",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coordinate(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > BRIDGE_MAX_ACTION_COORDINATE
  ) {
    throw new BridgeError(
      "invalid_argument",
      `${field} must be an integer between 0 and ${BRIDGE_MAX_ACTION_COORDINATE}`,
    );
  }
  return value;
}

function duration(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > BRIDGE_MAX_DURATION_MS) {
    throw new BridgeError("invalid_argument", `${field} must be an integer between 1 and ${BRIDGE_MAX_DURATION_MS}`);
  }
  return value;
}

export function parseEyeActInput(
  raw: unknown,
  options: { ignoreKeys?: readonly string[] } = {},
): EyeActInput {
  if (!isRecord(raw)) {
    throw new BridgeError("invalid_argument", "eye_act arguments must be an object");
  }
  const ignored = new Set(options.ignoreKeys ?? []);
  for (const key of Object.keys(raw)) {
    if (!INPUT_KEYS.has(key) && !ignored.has(key)) {
      throw new BridgeError("invalid_argument", `unknown argument "${key}" for eye_act`);
    }
  }
  if (typeof raw.action !== "string" || !ACTION_NAMES.has(raw.action as EyeActAction)) {
    throw new BridgeError(
      "invalid_argument",
      'action must be "tap", "longPress", "swipe", "type", "scroll", "focus", "back", "home", "recents", "launchApp", "openUrl", "notificationShade", or "imeAction"',
    );
  }
  const action = raw.action as EyeActAction;
  const input: EyeActInput = { action };

  if (raw.settleTimeoutMs !== undefined) {
    if (
      typeof raw.settleTimeoutMs !== "number" ||
      !Number.isSafeInteger(raw.settleTimeoutMs) ||
      raw.settleTimeoutMs < EYE_ACT_MIN_SETTLE_TIMEOUT_MS ||
      raw.settleTimeoutMs > EYE_ACT_MAX_SETTLE_TIMEOUT_MS
    ) {
      throw new BridgeError(
        "invalid_argument",
        `settleTimeoutMs must be an integer between ${EYE_ACT_MIN_SETTLE_TIMEOUT_MS} and ${EYE_ACT_MAX_SETTLE_TIMEOUT_MS}`,
      );
    }
    input.settleTimeoutMs = raw.settleTimeoutMs;
  }

  const hasRef = raw.ref !== undefined;
  const hasX = raw.x !== undefined;
  const hasY = raw.y !== undefined;
  const hasText = raw.text !== undefined;
  const hasDuration = raw.durationMs !== undefined;
  const hasDirection = raw.direction !== undefined;
  const swipeKeys = raw.x1 !== undefined || raw.y1 !== undefined || raw.x2 !== undefined || raw.y2 !== undefined;
  const hasPackage = raw.package !== undefined;
  const hasUrl = raw.url !== undefined;
  const hasMode = raw.mode !== undefined;
  const hasTargetFields = hasRef || hasX || hasY || hasText || hasDuration || hasDirection || swipeKeys;

  // package, url, and mode belong only to their own action; never accept a
  // cross-action field on a legacy action.
  if (hasPackage && action !== "launchApp") {
    throw new BridgeError("invalid_argument", `${action} does not accept package`);
  }
  if (hasUrl && action !== "openUrl") {
    throw new BridgeError("invalid_argument", `${action} does not accept url`);
  }
  if (hasMode && action !== "notificationShade") {
    throw new BridgeError("invalid_argument", `${action} does not accept mode`);
  }

  if (action === "launchApp") {
    if (hasTargetFields || hasUrl || hasMode) {
      throw new BridgeError("invalid_argument", "launchApp accepts package and settleTimeoutMs only");
    }
    input.package = validateLaunchPackage(raw.package);
    return input;
  }

  if (action === "openUrl") {
    if (hasTargetFields || hasPackage || hasMode) {
      throw new BridgeError("invalid_argument", "openUrl accepts url and settleTimeoutMs only");
    }
    input.url = validateOpenUrl(raw.url);
    return input;
  }

  if (action === "notificationShade") {
    if (hasTargetFields || hasPackage || hasUrl) {
      throw new BridgeError("invalid_argument", "notificationShade accepts mode and settleTimeoutMs only");
    }
    input.mode = validateShadeMode(raw.mode);
    return input;
  }

  if (action === "imeAction") {
    if (hasTargetFields || hasPackage || hasUrl || hasMode) {
      throw new BridgeError(
        "invalid_argument",
        "imeAction does not accept ref, coordinates, text, direction, durationMs, package, url, or mode",
      );
    }
    return input;
  }

  if (action === "tap" || action === "longPress") {
    if (hasText || swipeKeys || hasDirection) {
      throw new BridgeError(
        "invalid_argument",
        `${action} accepts ref or x and y, not text, direction, or swipe coordinates`,
      );
    }
    if (hasRef && (hasX || hasY)) {
      throw new BridgeError("invalid_argument", `${action} accepts ref or x and y, not both`);
    }
    if (!hasRef && !(hasX && hasY)) {
      throw new BridgeError("invalid_argument", `${action} requires ref or both x and y`);
    }
    if (hasRef) {
      if (typeof raw.ref !== "string" || raw.ref.length > 64 || !BRIDGE_REF_PATTERN.test(raw.ref)) {
        throw new BridgeError("invalid_argument", `ref must match ${BRIDGE_REF_PATTERN}`);
      }
      input.ref = raw.ref;
    } else {
      input.x = coordinate(raw.x, "x");
      input.y = coordinate(raw.y, "y");
    }
    if (action === "longPress") {
      input.durationMs = hasDuration ? duration(raw.durationMs, "durationMs") : 500;
    } else if (hasDuration) {
      throw new BridgeError("invalid_argument", "tap does not accept durationMs; use longPress");
    }
    return input;
  }

  if (action === "swipe") {
    if (hasRef || hasX || hasY || hasText || hasDirection) {
      throw new BridgeError("invalid_argument", "swipe accepts x1, y1, x2, y2 and optional durationMs only");
    }
    if (!(raw.x1 !== undefined && raw.y1 !== undefined && raw.x2 !== undefined && raw.y2 !== undefined)) {
      throw new BridgeError("invalid_argument", "swipe requires x1, y1, x2, and y2");
    }
    input.x1 = coordinate(raw.x1, "x1");
    input.y1 = coordinate(raw.y1, "y1");
    input.x2 = coordinate(raw.x2, "x2");
    input.y2 = coordinate(raw.y2, "y2");
    input.durationMs = hasDuration ? duration(raw.durationMs, "durationMs") : 300;
    return input;
  }

  if (action === "type") {
    if (hasX || hasY || swipeKeys || hasDuration || hasDirection) {
      throw new BridgeError("invalid_argument", "type accepts text and optional ref only");
    }
    if (typeof raw.text !== "string") {
      throw new BridgeError("invalid_argument", "type action requires text");
    }
    if (Buffer.byteLength(raw.text, "utf8") > BRIDGE_MAX_ACTION_TEXT_BYTES) {
      throw new BridgeError(
        "invalid_argument",
        `text exceeds ${BRIDGE_MAX_ACTION_TEXT_BYTES} bytes UTF-8`,
      );
    }
    input.text = raw.text;
    if (hasRef) {
      if (typeof raw.ref !== "string" || raw.ref.length > 64 || !BRIDGE_REF_PATTERN.test(raw.ref)) {
        throw new BridgeError("invalid_argument", `ref must match ${BRIDGE_REF_PATTERN}`);
      }
      input.ref = raw.ref;
    }
    return input;
  }

  if (action === "scroll") {
    if (hasText || hasDuration || swipeKeys) {
      throw new BridgeError(
        "invalid_argument",
        "scroll accepts direction and optional ref or x,y anchor only",
      );
    }
    if (typeof raw.direction !== "string" || !SCROLL_DIRECTIONS.has(raw.direction as BridgeScrollDirection)) {
      throw new BridgeError(
        "invalid_argument",
        "scroll requires direction: forward, backward, left, or right",
      );
    }
    if (hasRef && (hasX || hasY)) {
      throw new BridgeError("invalid_argument", "scroll accepts ref or x and y anchor, not both");
    }
    if (hasX !== hasY) {
      throw new BridgeError("invalid_argument", "scroll requires both x and y for an anchor");
    }
    input.direction = raw.direction as BridgeScrollDirection;
    if (hasRef) {
      if (typeof raw.ref !== "string" || raw.ref.length > 64 || !BRIDGE_REF_PATTERN.test(raw.ref)) {
        throw new BridgeError("invalid_argument", `ref must match ${BRIDGE_REF_PATTERN}`);
      }
      input.ref = raw.ref;
    } else if (hasX && hasY) {
      input.x = coordinate(raw.x, "x");
      input.y = coordinate(raw.y, "y");
    }
    return input;
  }

  if (action === "focus") {
    if (hasX || hasY || swipeKeys || hasText || hasDuration || hasDirection) {
      throw new BridgeError("invalid_argument", "focus accepts ref only");
    }
    if (!hasRef) {
      throw new BridgeError("invalid_argument", "focus requires ref");
    }
    if (typeof raw.ref !== "string" || raw.ref.length > 64 || !BRIDGE_REF_PATTERN.test(raw.ref)) {
      throw new BridgeError("invalid_argument", `ref must match ${BRIDGE_REF_PATTERN}`);
    }
    input.ref = raw.ref;
    return input;
  }

  // back, home, recents
  if (hasRef || hasX || hasY || hasText || hasDuration || hasDirection || swipeKeys) {
    throw new BridgeError(
      "invalid_argument",
      `${action} does not accept ref, coordinates, text, direction, or durationMs`,
    );
  }
  return input;
}

/** Convert a validated Eye action to the session action input, resolving refs to current wire refs. */
export function buildBridgeActionInput(
  input: EyeActInput,
  resolveRef: (ref: string) => string,
): BridgeActionInput {
  if (input.action === "launchApp") {
    return { action: "launchApp", package: input.package as string };
  }
  if (input.action === "openUrl") {
    return { action: "openUrl", url: input.url as string };
  }
  if (input.action === "notificationShade") {
    return { action: "notificationShade", mode: input.mode as BridgeShadeMode };
  }
  if (input.action === "imeAction") {
    return { action: "imeAction" };
  }
  if (input.action === "tap" || input.action === "longPress") {
    if (input.ref !== undefined) {
      return {
        action: input.action,
        ref: resolveRef(input.ref),
        ...(input.durationMs !== undefined && input.action === "longPress" ? { durationMs: input.durationMs } : {}),
      };
    }
    return {
      action: input.action,
      x: input.x as number,
      y: input.y as number,
      ...(input.durationMs !== undefined && input.action === "longPress" ? { durationMs: input.durationMs } : {}),
    };
  }
  if (input.action === "swipe") {
    return {
      action: "swipe",
      x: [input.x1 as number, input.x2 as number],
      y: [input.y1 as number, input.y2 as number],
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    };
  }
  if (input.action === "type") {
    return {
      action: "type",
      text: input.text as string,
      ...(input.ref !== undefined ? { ref: resolveRef(input.ref) } : {}),
    };
  }
  if (input.action === "scroll") {
    return {
      action: "scroll",
      direction: input.direction as BridgeScrollDirection,
      ...(input.ref !== undefined ? { ref: resolveRef(input.ref) } : {}),
      ...(input.x !== undefined && input.y !== undefined ? { x: input.x, y: input.y } : {}),
    };
  }
  if (input.action === "focus") {
    return { action: "focus", ref: resolveRef(input.ref as string) };
  }
  return { action: input.action };
}

function describeTarget(input: EyeActInput, resolved?: { stableRef?: string; phoneRef?: string }): string {
  if (input.ref !== undefined) {
    if (resolved?.stableRef !== undefined && resolved.stableRef !== input.ref) {
      return `${resolved.stableRef} (${input.ref})`;
    }
    if (resolved?.stableRef !== undefined && resolved.phoneRef !== undefined && resolved.stableRef !== resolved.phoneRef) {
      return `${resolved.stableRef} (phone ${resolved.phoneRef})`;
    }
    return input.ref;
  }
  if (input.action === "swipe") {
    return `(${input.x1},${input.y1})->(${input.x2},${input.y2})`;
  }
  if (input.action === "scroll" && input.x === undefined) return "focused node";
  return `at ${input.x ?? 0},${input.y ?? 0}`;
}

/** Safe timeline summary; typed text content is never recorded. */
export function summarizeEyeActInput(
  input: EyeActInput,
  resolved?: { stableRef?: string; phoneRef?: string },
): string {
  if (input.action === "launchApp") return `launchApp ${input.package ?? "(missing package)"}`;
  if (input.action === "openUrl") {
    return `openUrl ${redactUrlToOrigin(input.url ?? "")} (path/query redacted)`;
  }
  if (input.action === "notificationShade") {
    return `notificationShade ${input.mode ?? "open"}`;
  }
  if (input.action === "imeAction") return "imeAction";
  if (input.action === "tap") return `tap ${describeTarget(input, resolved)}`;
  if (input.action === "longPress") {
    return `longPress ${describeTarget(input, resolved)} for ${input.durationMs ?? 500} ms`;
  }
  if (input.action === "swipe") {
    return `swipe ${describeTarget(input, resolved)} in ${input.durationMs ?? 300} ms`;
  }
  if (input.action === "type") {
    const chars = Buffer.byteLength(input.text ?? "", "utf8");
    const target = input.ref !== undefined ? ` into ${describeTarget(input, resolved)}` : "";
    return `type ${chars} byte(s)${target} (text redacted)`;
  }
  if (input.action === "scroll") {
    return `scroll ${input.direction ?? "forward"} ${describeTarget(input, resolved)}`;
  }
  if (input.action === "focus") {
    return `focus ${describeTarget(input, resolved)}`;
  }
  return input.action;
}

/** Safe timeline summary for actions sent through the existing bridge tools. */
export function summarizeBridgeActionInput(input: BridgeActionInput): string {
  if (input.action === "launchApp") return `launchApp ${input.package ?? "(missing package)"}`;
  if (input.action === "openUrl") {
    return `openUrl ${redactUrlToOrigin(input.url ?? "")} (path/query redacted)`;
  }
  if (input.action === "notificationShade") {
    return `notificationShade ${input.mode ?? "open"}`;
  }
  if (input.action === "imeAction") return "imeAction";
  if (input.action === "tap" || input.action === "longPress") {
    const target =
      input.ref !== undefined
        ? input.ref
        : `at ${typeof input.x === "number" ? input.x : 0},${typeof input.y === "number" ? input.y : 0}`;
    if (input.action === "longPress") {
      return `longPress ${target} for ${input.durationMs ?? 500} ms`;
    }
    return `tap ${target}`;
  }
  if (input.action === "swipe") {
    const xs = Array.isArray(input.x) ? input.x : [0, 0];
    const ys = Array.isArray(input.y) ? input.y : [0, 0];
    return `swipe (${xs[0]},${ys[0]})->(${xs[1]},${ys[1]}) in ${input.durationMs ?? 300} ms`;
  }
  if (input.action === "type") {
    const chars = Buffer.byteLength(input.text ?? "", "utf8");
    const target = input.ref !== undefined ? ` into ${input.ref}` : "";
    return `type ${chars} byte(s)${target} (text redacted)`;
  }
  if (input.action === "scroll") {
    const target =
      input.ref !== undefined
        ? input.ref
        : typeof input.x === "number" && typeof input.y === "number"
          ? `at ${input.x},${input.y}`
          : "focused node";
    return `scroll ${input.direction ?? "forward"} ${target}`;
  }
  if (input.action === "focus") {
    return `focus ${input.ref ?? "node"}`;
  }
  return input.action;
}

export function actionMessageToInput(message: BridgeActionMessage): BridgeActionInput {
  const input: BridgeActionInput = { action: message.action };
  if (message.ref !== undefined) input.ref = message.ref;
  if (message.x !== undefined) input.x = message.x;
  if (message.y !== undefined) input.y = message.y;
  if (message.text !== undefined) input.text = message.text;
  if (message.durationMs !== undefined) input.durationMs = message.durationMs;
  if (message.direction !== undefined) input.direction = message.direction;
  if (message.package !== undefined) input.package = message.package;
  if (message.url !== undefined) input.url = message.url;
  if (message.mode !== undefined) input.mode = message.mode;
  return input;
}

export const EYE_ACT_LIMITS = {
  minSettleTimeoutMs: EYE_ACT_MIN_SETTLE_TIMEOUT_MS,
  maxSettleTimeoutMs: EYE_ACT_MAX_SETTLE_TIMEOUT_MS,
  minQuietMs: 5,
  maxQuietMs: EYE_ACT_MAX_QUIET_MS,
} as const;
