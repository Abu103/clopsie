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

export const BRIDGE_DEFAULT_CAPABILITIES = [
  "snapshot",
  "diff",
  "events",
  "screenshot",
  "actions",
] as const;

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
}

export interface BridgeCaptureMessage {
  type: "capture";
  id: string;
}

export type BridgeActionName = "tap" | "longPress" | "swipe" | "type" | "back" | "home" | "recents";

/**
 * Wire action message. For tap/longPress x and y are pixel coordinates; for
 * swipe x and y are [from, to] coordinate pairs ([x1, x2] and [y1, y2]).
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
}

export interface BridgeActionResultMessage {
  type: "action.result";
  id: string;
  ok: boolean;
  error?: string;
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
