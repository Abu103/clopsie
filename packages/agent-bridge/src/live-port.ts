/**
 * Bridge-side port for the agent-vision live driver skeleton.
 * TDD placeholder: the implementation lands after the offline golden tests fail.
 */

import type { AgentBridge } from "./bridge.js";

export type LivePortActionName =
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

export interface LivePortAction {
  action: LivePortActionName;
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

export interface LivePortActionResult {
  ok: boolean;
  code?: string;
  reason?: string;
  message?: string;
}

export interface LiveDriverPort {
  subscribe(options: { includeScreenshots: boolean; maxFps: number; maxEvents?: number }): Promise<void>;
  unsubscribe?(): Promise<void>;
  onMessage(handler: (message: unknown) => void): () => void;
  act(action: LivePortAction): Promise<LivePortActionResult>;
}

export interface LiveDriverPortOptions {
  device?: string;
  maxEvents?: number;
}

export function createLiveDriverPort(_bridge: AgentBridge, _options: LiveDriverPortOptions = {}): LiveDriverPort {
  throw new Error("createLiveDriverPort is not implemented");
}
