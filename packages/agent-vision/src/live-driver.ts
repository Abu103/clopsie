/**
 * PC-side observe-decide-act live driver skeleton.
 * TDD placeholder: the implementation lands after the offline golden tests fail.
 */

import type { AdapterResponse, VisionModelAdapter } from "./adapters.js";
import type { LiveIngestOptions } from "./live-ingest.js";
import type { PipelineOptions } from "./pipeline.js";

export const LIVE_DRIVER_MAX_FPS = 3;

export type LiveDriverActionName =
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

export interface LiveDriverAction {
  action: LiveDriverActionName;
  ref?: string;
  x?: number;
  y?: number;
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  text?: string;
  durationMs?: number;
  direction?: "forward" | "backward" | "left" | "right";
  package?: string;
  url?: string;
  mode?: "open" | "dismiss";
}

export interface LiveDriverActionResult {
  ok: boolean;
  code?: string;
  reason?: string;
  message?: string;
}

export interface LiveDriverBridgePort {
  subscribe(options: { includeScreenshots: boolean; maxFps: number; maxEvents?: number }): Promise<void>;
  unsubscribe?(): Promise<void> | void;
  onMessage(handler: (message: unknown) => void): () => void;
  act(action: LiveDriverAction): Promise<LiveDriverActionResult>;
}

export interface LiveDriverConsent {
  approved: boolean;
  maxDurationMs: number;
  maxActions: number;
  approvedBy?: string;
  scope?: string;
}

export interface LiveDriverClock {
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
}

export type LiveDriverState = "idle" | "running" | "stopped";

export type LiveDriverOutcome =
  | "completed"
  | "stopped"
  | "expired"
  | "refused"
  | "action_budget_exhausted"
  | "error";

export interface LiveDriverRefusal {
  source: "consent" | "adapter" | "bridge" | "policy";
  code: string;
  message: string;
}

export interface LiveDriverResult {
  status: LiveDriverOutcome;
  reason: string;
  steps: number;
  actionsUsed: number;
  elapsedMs: number;
  refusal?: LiveDriverRefusal;
}

export interface LiveDriverStatusSnapshot {
  state: LiveDriverState;
  actionsUsed: number;
  actionsRemaining: number;
  elapsedMs: number;
  result: LiveDriverResult | null;
}

export type ParsedLiveDecision =
  | { kind: "act"; action: LiveDriverAction; reason?: string }
  | { kind: "stop"; reason?: string }
  | { kind: "refuse"; reason: string; code?: string }
  | { kind: "invalid"; message: string };

export type LiveDriverEvent =
  | {
      type: "started";
      maxFps: number;
      maxActions: number;
      maxDurationMs: number;
      approvedBy: string | null;
    }
  | { type: "observation"; frames: number; keyframes: number; a11yEvents: number }
  | { type: "decision"; decision: ParsedLiveDecision }
  | { type: "action"; action: LiveDriverAction }
  | { type: "action_result"; action: LiveDriverAction; ok: true }
  | { type: "stopped"; result: LiveDriverResult };

export interface LiveDriverOptions {
  bridge: LiveDriverBridgePort;
  adapter: VisionModelAdapter;
  consent: LiveDriverConsent;
  maxFps?: number;
  maxEvents?: number;
  prompt?: string;
  ingest?: LiveIngestOptions;
  pipeline?: PipelineOptions;
  clock?: LiveDriverClock;
  onEvent?: (event: LiveDriverEvent) => void;
  signal?: AbortSignal;
}

export class LiveDriver {
  constructor(_options: LiveDriverOptions) {}

  async run(): Promise<LiveDriverResult> {
    throw new Error("LiveDriver.run is not implemented");
  }

  stop(_reason = "stopped"): void {
    throw new Error("LiveDriver.stop is not implemented");
  }

  status(): LiveDriverStatusSnapshot {
    throw new Error("LiveDriver.status is not implemented");
  }
}

export function parseLiveDecision(_response: AdapterResponse): ParsedLiveDecision {
  throw new Error("parseLiveDecision is not implemented");
}
