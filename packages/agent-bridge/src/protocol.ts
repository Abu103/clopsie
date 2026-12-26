/**
 * Clopsie Agent Bridge v1 protocol constants and message types.
 * Wire contract: docs/contracts/agent-bridge-v1.md.
 */

import type { LinkDevice } from "@clopsie/link-core";

export const BRIDGE_PROTOCOL_VERSION = 1 as const;
export const BRIDGE_DEFAULT_PORT = 47924;
export const BRIDGE_FRAME_JSON = 0x4a; // 'J'
export const BRIDGE_FRAME_HEADER_BYTES = 5;
export const BRIDGE_MAX_FRAME_BYTES = 1024 * 1024;
export const BRIDGE_MAX_JSON_BYTES = BRIDGE_MAX_FRAME_BYTES;

export const BRIDGE_DEFAULT_MAX_EVENTS = 500;
export const BRIDGE_MAX_EVENTS_LIMIT = 5000;
export const BRIDGE_DEFAULT_MAX_FPS = 5;
export const BRIDGE_MAX_FPS_LIMIT = 60;

export const BRIDGE_MAX_NODES = 10_000;
export const BRIDGE_MAX_SCREEN_DIMENSION = 32_768;
export const BRIDGE_MAX_BOUNDS_VALUE = 10_000_000;
export const BRIDGE_MAX_REF_CHARS = 64;
export const BRIDGE_REF_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
export const BRIDGE_MAX_ROLE_CHARS = 128;
export const BRIDGE_MAX_LABEL_CHARS = 4096;
export const BRIDGE_MAX_TEXT_CHARS = 16384;
export const BRIDGE_MAX_FLAGS = 32;
export const BRIDGE_MAX_FLAG_CHARS = 64;
export const BRIDGE_MAX_PACKAGE_CHARS = 256;
/** v1.2 launchApp package field bound (contract: 1-255 chars). */
export const BRIDGE_MAX_LAUNCH_PACKAGE_CHARS = 255;
export const BRIDGE_LAUNCH_PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
/** v1.2 openUrl field bound (contract: 1-2048 chars). */
export const BRIDGE_MAX_URL_CHARS = 2048;
export const BRIDGE_MAX_EVENT_NAME_CHARS = 128;
export const BRIDGE_MAX_EVENT_DETAIL_BYTES = 8 * 1024;
export const BRIDGE_MAX_ACTION_TEXT_BYTES = 16 * 1024;
export const BRIDGE_MAX_ACTION_COORDINATE = 1_000_000;
export const BRIDGE_MAX_DURATION_MS = 60_000;
export const BRIDGE_MAX_ERROR_MESSAGE_CHARS = 1024;
export const BRIDGE_MAX_ERROR_CODE_CHARS = 64;
export const BRIDGE_MAX_NONCE_CHARS = 128;
export const BRIDGE_MAX_ID_CHARS = 128;
export const BRIDGE_MAX_SCREENSHOT_BYTES = 1024 * 1024;

export const BRIDGE_BASE_CAPABILITIES = [
  "snapshot",
  "diff",
  "events",
  "screenshot",
  "actions",
] as const;

/** v1.1 capability strings. The phone advertises scroll/focus actions it accepts; the PC advertises the fields it can receive. */
export const BRIDGE_V1_1_CAPABILITIES = [
  "scroll",
  "focus",
  "capture-id",
  "node-package",
  "snapshot-truncated",
  "action-error-code",
] as const;

/** v1.2 capabilities. The phone advertises the new actions it accepts; the PC advertises none of them. */
export const BRIDGE_V1_2_CAPABILITIES = [
  "launch-app",
  "open-url",
  "notification-shade",
  "ime-action",
] as const;

/** v1.1 receive capabilities advertised by the PC hello (and gated by the phone hello). */
export const BRIDGE_V1_1_RECEIVE_CAPABILITIES = [
  "capture-id",
  "node-package",
  "snapshot-truncated",
  "action-error-code",
] as const;

/** Base v1 capabilities for a plain v1 peer (mock phone default). */
export const BRIDGE_DEFAULT_CAPABILITIES = [...BRIDGE_BASE_CAPABILITIES] as const;

/** Default PC hello capabilities: base v1 plus the v1.1 fields this PC can receive. */
export const BRIDGE_PC_DEFAULT_CAPABILITIES = [
  ...BRIDGE_BASE_CAPABILITIES,
  ...BRIDGE_V1_1_RECEIVE_CAPABILITIES,
] as const;

/** Every capability known to this build, used only for structural frame validation. */
export const BRIDGE_ALL_CAPABILITIES = [
  ...BRIDGE_BASE_CAPABILITIES,
  ...BRIDGE_V1_1_CAPABILITIES,
  ...BRIDGE_V1_2_CAPABILITIES,
] as const;

export const BRIDGE_ACTION_ERROR_CODES = [
  "stale_ref",
  "password_refused",
  "secure_window",
  "own_app_refused",
  "locked",
  "busy",
  "failed",
  // v1.2 action codes.
  "app_not_found",
  "not_launchable",
  "invalid_url",
  "no_handler",
  "no_ime_target",
  "unsupported",
  "foreground_unknown",
] as const;

export type BridgeActionErrorCode = (typeof BRIDGE_ACTION_ERROR_CODES)[number];

export function normalizeBridgeActionErrorCode(value: string): BridgeActionErrorCode {
  return (BRIDGE_ACTION_ERROR_CODES as readonly string[]).includes(value)
    ? (value as BridgeActionErrorCode)
    : "failed";
}

export type BridgeDevice = LinkDevice;

export interface BridgeHelloMessage {
  type: "hello";
  protocol: typeof BRIDGE_PROTOCOL_VERSION;
  device: BridgeDevice;
  capabilities: string[];
}

