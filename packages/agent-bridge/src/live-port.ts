/**
 * Bridge-side port for the agent-vision live driver: converts resolved
 * Agent Bridge stream updates into LiveIngest bridge messages, keeps the live
 * subscription at or below the 3 fps JPEG-in-JSON cap, and routes validated
 * actions through AgentBridge's safety choke point.
 */

import type { AgentBridge } from "./bridge.js";
import { BridgeError } from "./errors.js";
import type {
  BridgeEventMessage,
  BridgeResolvedSnapshot,
  BridgeScrollDirection,
  BridgeShadeMode,
} from "./protocol.js";
import type {
  BridgeActionInput,
  BridgeSessionSubscription,
  BridgeSessionUpdate,
} from "./session.js";
import type { BridgeScreenshotEntry } from "./state.js";

/** Mirrors agent-vision's live driver action cap. No H.264 path is added. */
const LIVE_PORT_MAX_FPS = 3;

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

function bridgeUpdateToMessage(update: BridgeSessionUpdate): Record<string, unknown> {
  if (update.type === "snapshot") {
    const snapshot: BridgeResolvedSnapshot = update.snapshot;
    const message: Record<string, unknown> = {
      type: "snapshot",
      seq: snapshot.seq,
      timestamp: snapshot.timestamp,
      package: snapshot.package,
      screen: { ...snapshot.screen },
      nodes: snapshot.nodes,
    };
    if (snapshot.truncated !== undefined) message.truncated = snapshot.truncated;
    return message;
  }
  if (update.type === "event") {
    const event: BridgeEventMessage = update.event;
    const message: Record<string, unknown> = {
      type: "event",
      seq: event.seq,
      timestamp: event.timestamp,
      event: event.event,
      package: event.package,
    };
    if (event.detail !== undefined) message.detail = event.detail;
    return message;
  }
  const screenshot: BridgeScreenshotEntry = update.screenshot;
  const message: Record<string, unknown> = {
    type: "screenshot",
    seq: screenshot.seq,
    timestamp: screenshot.timestamp,
    format: "jpeg",
    width: screenshot.width,
    height: screenshot.height,
    data: screenshot.data.toString("base64"),
  };
  if (screenshot.captureId !== undefined) message.captureId = screenshot.captureId;
  return message;
}

function toBridgeActionInput(action: LivePortAction): BridgeActionInput {
  switch (action.action) {
    case "tap":
    case "longPress": {
      const input: BridgeActionInput = { action: action.action };
      if (action.ref !== undefined) {
        input.ref = action.ref;
      } else {
        input.x = action.x;
        input.y = action.y;
      }
      if (action.action === "longPress" && action.durationMs !== undefined) {
        input.durationMs = action.durationMs;
      }
      return input;
    }
    case "swipe":
      return {
        action: "swipe",
        x: [action.x1 as number, action.x2 as number],
        y: [action.y1 as number, action.y2 as number],
        ...(action.durationMs !== undefined ? { durationMs: action.durationMs } : {}),
      };
    case "type":
      return {
        action: "type",
        text: action.text as string,
        ...(action.ref !== undefined ? { ref: action.ref } : {}),
      };
    case "scroll": {
      const input: BridgeActionInput = {
        action: "scroll",
        direction: action.direction as BridgeScrollDirection,
      };
      if (action.ref !== undefined) {
        input.ref = action.ref;
      } else if (action.x !== undefined && action.y !== undefined) {
        input.x = action.x;
        input.y = action.y;
      }
      return input;
    }
    case "focus":
      return { action: "focus", ref: action.ref as string };
    case "back":
    case "home":
    case "recents":
    case "imeAction":
      return { action: action.action };
    case "launchApp":
      return { action: "launchApp", package: action.package as string };
    case "openUrl":
      return { action: "openUrl", url: action.url as string };
    case "notificationShade":
      return { action: "notificationShade", mode: action.mode as BridgeShadeMode };
  }
}

/**
 * Create the bridge port the agent-vision live driver consumes. The previous
 * subscription is captured on subscribe and restored on unsubscribe so a live
 * session does not leave screenshot streaming enabled after it stops.
 */
export function createLiveDriverPort(
  bridge: AgentBridge,
  options: LiveDriverPortOptions = {},
): LiveDriverPort {
  const device = options.device;
  let previousSubscription: BridgeSessionSubscription | null = null;

  return {
    async subscribe(subscription): Promise<void> {
      if (
        !Number.isSafeInteger(subscription.maxFps) ||
        subscription.maxFps < 1 ||
        subscription.maxFps > LIVE_PORT_MAX_FPS
      ) {
        throw new BridgeError(
          "invalid_argument",
          `live driver maxFps must be an integer between 1 and ${LIVE_PORT_MAX_FPS} (JPEG-in-JSON cap)`,
        );
      }
      if (previousSubscription === null) {
        previousSubscription = bridge.getSessionSubscription(device);
      }
      const maxEvents = subscription.maxEvents ?? options.maxEvents;
      await bridge.setSessionSubscription(device, {
        includeScreenshots: subscription.includeScreenshots,
        maxFps: subscription.maxFps,
        ...(maxEvents !== undefined ? { maxEvents } : {}),
      });
    },

    async unsubscribe(): Promise<void> {
      if (previousSubscription === null) return;
      const restore = previousSubscription;
      previousSubscription = null;
      try {
        await bridge.setSessionSubscription(device, {
          includeScreenshots: restore.includeScreenshots,
          maxFps: restore.maxFps,
          maxEvents: restore.maxEvents,
        });
      } catch {
        // The connection may already be closed; streaming stops with it.
      }
    },

    onMessage(handler: (message: unknown) => void): () => void {
      return bridge.addSessionListener(device, (update) => {
        handler(bridgeUpdateToMessage(update));
      });
    },

    async act(action): Promise<LivePortActionResult> {
      try {
        await bridge.act(device, toBridgeActionInput(action));
        return { ok: true };
      } catch (error) {
        if (error instanceof BridgeError) {
          const result: LivePortActionResult = {
            ok: false,
            code: error.code,
            message: error.message,
          };
          if (error.reason !== undefined) result.reason = error.reason;
          return result;
        }
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, code: "bridge_error", message };
      }
    },
  };
}
