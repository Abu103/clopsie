/** Typed, actionable error model for the Agent Bridge PC server. */

import { LinkError } from "@clopsie/link-core";

export type BridgeErrorCode =
  | "invalid_argument"
  | "not_paired"
  | "unreachable"
  | "permission_denied"
  | "stale_ref"
  | "timeout"
  | "not_connected"
  | "connection_closed"
  | "protocol_error"
  | "fingerprint_mismatch"
  | "action_failed"
  | "adb_unavailable"
  | "no_snapshot"
  | "remote_error"
  | "state_error"
  | "internal_error"
  | "eye_not_started"
  | "no_frames"
  | "video_unavailable"
  | "model_unavailable"
  | "kill_switch"
  | "rate_limited"
  | "package_denied"
  | "unsupported";

export interface BridgeErrorOptions {
  /** Specific next step shown to the agent or user. */
  hint?: string;
  /** Stable secondary reason, for example frame_too_large or snapshot_diff_mismatch. */
  reason?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

const DEFAULT_HINTS: Record<BridgeErrorCode, string> = {
  invalid_argument: "Check the tool parameters and retry.",
  not_paired:
    "Pair the phone first with `clopsie link pair` on this PC, or check that CLOPSIE_LINK_STATE_DIR points at the paired state directory.",
  unreachable:
    "Check that the phone is on the same LAN or connected over ADB with USB debugging authorized, and that the Clopsie accessibility bridge is running on the phone.",
  permission_denied:
    "Pair this PC in Clopsie Link, enable the Clopsie accessibility service on the phone, and retry bridge_connect.",
  stale_ref: "Call screen_snapshot or wait_for_change to get the current refs, then retry the action.",
  timeout: "The phone did not respond in time. Retry, or check the LAN/ADB link and the phone screen.",
  not_connected: "Call bridge_connect after bridge_devices shows the paired phone.",
  connection_closed: "Call bridge_connect to reconnect; the bridge requests a fresh snapshot on reconnect.",
  protocol_error: "The connection was closed because an invalid frame or message was received. Update both sides to Agent Bridge v1.",
  fingerprint_mismatch:
    "The phone certificate no longer matches the paired fingerprint. Re-pair the phone with `clopsie link pair`.",
  action_failed: "The phone rejected the action. Check the latest snapshot and device screen, then retry.",
  adb_unavailable: "Connect the phone over USB with ADB authorized, or use the LAN endpoint.",
  no_snapshot: "Call bridge_connect and wait for the initial snapshot, or call wait_for_change.",
  remote_error: "The phone reported a recoverable error. Check the phone screen and retry.",
  state_error: "Check the Link state directory permissions and contents, or run `clopsie link status`.",
  internal_error: "Check the bridge server stderr log, then retry.",
  eye_not_started: "Call bridge_connect, then eye_start to start the Eye daemon for the connected phone.",
  no_frames: "Call eye_start so screenshots stream, wait for frames, or use eye_clip for a longer window up to 60 seconds.",
  video_unavailable:
    "Install FFmpeg 6+ and ensure `ffmpeg` is on PATH (or set CLOPSIE_FFMPEG / configure an Eye video encoder), then retry eye_video.",
  model_unavailable:
    "Check the configured local Eye ask provider or model endpoint, then retry eye_ask (the built-in local extractive provider needs no model).",
  kill_switch:
    'The local kill switch is engaged and active control sessions were disconnected. Release it with bridge_kill_switch (action "release"), then reconnect with bridge_connect.',
  rate_limited:
    "The PC-side per-device action rate limit was hit. Wait for retryAfterMs (see details), then retry; actions already sent are unaffected.",
  package_denied:
    "The target package is on the sensitive-package denylist (package manager, permission controller, Settings). Use back, home, or recents to leave; an operator can change CLOPSIE_BRIDGE_SENSITIVE_PACKAGES.",
  unsupported:
    "This phone did not advertise the capability the action needs. Agent Bridge v1.2 actions (launchApp, openUrl, notificationShade, imeAction) need a matching phone capability; update the Clopsie app or use an action the phone supports.",
};

/**
 * Reason-aware hints for v1.2 action.result codes. The session keeps the wire
 * code in BridgeError.reason, so a generic action_failed still tells the agent
 * the actionable next step instead of an unhelpful "action failed".
 */
const ACTION_RESULT_HINTS: Record<string, string> = {
  app_not_found:
    "Check the package name; only apps with a launcher entry that are visible to Clopsie can be launched. Relaunch the app that was just on screen with the package from eye_state.app.",
  not_launchable:
    "The package exists but has no MAIN/LAUNCHER activity. Open it from its launcher icon instead, or use another package.",
  invalid_url:
    "Use an absolute http or https URL with a non-empty host and no credentials, then retry openUrl.",
  no_handler: "No browser or app resolves that URL. Try another URL, or open a browser first.",
  no_ime_target: "No editable field has focus. Tap or type into a text field first, then retry imeAction.",
  unsupported:
    "This Android version lacks the action: notificationShade dismiss needs API 31+, and imeAction needs API 30+. Use another action.",
  foreground_unknown:
    "The phone could not determine the foreground window within 2 seconds. Bring a normal app screen or the launcher to the front, then retry launchApp.",
};

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  readonly hint?: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;

  constructor(code: BridgeErrorCode, message: string, options: BridgeErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "BridgeError";
    this.code = code;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function hintForBridgeError(code: BridgeErrorCode): string {
  return DEFAULT_HINTS[code];
}

export function bridgeErrorHint(error: BridgeError): string {
  if (error.code === "action_failed" && error.reason !== undefined) {
    const actionHint = ACTION_RESULT_HINTS[error.reason];
    if (actionHint !== undefined) return actionHint;
  }
  return error.hint ?? DEFAULT_HINTS[error.code];
}

export function formatBridgeError(error: BridgeError): string {
  return `${error.code}: ${error.message}\nHint: ${bridgeErrorHint(error)}`;
}

/**
 * Normalize any thrown value into a BridgeError. Link errors are mapped to the
 * actionable bridge error codes without changing the message text.
 */
export function toBridgeError(error: unknown, fallbackCode: BridgeErrorCode = "internal_error"): BridgeError {
  if (error instanceof BridgeError) return error;
  if (error instanceof LinkError) {
    if (error.code === "fingerprint_mismatch") {
      return new BridgeError("fingerprint_mismatch", error.message, { cause: error, reason: error.code });
    }
    if (error.code === "tls_timeout") {
      return new BridgeError("timeout", error.message, { cause: error, reason: "tls_timeout" });
    }
    if (error.code.startsWith("adb_")) {
      return new BridgeError("adb_unavailable", error.message, { cause: error, reason: error.code });
    }
    if (
      error.code === "connection_closed" ||
      error.code === "closed" ||
      error.code === "stream_error" ||
      error.code === "write_failed"
    ) {
      return new BridgeError("connection_closed", error.message, { cause: error, reason: error.code });
    }
    if (
      error.code === "peer_store_invalid" ||
      error.code === "peer_store_not_loaded" ||
      error.code === "identity_invalid" ||
      error.code === "identity_incomplete" ||
      error.code === "state_write_failed"
    ) {
      return new BridgeError("state_error", error.message, { cause: error, reason: error.code });
    }
    return new BridgeError("unreachable", error.message, { cause: error, reason: error.code });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new BridgeError(fallbackCode, message, {
    cause: error instanceof Error ? error : undefined,
  });
}
