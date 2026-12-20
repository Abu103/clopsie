/**
 * Weak-profile translation layer: keeps every hint, error, tool description,
 * and formatted output free of hidden full-profile tool names and uses the
 * weak clip cap. The 8-tool phone_* surface is the only model-facing surface
 * in weak mode; the kill switch stays an operator control.
 */

import { bridgeErrorHint, type BridgeError, type BridgeErrorCode } from "./errors.js";

const WEAK_PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bcall bridge_connect, then eye_start\b/gi, "call phone_connect"],
  [/\bthen eye_start\b/gi, "then start Eye"],
  [/\beye_state\/eye_watch\b/gi, "phone_observe"],
  [/\beye_state\/eye_clip\b/gi, "phone_observe/phone_clip"],
  [/\bcall eye_watch again with a larger timeoutMs, or call eye_state\b/gi, "call phone_observe again with a larger timeoutMs for"],
  [/\beye_state or eye_watch\b/gi, "phone_observe"],
  [/\beye_state or retry\b/gi, "phone_observe or retry"],
  [/\beye_start so screenshots stream\b/gi, "phone_connect so screenshots stream"],
  [/\bretry eye_video\b/gi, "retry the full-profile video tool"],
  [/\bretry eye_ask\b/gi, "retry the full-profile ask tool"],
];

const WEAK_TOOL_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbridge_kill_switch\b/g, "the operator's kill switch (Clopsie CLI/API or full profile)"],
  [/\bbridge_devices\b/g, "phone_devices"],
  [/\bbridge_connect\b/g, "phone_connect"],
  [/\bbridge_status\b/g, "phone_status"],
  [/\bbridge_disconnect\b/g, "phone_disconnect"],
  [/\beye_start\b/g, "phone_connect"],
  [/\beye_stop\b/g, "phone_disconnect"],
  [/\beye_state\b/g, "phone_observe"],
  [/\beye_watch\b/g, "phone_observe"],
  [/\beye_act\b/g, "phone_act"],
  [/\beye_clip\b/g, "phone_clip"],
  [/\beye_status\b/g, "phone_status"],
  [/\beye_video\b/g, "the full-profile video tool"],
  [/\beye_ask\b/g, "the full-profile ask tool"],
  [/\bscreen_snapshot\b/g, "phone_observe"],
  [/\bwait_for_change\b/g, "phone_observe"],
  [/\bevents_since\b/g, "phone_clip"],
  [/\btype_text\b/g, "phone_act"],
  [/\bpress_key\b/g, "phone_act"],
  [/\blong_press\b/g, "phone_act"],
];

const WEAK_REASON_HINTS: Readonly<Record<string, string>> = {
  app_not_found:
    "Check the package name; only apps with a launcher entry that are visible to Clopsie can be launched. Relaunch the app that was just on screen with the package from the phone_observe state.app.",
};

const WEAK_CODE_HINTS: Readonly<Partial<Record<BridgeErrorCode, string>>> = {
  permission_denied:
    "Pair this PC in Clopsie Link, enable the Clopsie accessibility service on the phone, and retry phone_connect.",
  stale_ref: "Call phone_observe to get the current refs, then retry with phone_act.",
  not_connected: "Call phone_connect after phone_devices shows the paired phone.",
  connection_closed: "Call phone_connect to reconnect; the bridge requests a fresh snapshot on reconnect.",
  no_snapshot: "Call phone_connect and wait for the initial snapshot, or call phone_observe.",
  eye_not_started: "Call phone_connect to connect the phone and start Eye.",
  no_frames:
    "Call phone_connect so screenshots stream, wait for frames, or use phone_clip for a longer window up to 10 seconds.",
  video_unavailable:
    "Video export is available only in the full profile (CLOPSIE_BRIDGE_PROFILE=full): install FFmpeg 6+ on PATH or set CLOPSIE_FFMPEG. Use phone_clip in the weak profile.",
  model_unavailable:
    "Local ask is available only in the full profile (CLOPSIE_BRIDGE_PROFILE=full). Use phone_observe or phone_clip in the weak profile.",
  kill_switch:
    "The local kill switch is the operator's control and is engaged; active control sessions were disconnected. Ask the operator to release it through the Clopsie CLI/API or the full profile (CLOPSIE_BRIDGE_PROFILE=full), then call phone_connect again.",
};

/** Replace hidden full-profile tool references and the full clip cap with weak equivalents. */
export function translateWeakText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of WEAK_PHRASES) result = result.replace(pattern, replacement);
  for (const [pattern, replacement] of WEAK_TOOL_REPLACEMENTS) result = result.replace(pattern, replacement);
  result = result
    .replace(/\bscreenshots\b/gi, "frames")
    .replace(/\bscreenshot\b/gi, "frame")
    .replace(/\bup to 60\b/g, "up to 10");
  return result;
}

export function weakErrorMessage(error: BridgeError): string {
  return translateWeakText(error.message);
}

export function weakBridgeErrorHint(error: BridgeError): string {
  if (error.code === "action_failed" && error.reason !== undefined) {
    const reasonHint = WEAK_REASON_HINTS[error.reason];
    if (reasonHint !== undefined) return reasonHint;
  }
  const codeHint = WEAK_CODE_HINTS[error.code];
  if (codeHint !== undefined) return codeHint;
  return translateWeakText(error.hint ?? bridgeErrorHint(error));
}

function translateSchemaNode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(translateSchemaNode);
  if (typeof value === "object" && value !== null) {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      copy[key] =
        key === "description" && typeof entry === "string"
          ? translateWeakText(entry)
          : translateSchemaNode(entry);
    }
    return copy;
  }
  return value;
}

/** Translate description strings inside a JSON schema for the weak surface. */
export function translateWeakSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return translateSchemaNode(schema) as Record<string, unknown>;
}
