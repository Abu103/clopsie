/** Types, limits, and result shapes for the Eye v1 layer over Agent Bridge. */

import type { LinkDevice } from "@clopsie/link-core";
import type {
  BridgeActionName,
  BridgeEventMessage,
  BridgeScreen,
  BridgeScrollDirection,
  BridgeShadeMode,
} from "./protocol.js";

export const EYE_EVENT_LOG_WINDOW_MS = 5 * 60_000;
export const EYE_EVENT_LOG_MAX_ENTRIES = 5000;
export const EYE_FRAME_RING_WINDOW_MS = 60_000;
export const EYE_FRAME_RING_MAX_FRAMES = 600;
export const EYE_FRAME_RING_MAX_BYTES = 24 * 1024 * 1024;
export const EYE_OCR_CACHE_MAX_ENTRIES = 256;
export const EYE_OCR_MAX_BLOCKS = 64;
export const EYE_OCR_MAX_TEXT_CHARS = 4096;
export const EYE_STATE_MAX_INTERACTIVE = 300;
export const EYE_STATE_MAX_VISIBLE_TEXT = 200;
export const EYE_STATE_MAX_LABEL_CHARS = 512;
export const EYE_STATE_MAX_TEXT_CHARS = 1024;
export const EYE_WATCH_DEFAULT_TIMEOUT_MS = 15_000;
export const EYE_WATCH_MAX_TIMEOUT_MS = 60_000;
export const EYE_ACT_DEFAULT_SETTLE_TIMEOUT_MS = 1000;
export const EYE_ACT_MIN_SETTLE_TIMEOUT_MS = 50;
export const EYE_ACT_MAX_SETTLE_TIMEOUT_MS = 10_000;
export const EYE_ACT_DEFAULT_QUIET_MS = 100;
export const EYE_ACT_MIN_QUIET_MS = 5;
export const EYE_ACT_MAX_QUIET_MS = 500;
export const EYE_CLIP_DEFAULT_SECONDS = 10;
export const EYE_CLIP_MIN_SECONDS = 1;
export const EYE_CLIP_MAX_SECONDS = 60;
export const EYE_CLIP_DEFAULT_MAX_KEYFRAMES = 4;
export const EYE_CLIP_MAX_KEYFRAMES = 16;
export const EYE_CLIP_MAX_KEYFRAME_BYTES = 4 * 1024 * 1024;
export const EYE_TIMELINE_MAX_ENTRIES = 200;
export const EYE_ASK_MAX_QUESTION_CHARS = 2000;
export const EYE_ASK_MAX_ANSWER_CHARS = 4000;
export const EYE_ASK_DEFAULT_TIMEOUT_MS = 5000;
export const EYE_ASK_MIN_TIMEOUT_MS = 100;
export const EYE_ASK_MAX_TIMEOUT_MS = 30_000;
export const EYE_VIDEO_MAX_SECONDS = 60;
export const EYE_VIDEO_MIN_FPS = 1;
export const EYE_VIDEO_MAX_FPS = 10;
export const EYE_VIDEO_DEFAULT_FPS = 5;
export const EYE_VIDEO_MAX_FRAMES = 300;
export const EYE_VIDEO_MAX_BYTES = 32 * 1024 * 1024;
export const EYE_VIDEO_MAX_EMBED_BYTES = 16 * 1024 * 1024;
export const EYE_VIDEO_ENCODE_TIMEOUT_MS = 20_000;

export type EyeBounds = [number, number, number, number];

export interface EyeNodeSummary {
  /** Stable Eye ref, for example e2. Never reused while the daemon runs. */
  ref: string;
  /** Current wire ref from the latest resolved snapshot (for example n2). */
  phoneRef: string;
  role: string;
  label?: string;
  text?: string;
  bounds: EyeBounds;
  flags: string[];
  parentRef?: string;
}

export interface EyeAppInfo {
  package: string;
  title: string | null;
}

export interface EyeOcrRegion {
  text: string;
  bounds: EyeBounds;
  /** SHA-256 of the OCR region geometry and encoded bytes. */
  regionHash: string;
  frameSeq: number | null;
  confidence?: number;
}

export interface EyeFrameMeta {
  seq: number;
  timestamp: number;
  receivedAt: number;
  width: number;
  height: number;
  bytes: number;
  hash: string;
}

export interface EyeState {
  /** Latest phone snapshot/event sequence materialized into this state. */
  seq: number;
  /** Phone timestamp of the latest snapshot/event materialized into this state. */
  timestamp: number;
  /** Monotonic Eye state revision, starting at 1. */
  revision: number;
  /** PC receive time when this revision was materialized. */
  materializedAt: number;
  app: EyeAppInfo;
  screen: BridgeScreen;
  focused: EyeNodeSummary | null;
  visibleText: string[];
  interactive: EyeNodeSummary[];
  ocrText: string[];
  ocrRegions: EyeOcrRegion[];
  frame: EyeFrameMeta | null;
  nodeCount: number;
  /** True when output lists/text were clipped or the phone reported snapshot truncation. */
  truncated: boolean;
}

export interface EyeUpdatedNode {
  ref: string;
  phoneRef: string;
  changes: string[];
  node: EyeNodeSummary;
}

export interface EyeTextDelta {
  added: string[];
  removed: string[];
}

export interface EyeStateDiff {
  baseSeq: number | null;
  seq: number;
  baseRevision: number;
  revision: number;
  timestamp: number;
  changed: boolean;
  appChanged: boolean;
  app: EyeAppInfo;
  screenChanged: boolean;
  screen: BridgeScreen;
  focus: { from: string | null; to: string | null } | null;
  added: EyeNodeSummary[];
  removed: EyeNodeSummary[];
  updated: EyeUpdatedNode[];
  visibleText: EyeTextDelta;
  ocrText: EyeTextDelta;
  events: BridgeEventMessage[];
}