export interface BridgeSubscribeMessage {
  type: "subscribe";
  includeScreenshots: boolean;
  maxFps: number;
  maxEvents: number;
}

export interface BridgeScreen {
  width: number;
  height: number;
}

export interface BridgeNode {
  ref: string;
  role: string;
  flags: string[];
  bounds: [number, number, number, number];
  label?: string;
  parent?: string;
  text?: string;
  /** Owning window package (v1.1, gated by node-package). */
  package?: string;
}

export interface BridgeSnapshotDiff {
  /** Sequence of the previous snapshot this diff applies to. */
  baseSeq: number;
  /** Refs removed from the previous tree before upserts are applied. */
  removed: string[];
}

export interface BridgeSnapshotMessage {
  type: "snapshot";
  seq: number;
  timestamp: number;
  package: string;
  screen: BridgeScreen;
  /**
   * Full tree when diff is absent. When diff is present, nodes contains the
   * upserted (new or changed) nodes and diff.removed lists deleted refs.
   */
  nodes: BridgeNode[];
  diff?: BridgeSnapshotDiff;
  /** True when the phone node cap dropped nodes (v1.1, gated by snapshot-truncated). */
  truncated?: boolean;
}

export type BridgeJsonValue =
  | string
  | number
  | boolean
  | null
  | BridgeJsonValue[]
  | { [key: string]: BridgeJsonValue };

export interface BridgeEventMessage {
  type: "event";
  seq: number;
  timestamp: number;
  event: string;
  package: string;
  detail?: BridgeJsonValue;
}

export interface BridgeScreenshotMessage {
  type: "screenshot";
  seq: number;
  timestamp: number;
  format: "jpeg";
  width: number;
  height: number;
  data: string;
  /** Echoes capture.id for a capture response (v1.1, gated by capture-id). */
  captureId?: string;
}

export interface BridgeCaptureMessage {
  type: "capture";
  id: string;
}

export type BridgeActionName =
  | "tap"
  | "longPress"
  | "swipe"
  | "type"
  | "scroll"
  | "focus"
  | "back"
  | "home"
  | "recents"
  | "launchApp"
  | "openUrl"
  | "notificationShade"
  | "imeAction";

export type BridgeScrollDirection = "forward" | "backward" | "left" | "right";

/** v1.2 notificationShade modes: open or close the shade; the action never reads notifications. */
export type BridgeShadeMode = "open" | "dismiss";

const ACTION_CAPABILITIES: Readonly<Partial<Record<BridgeActionName, string>>> = {
  scroll: "scroll",
  focus: "focus",
  launchApp: "launch-app",
  openUrl: "open-url",
  notificationShade: "notification-shade",
  imeAction: "ime-action",
};

/** Phone capability an action requires, or null for base v1 actions. */
export function bridgeActionCapability(action: BridgeActionName): string | null {
  return ACTION_CAPABILITIES[action] ?? null;
}

/** True for the four capability-gated v1.2 actions. */
export function isBridgeV12Action(action: BridgeActionName): boolean {
  return (
    action === "launchApp" ||
    action === "openUrl" ||
    action === "notificationShade" ||
    action === "imeAction"
  );
}

/**
 * Wire action message. For tap/longPress x and y are pixel coordinates; for
 * swipe x and y are [from, to] coordinate pairs ([x1, x2] and [y1, y2]).
 * For scroll, direction is required and the target is ref xor x/y anchor
 * (both optional; absent targets the focused scrollable node). Focus requires
 * ref only. v1.2: launchApp requires package, openUrl requires url, and
 * notificationShade requires mode.
 */
export interface BridgeActionMessage {
  type: "action";
  id: string;
  action: BridgeActionName;
  ref?: string;
  x?: number | [number, number];
  y?: number | [number, number];
  text?: string;
  durationMs?: number;
  direction?: BridgeScrollDirection;
  /** v1.2 launchApp target package (MAIN/LAUNCHER only, own package refused). */
  package?: string;
  /** v1.2 openUrl target: absolute http/https URL, no credentials. */
  url?: string;
  /** v1.2 notificationShade mode. */
  mode?: BridgeShadeMode;
}

export interface BridgeActionResultMessage {
  type: "action.result";
  id: string;
  ok: boolean;
  error?: string;
  /** Machine-readable failure reason (v1.1, gated by action-error-code; unknown values normalize to failed). */
  code?: BridgeActionErrorCode;
  /** Phone-reported execution duration (v1.1, gated by action-error-code). */
  elapsedMs?: number;
}

export interface BridgePingMessage {
  type: "ping";
  nonce: string;
}

export interface BridgePongMessage {
  type: "pong";
  nonce: string;
}

export interface BridgeErrorMessage {
  type: "error";
  code: string;
  message: string;
}

export type BridgeMessage =
  | BridgeHelloMessage
  | BridgeSubscribeMessage
  | BridgeSnapshotMessage
  | BridgeEventMessage
  | BridgeScreenshotMessage
  | BridgeCaptureMessage
  | BridgeActionMessage
  | BridgeActionResultMessage
  | BridgePingMessage
  | BridgePongMessage
  | BridgeErrorMessage;

export interface BridgeResolvedSnapshot {
  seq: number;
  timestamp: number;
  package: string;
  screen: BridgeScreen;
  nodes: BridgeNode[];
  truncated?: boolean;
}

export interface BridgeActionResult {
  ok: true;
  id: string;
  action: BridgeActionName;
  elapsedMs: number;
}

export interface BridgeWaitResult {
  changed: boolean;
  timedOut: boolean;
  sinceSeq: number;
  latestSeq: number;
  latestChangeSeq: number;
  snapshot: BridgeResolvedSnapshot | null;
  events: BridgeEventMessage[];
}