export interface EyeWatchOptions {
  sinceSeq?: number;
  sinceRevision?: number;
  timeoutMs?: number;
}

export interface EyeWatchResult {
  changed: boolean;
  timedOut: boolean;
  sinceSeq: number | null;
  sinceRevision: number | null;
  seq: number;
  revision: number;
  timestamp: number;
  state: EyeState;
  diff: EyeStateDiff | null;
}

export type EyeActAction = BridgeActionName;

export interface EyeActInput {
  action: EyeActAction;
  ref?: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  text?: string;
  durationMs?: number;
  direction?: BridgeScrollDirection;
  settleTimeoutMs?: number;
  /** v1.2 launchApp target package. */
  package?: string;
  /** v1.2 openUrl target (absolute http/https URL). */
  url?: string;
  /** v1.2 notificationShade mode. */
  mode?: BridgeShadeMode;
}

export interface EyeActActionResult {
  ok: true;
  id: string;
  action: EyeActAction;
  elapsedMs: number;
}

export interface EyeActResult {
  action: EyeActActionResult;
  settled: boolean;
  timedOut: boolean;
  changed: boolean;
  baseSeq: number;
  baseRevision: number;
  seq: number;
  revision: number;
  elapsedMs: number;
  actionElapsedMs: number;
  settleMs: number;
  quietMs: number;
  settleTimeoutMs: number;
  diff: EyeStateDiff | null;
  state: EyeState;
}

export type EyeTimelineKind = "event" | "action" | "state" | "ocr" | "frame";

export interface EyeTimelineEntry {
  at: number;
  revision: number | null;
  seq: number | null;
  kind: EyeTimelineKind;
  summary: string;
  event?: string;
  action?: string;
  ref?: string;
}

export interface EyeKeyframe {
  seq: number;
  timestamp: number;
  receivedAt: number;
  width: number;
  height: number;
  bytes: number;
  hash: string;
  ocrText: string[];
  dataBase64?: string;
}

export interface EyeClipOptions {
  seconds?: number;
  maxKeyframes?: number;
  includeFrames?: boolean;
}

export interface EyeClipResult {
  window: { seconds: number; from: number; to: number };
  keyframes: EyeKeyframe[];
  framesInWindow: number;
  totalFramesInRing: number;
  ocr: EyeOcrRegion[];
  ocrText: string[];
  transcript: string[];
  timeline: EyeTimelineEntry[];
  state: EyeState;
  truncated: boolean;
}

export interface EyeVideoOptions {
  seconds?: number;
  fps?: number;
  includeData?: boolean;
}

export interface EyeVideoResult {
  path: string;
  fileName: string;
  bytes: number;
  sha256: string;
  mimeType: "video/mp4";
  width: number;
  height: number;
  durationMs: number;
  frames: number;
  fps: number;
  seconds: number;
  framesInWindow: number;
  truncated: boolean;
  dataBase64?: string;
  dataOmitted?: string;
}

export interface EyeAskOptions {
  timeoutMs?: number;
}

export interface EyeAskResult {
  question: string;
  answer: string;
  provider: string;
  model: string;
  elapsedMs: number;
  seq: number;
  revision: number;
}

export interface EyeStartOptions {
  maxFps?: number;
}

export interface EyeSubscriptionInfo {
  includeScreenshots: boolean;
  maxFps: number;
  maxEvents: number;
}

export interface EyeDaemonStatus {
  running: boolean;
  deviceId: string;
  startedAt: number;
  uptimeMs: number;
  hasState: boolean;
  seq: number;
  revision: number;
  timestamp: number | null;
  settledAt: number | null;
  eventLog: {
    entries: number;
    windowMs: number;
    maxEntries: number;
    evicted: number;
    oldestAt: number | null;
    newestAt: number | null;
  };
  frameRing: {
    frames: number;
    bytes: number;
    windowMs: number;
    maxFrames: number;
    maxBytes: number;
    evicted: number;
    oldestAt: number | null;
    newestAt: number | null;
  };
  ocr: {
    provider: string;
    configured: boolean;
    pending: boolean;
    completed: number;
    failed: number;
    droppedFrames: number;
    lastError: string | null;
    cache: {
      entries: number;
      hits: number;
      misses: number;
      evictions: number;
      coalesced: number;
      maxEntries: number;
    };
  };
  stableRefs: {
    assigned: number;
    current: number;
  };
  ask: { provider: string; model: string };
  video: { encoder: string; outputDir: string };
}

export interface EyeStartResult {
  running: true;
  alreadyRunning: boolean;
  device: LinkDevice;
  fingerprint: string;
  subscription: EyeSubscriptionInfo;
  state: EyeState | null;
  daemon: EyeDaemonStatus;
}

export interface EyeStatusResult {
  running: boolean;
  device: LinkDevice | null;
  fingerprint: string | null;
  daemon: EyeDaemonStatus | null;
  activeDaemons: number;
}

export interface EyeStopItem {
  device: LinkDevice;
  fingerprint: string;
  final: EyeDaemonStatus;
}

export interface EyeStopResult {
  stopped: EyeStopItem[];
  activeDaemons: number;
}

export type EyeStateToolResult = { device: LinkDevice; state: EyeState };
export type EyeWatchToolResult = EyeWatchResult & { device: LinkDevice };
export type EyeActToolResult = EyeActResult & { device: LinkDevice };
export type EyeClipToolResult = EyeClipResult & { device: LinkDevice };
export type EyeVideoToolResult = EyeVideoResult & { device: LinkDevice };
export type EyeAskToolResult = EyeAskResult & { device: LinkDevice };
