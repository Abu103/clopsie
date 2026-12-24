#!/usr/bin/env node
/**
 * Minimal MCP stdio server for Clopsie Agent Bridge.
 * Newline-delimited JSON-RPC 2.0 on stdin/stdout; diagnostics go to stderr.
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";
import { sanitizeDisplayText } from "@clopsie/link-core";
import {
  AgentBridge,
  type BridgeConnectOptions,
  type BridgeDeviceInfo,
  type BridgeDevicesResult,
  type BridgeStatus,
} from "./bridge.js";
import { BridgeError, bridgeErrorHint, formatBridgeError, toBridgeError } from "./errors.js";
import { parseEyeActInput } from "./eye-actions.js";
import {
  formatEyeActText,
  formatEyeAskText,
  formatEyeClipText,
  formatEyeStartText,
  formatEyeStateText,
  formatEyeStatusText,
  formatEyeStopText,
  formatEyeVideoText,
  formatEyeWatchText,
} from "./eye-format.js";
import {
  EYE_ACT_MAX_SETTLE_TIMEOUT_MS,
  EYE_ACT_MIN_SETTLE_TIMEOUT_MS,
  EYE_ASK_DEFAULT_TIMEOUT_MS,
  EYE_ASK_MAX_QUESTION_CHARS,
  EYE_ASK_MAX_TIMEOUT_MS,
  EYE_ASK_MIN_TIMEOUT_MS,
  EYE_CLIP_MAX_KEYFRAMES,
  EYE_CLIP_MAX_SECONDS,
  EYE_CLIP_MIN_SECONDS,
  EYE_VIDEO_DEFAULT_FPS,
  EYE_VIDEO_MAX_FPS,
  EYE_VIDEO_MIN_FPS,
  EYE_WATCH_DEFAULT_TIMEOUT_MS,
  EYE_WATCH_MAX_TIMEOUT_MS,
  type EyeStartResult,
  type EyeStatusResult,
  type EyeStopResult,
} from "./eye-types.js";
import {
  formatEventsText,
  formatScreenshotMeta,
  formatSnapshotMeta,
  formatSnapshotText,
} from "./format.js";
import {
  PHONE_RUN_DEFAULT_MAX_STEPS,
  PHONE_RUN_MAX_SCRIPT_BYTES,
  PHONE_RUN_MAX_STEPS,
  executePhoneRun,
  formatPhoneRunText,
} from "./phone-run.js";
import {
  BRIDGE_MAX_ACTION_COORDINATE,
  BRIDGE_MAX_ACTION_TEXT_BYTES,
  BRIDGE_MAX_DURATION_MS,
  BRIDGE_MAX_EVENTS_LIMIT,
  BRIDGE_MAX_FPS_LIMIT,
  BRIDGE_REF_PATTERN,
} from "./protocol.js";
import { translateWeakSchema, weakBridgeErrorHint, weakErrorMessage } from "./weak-surface.js";

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcError {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcError;

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob?: string } };

export interface McpToolResult {
  content: McpContent[];
  structuredContent: Record<string, unknown>;
  isError: boolean;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerOptions {
  bridge: AgentBridge;
  version?: string;
  /** MCP tool surface profile (default "weak": the 9 phone_* tools). */
  profile?: BridgeMcpProfile;
}

/** MCP tool surface. "weak" exposes 9 phone_* tools; "full" keeps the 24 bridge and Eye tools. */
export type BridgeMcpProfile = "weak" | "full";

export const DEFAULT_BRIDGE_MCP_PROFILE: BridgeMcpProfile = "weak";

/**
 * Read CLOPSIE_BRIDGE_PROFILE. Unset or empty selects the weak default; any
 * other value except "weak" or "full" is a startup error, not a silent change.
 */
export function parseBridgeMcpProfile(value: string | undefined): BridgeMcpProfile {
  if (value === undefined) return DEFAULT_BRIDGE_MCP_PROFILE;
  const normalized = value.trim();
  if (normalized.length === 0) return DEFAULT_BRIDGE_MCP_PROFILE;
  if (normalized === "weak" || normalized === "full") return normalized;
  throw new BridgeError(
    "invalid_argument",
    `CLOPSIE_BRIDGE_PROFILE must be "weak" or "full"; got "${normalized}"`,
    {
      hint: "Set CLOPSIE_BRIDGE_PROFILE=weak (default, 9 phone_* tools) or CLOPSIE_BRIDGE_PROFILE=full (24 bridge and Eye tools).",
    },
  );
}

/** Cap: phone_clip is bounded to 10 seconds (the full eye_clip allows 60). */
const PHONE_CLIP_MAX_SECONDS = 10;
const PHONE_CLIP_MAX_KEYFRAMES = 4;

const DEVICE_PROPERTY = {
  type: "string",
  description: "Paired device id or name. Optional when exactly one phone is paired or connected.",
} as const;

const EMPTY_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

const ACTION_ENUM = [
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
] as const;

const FULL_PROFILE_INSTRUCTIONS =
  "Clopsie Agent Bridge v1: pair the phone with `clopsie link pair` first, call bridge_devices, then bridge_connect (optionally includeScreenshots). Use screen_snapshot for raw refs, wait_for_change after UI changes, and actions with refs from the latest snapshot. Every action is rate limited per device, guarded against sensitive packages, and recorded in the local redacted audit log; bridge_kill_switch blocks actions and disconnects immediately, and bridge_status shows all PC safety state. For low-turn phone vision/control call eye_start, then eye_state or eye_watch, and eye_act with stable refs; eye_clip/eye_video give recent keyframes/video and eye_ask answers over the materialized state. phone_run executes a bounded Maestro-like YAML script (open, tap, type, wait, expect) over the Eye actions, checking state between steps. Local only: no telemetry or Clopsie hosted service.";

const WEAK_PROFILE_INSTRUCTIONS =
  "Clopsie Agent Bridge v1.2 weak profile: pair the phone with `clopsie link pair`, then use phone_devices, phone_connect, phone_observe, and phone_act. phone_connect connects and starts Eye in one call; phone_observe returns the current state or waits on sinceRevision; phone_act performs one action with a stable E ref or coordinates (including launchApp, openUrl, notificationShade, and imeAction when the phone advertises the capability) and returns the settled diff and state. phone_run executes a bounded Maestro-like YAML script (open, tap, type, wait, expect) over those actions, checking state between steps and stopping at the first failure by default. phone_screenshot returns one JPEG, phone_clip returns recent keyframes, phone_status shows diagnostics, and phone_disconnect tears the session down. Every action is rate limited per device, guarded against sensitive packages, and recorded in the local redacted audit log; the local kill switch is the operator's control (released through the Clopsie CLI/API or the full profile, CLOPSIE_BRIDGE_PROFILE=full), and phone_status reports its state. Local only: no telemetry or Clopsie hosted service.";

const EYE_ACT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    device: DEVICE_PROPERTY,
    action: {
      type: "string",
      enum: [...ACTION_ENUM],
      description: "Action to perform on the phone.",
    },
    ref: { type: "string", description: "Stable Eye ref from eye_state/eye_watch (for example e2), or a current snapshot ref." },
    x: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE, description: "Tap/longPress X coordinate or scroll anchor X." },
    y: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE, description: "Tap/longPress Y coordinate or scroll anchor Y." },
    x1: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE, description: "Swipe start X." },
    y1: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE, description: "Swipe start Y." },
    x2: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE, description: "Swipe end X." },
    y2: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE, description: "Swipe end Y." },
    text: { type: "string", description: "Text for action type (up to 16 KiB UTF-8)." },
    direction: {
      type: "string",
      enum: ["forward", "backward", "left", "right"],
      description: "Required scroll direction.",
    },
    durationMs: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_DURATION_MS, description: "longPress (default 500) or swipe (default 300) duration." },
    package: {
      type: "string",
      description: "launchApp target package (com.example.app). Only launcher-visible apps are launchable.",
    },
    url: {
      type: "string",
      description: "openUrl target: an absolute http or https URL. The URL's path and query are redacted from logs and results.",
    },
    mode: {
      type: "string",
      enum: ["open", "dismiss"],
      description: "notificationShade mode: open or dismiss (dismiss needs API 31+).",
    },
    settleTimeoutMs: {
      type: "integer",
      minimum: EYE_ACT_MIN_SETTLE_TIMEOUT_MS,
      maximum: EYE_ACT_MAX_SETTLE_TIMEOUT_MS,
      description: "Maximum settle wait after action.result (default 1000).",
    },
  },
  required: ["action"],
  additionalProperties: false,
};

/** phone_act schema: the shared action schema with weak-profile descriptions. */
const PHONE_ACT_SCHEMA: Record<string, unknown> = translateWeakSchema(EYE_ACT_SCHEMA);

/** phone_run schema: shared by both profiles; wording uses no hidden tool names. */
const PHONE_RUN_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    device: DEVICE_PROPERTY,
    script: {
      type: "string",
      description: `Maestro-like YAML script: a block list of steps using only open, tap, type, wait, expect. Max ${PHONE_RUN_MAX_SCRIPT_BYTES} bytes UTF-8 and ${PHONE_RUN_MAX_STEPS} steps.`,
    },
    dryRun: {
      type: "boolean",
      description: "Parse and validate only; return planned steps without touching the phone (default false).",
    },
    stopOnFailure: {
      type: "boolean",
      description: "Stop at the first failed step (default true). When false, remaining steps still run and ok stays false.",
    },
    maxSteps: {
      type: "integer",
      minimum: 1,
      maximum: PHONE_RUN_MAX_STEPS,
      description: `Maximum steps allowed (default ${PHONE_RUN_DEFAULT_MAX_STEPS}).`,
    },
  },
  required: ["script"],
  additionalProperties: false,
};

const PHONE_RUN_DESCRIPTION =
  "Run a bounded Maestro-like YAML script against the connected phone. Steps are exactly open (launchApp/openLink or open with package/url), tap (tapOn with text/id/ref/coordinates), type (inputText), wait (wait/extendedWaitUntil with timeout), and expect (assertVisible/assertNotVisible). Checks the latest phone state between steps and stops at the first failure by default. Requires an active connected session with Eye running.";

function attachCleanupFailure(error: unknown, cleanupError: unknown): BridgeError {
  const original = toBridgeError(error, "internal_error");
  const cleanup = toBridgeError(cleanupError, "internal_error");
  return new BridgeError(
    original.code,
    `${original.message} (cleanup also failed: ${cleanup.message})`,
    {
      ...(original.hint !== undefined ? { hint: original.hint } : {}),
      ...(original.reason !== undefined ? { reason: original.reason } : {}),
      details: {
        ...(original.details ?? {}),
        cleanupError: { code: cleanup.code, message: cleanup.message },
      },
      cause: original,
    },
  );
}

interface ToolPayload {
  content: McpContent[];
  structuredContent: Record<string, unknown>;
  /** Set true when the tool ran but reports failure in structuredContent. */
  isError?: boolean;
}

type ToolHandler = (args: Record<string, unknown>) => Promise<ToolPayload>;

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const FALLBACK_PROTOCOL_VERSION = "2025-06-18";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStructured(value: object): Record<string, unknown> {
  return value as unknown as Record<string, unknown>;
}

function jsonRpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcError {
  const error: JsonRpcError["error"] = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function jsonRpcSuccess(id: JsonRpcId, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function parseToolArgs(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) {
    throw new BridgeError("invalid_argument", "arguments must be an object");
  }
  return value;
}

function rejectUnknownArgs(args: Record<string, unknown>, allowed: readonly string[], tool: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw new BridgeError("invalid_argument", `unknown argument "${key}" for ${tool}`);
    }
  }
}

function optionalStringArg(
  args: Record<string, unknown>,
  key: string,
  options: { allowEmpty?: boolean; maxChars?: number } = {},
): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new BridgeError("invalid_argument", `${key} must be a string`);
  }
  if (!options.allowEmpty && value.trim().length === 0) {
    throw new BridgeError("invalid_argument", `${key} must not be empty`);
  }
  if (value.length > (options.maxChars ?? 4096)) {
    throw new BridgeError("invalid_argument", `${key} is too long`);
  }
  return value;
}

function requiredStringArg(
  args: Record<string, unknown>,
  key: string,
  options: { allowEmpty?: boolean; maxChars?: number } = {},
): string {
  const value = optionalStringArg(args, key, options);
  if (value === undefined) {
    throw new BridgeError("invalid_argument", `${key} is required`);
  }
  return value;
}

function optionalIntegerArg(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError("invalid_argument", `${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function requiredIntegerArg(args: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = optionalIntegerArg(args, key, min, max);
  if (value === undefined) {
    throw new BridgeError("invalid_argument", `${key} is required`);
  }
  return value;
}

function optionalBooleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new BridgeError("invalid_argument", `${key} must be a boolean`);
  }
  return value;
}

function optionalRefArg(args: Record<string, unknown>, key = "ref"): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 64 || !BRIDGE_REF_PATTERN.test(value)) {
    throw new BridgeError("invalid_argument", `${key} must match ${BRIDGE_REF_PATTERN}`);
  }
  return value;
}

function parseTarget(
  args: Record<string, unknown>,
  tool: string,
  durationMs?: number,
): { ref?: string; x?: number; y?: number; durationMs?: number } {
  const ref = optionalRefArg(args, "ref");
  const x = optionalIntegerArg(args, "x", 0, BRIDGE_MAX_ACTION_COORDINATE);
  const y = optionalIntegerArg(args, "y", 0, BRIDGE_MAX_ACTION_COORDINATE);
  if (ref !== undefined && (x !== undefined || y !== undefined)) {
    throw new BridgeError("invalid_argument", `${tool} accepts ref or x and y, not both`);
  }
  if (ref === undefined && (x === undefined || y === undefined)) {
    throw new BridgeError("invalid_argument", `${tool} requires ref or both x and y`);
  }
  const target: { ref?: string; x?: number; y?: number; durationMs?: number } = {};
  if (ref !== undefined) target.ref = ref;
  if (x !== undefined) target.x = x;
  if (y !== undefined) target.y = y;
  if (durationMs !== undefined) target.durationMs = durationMs;
  return target;
}

function describeTarget(target: { ref?: string; x?: number; y?: number }): string {
  if (target.ref !== undefined) return `ref ${target.ref}`;
  return `at ${target.x ?? 0},${target.y ?? 0}`;
}

function formatDeviceInfo(info: BridgeDeviceInfo): string[] {
  const lines: string[] = [];
  const label = `${sanitizeDisplayText(info.device.name)} [${sanitizeDisplayText(info.device.id)}]`;
  if (info.connected && info.connection !== null) {
    const endpoint = info.connection.endpoint;
    let line = `- ${label} | connected via ${endpoint.kind} ${sanitizeDisplayText(endpoint.host)}:${endpoint.port}`;
    if (endpoint.serial !== undefined) line += ` (${sanitizeDisplayText(endpoint.serial)})`;
    line += ` | ${info.connection.latencyMs} ms`;
    if (info.snapshot !== null) line += ` | ${formatSnapshotMeta(info.snapshot)}`;
    line += ` | events ${info.eventCount}`;
    if (info.screenshot !== null) line += ` | screenshot seq ${info.screenshot.seq}`;
    if (info.connection.lastRemoteError !== null) {
      line += ` | last remote error ${sanitizeDisplayText(info.connection.lastRemoteError.code, 64)}`;
    }
    lines.push(line);
  } else {
    const endpoints = [
      ...info.endpoints.lan.map((entry) => `lan ${sanitizeDisplayText(entry.host)}:${entry.port}`),
      ...(info.endpoints.adbSerial !== null ? [`adb ${sanitizeDisplayText(info.endpoints.adbSerial)}`] : []),
    ];
    let line = `- ${label} | disconnected`;
    line += endpoints.length > 0 ? ` | endpoints: ${endpoints.join(", ")}` : " | no stored endpoints";
    if (info.lastError !== null) {
      line += ` | last error ${sanitizeDisplayText(info.lastError.code, 64)}: ${sanitizeDisplayText(info.lastError.message, 200)}`;
    }
    lines.push(line);
  }
  const adbHealth = info.transportHealth.adb;
  const lanHealth = info.transportHealth.lan;
  const parts: string[] = [];
  if (adbHealth.recentFailures > 0 || adbHealth.latencyMs !== null) {
    parts.push(`adb failures=${adbHealth.recentFailures}${adbHealth.latencyMs !== null ? ` latency=${adbHealth.latencyMs} ms` : ""}`);
  }
  if (lanHealth.recentFailures > 0 || lanHealth.latencyMs !== null) {
    parts.push(`lan failures=${lanHealth.recentFailures}${lanHealth.latencyMs !== null ? ` latency=${lanHealth.latencyMs} ms` : ""}`);
  }
  if (parts.length > 0) lines.push(`  transport health: ${parts.join("; ")}`);
  return lines;
}

function formatDevicesListing(listing: BridgeDevicesResult): string {
  const lines: string[] = [
    `Paired phones: ${listing.devices.length} | state dir: ${sanitizeDisplayText(listing.stateDir, 260)}`,
  ];
  const adbAvailable = listing.adb.available === null ? "unknown" : listing.adb.available ? "yes" : "no";
  lines.push(
    `ADB: ${listing.adb.enabled ? "enabled" : "disabled"} | available: ${adbAvailable}${listing.adb.error ? ` | error: ${sanitizeDisplayText(listing.adb.error, 200)}` : ""}`,
  );
  if (listing.devices.length === 0) {
    lines.push("No paired phones. Pair the phone first with `clopsie link pair` on this PC.");
  } else {
    for (const device of listing.devices) lines.push(...formatDeviceInfo(device));
  }
  return lines.join("\n");
}

function formatStatusText(status: BridgeStatus): string {
  const lines: string[] = [
    `Clopsie Agent Bridge ${status.server.version} | contract v${status.contractVersion} | default port ${status.defaultPort}`,
    `PC: ${sanitizeDisplayText(status.server.device.name)} [${sanitizeDisplayText(status.server.device.id)}] | fingerprint ${sanitizeDisplayText(status.server.fingerprint, 64)}`,
    `State dir: ${sanitizeDisplayText(status.server.stateDir, 260)}`,
    `ADB: ${status.adb.enabled ? "enabled" : "disabled"} | available: ${status.adb.available === null ? "unknown" : status.adb.available ? "yes" : "no"}${status.adb.error ? ` | error: ${sanitizeDisplayText(status.adb.error, 200)}` : ""}`,
    `Kill switch: ${
      status.killSwitch.engaged
        ? `ENGAGED${status.killSwitch.at !== null ? ` since ${new Date(status.killSwitch.at).toISOString()}` : ""}${status.killSwitch.reason !== null ? ` (${sanitizeDisplayText(status.killSwitch.reason, 120)})` : ""}; actions and new control connections are blocked`
        : "released"
    }`,
    `PC action limit: ${status.rateLimit !== null ? `${status.rateLimit.perSecond}/s per device, burst ${status.rateLimit.burst}` : "disabled"} | sensitive packages: ${status.sensitivePackages.length > 0 ? status.sensitivePackages.map((entry) => sanitizeDisplayText(entry, 128)).join(", ") : "none"}`,
    `Action audit: ${
      status.audit.enabled
        ? `${sanitizeDisplayText(status.audit.path ?? "", 260)} | ${status.audit.entriesWritten} entr${status.audit.entriesWritten === 1 ? "y" : "ies"} | ${status.audit.rotations} rotation(s) | ${status.audit.bytes}/${status.audit.maxBytes} bytes | ${status.audit.maxFiles} backup(s)${status.audit.lastError !== null ? ` | last error: ${sanitizeDisplayText(status.audit.lastError, 200)}` : ""}`
        : "disabled"
    }`,
    `Paired phones: ${status.devices.length} | active connections: ${status.activeConnections}`,
  ];
  if (status.devices.length === 0) {
    lines.push("No paired phones. Pair the phone first with `clopsie link pair` on this PC.");
  } else {
    for (const device of status.devices) lines.push(...formatDeviceInfo(device));
  }
  return lines.join("\n");
}

export class McpServer {
  readonly bridge: AgentBridge;
  readonly version: string;
  readonly profile: BridgeMcpProfile;
  readonly tools: McpTool[] = [];
  private readonly handlers = new Map<string, ToolHandler>();
  private initialized = false;

  constructor(options: McpServerOptions) {
    this.bridge = options.bridge;
    this.version = options.version ?? "0.1.0";
    this.profile = parseBridgeMcpProfile(options.profile);
    this.registerTools();
  }

  private register(
    name: string,
    description: string,
    inputSchema: Record<string, unknown>,
    handler: ToolHandler,
  ): void {
    this.tools.push({ name, description, inputSchema });
    this.handlers.set(name, handler);
  }

  private registerTools(): void {
    if (this.profile === "weak") {
      this.registerWeakTools();
      return;
    }
    this.registerFullTools();
  }

  private registerFullTools(): void {
    this.register(
      "bridge_devices",
      "List paired Android phones with connection state, known LAN/ADB endpoints, cached snapshot metadata, and transport health. Start here; pair first with `clopsie link pair`.",
      EMPTY_SCHEMA,
      async (args) => {
        rejectUnknownArgs(args, [], "bridge_devices");
        const listing = this.bridge.listDevices();
        return {
          content: [{ type: "text", text: formatDevicesListing(listing) }],
          structuredContent: asStructured(listing),
        };
      },
    );

    this.register(
      "bridge_connect",
      "Connect to a paired phone over the fastest healthy ADB or LAN endpoint using pinned Link TLS 1.3, subscribe, and wait for the first full snapshot.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          transport: { type: "string", enum: ["auto", "adb", "lan"], description: "Endpoint preference (default auto)." },
          timeoutMs: { type: "integer", minimum: 100, maximum: 60000, description: "Per-endpoint connect/handshake timeout." },
          host: { type: "string", description: "Optional manual LAN host (requires port). Pinning still applies." },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "Optional manual LAN port (requires host)." },
          serial: { type: "string", description: "Optional ADB serial override." },
          includeScreenshots: { type: "boolean", description: "Stream screenshots on change (default false)." },
          maxFps: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_FPS_LIMIT },
          maxEvents: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_EVENTS_LIMIT },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(
          args,
          ["device", "transport", "timeoutMs", "host", "port", "serial", "includeScreenshots", "maxFps", "maxEvents"],
          "bridge_connect",
        );
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const transport = optionalStringArg(args, "transport", { maxChars: 16 });
        if (transport !== undefined && transport !== "auto" && transport !== "adb" && transport !== "lan") {
          throw new BridgeError("invalid_argument", 'transport must be "auto", "adb", or "lan"');
        }
        const host = optionalStringArg(args, "host", { maxChars: 255 });
        const port = optionalIntegerArg(args, "port", 1, 65535);
        if ((host === undefined) !== (port === undefined)) {
          throw new BridgeError("invalid_argument", "provide both host and port for a manual endpoint");
        }
        const options: BridgeConnectOptions = {};
        if (transport !== undefined) options.transport = transport;
        const timeoutMs = optionalIntegerArg(args, "timeoutMs", 100, 60_000);
        if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
        if (host !== undefined) options.host = host;
        if (port !== undefined) options.port = port;
        const serial = optionalStringArg(args, "serial", { maxChars: 128 });
        if (serial !== undefined) options.serial = serial;
        const includeScreenshots = optionalBooleanArg(args, "includeScreenshots");
        if (includeScreenshots !== undefined) options.includeScreenshots = includeScreenshots;
        const maxFps = optionalIntegerArg(args, "maxFps", 1, BRIDGE_MAX_FPS_LIMIT);
        if (maxFps !== undefined) options.maxFps = maxFps;
        const maxEvents = optionalIntegerArg(args, "maxEvents", 1, BRIDGE_MAX_EVENTS_LIMIT);
        if (maxEvents !== undefined) options.maxEvents = maxEvents;

        const result = await this.bridge.connect(device, options);
        const endpointSerial = result.endpoint.serial !== undefined ? ` (${sanitizeDisplayText(result.endpoint.serial)})` : "";
        const snapshotText =
          result.snapshot !== null
            ? ` | snapshot seq ${result.snapshot.seq} (${result.snapshot.nodeCount} nodes)`
            : " | no snapshot yet";
        const capabilities = result.phone.capabilities.map((entry) => sanitizeDisplayText(entry, 32)).join(",");
        const text = `Connected to ${sanitizeDisplayText(result.device.name)} [${sanitizeDisplayText(result.device.id)}] via ${result.transport} ${sanitizeDisplayText(result.endpoint.host)}:${result.endpoint.port}${endpointSerial} | ${result.latencyMs} ms | phone ${sanitizeDisplayText(result.phone.device.name)} (protocol ${result.phone.protocol}, capabilities ${capabilities || "none"})${snapshotText}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "screen_snapshot",
      "Return the latest cached accessibility snapshot for the connected phone (resolved after applying diffs). Refs are stable for this snapshot sequence.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "screen_snapshot");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = this.bridge.getSnapshot(device);
        return {
          content: [{ type: "text", text: formatSnapshotText(result.snapshot, { maxNodes: 120 }) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "wait_for_change",
      "Wait until a newer snapshot or event with seq > sinceSeq arrives from the phone. Event-driven: no device polling. Returns changed with events/snapshot or timedOut.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          sinceSeq: { type: "integer", minimum: 0, description: "Last sequence already observed." },
          timeoutMs: { type: "integer", minimum: 0, maximum: 120000, description: "Maximum wait (default 15000)." },
        },
        required: ["sinceSeq"],
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "sinceSeq", "timeoutMs"], "wait_for_change");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const sinceSeq = requiredIntegerArg(args, "sinceSeq", 0, Number.MAX_SAFE_INTEGER);
        const timeoutMs = optionalIntegerArg(args, "timeoutMs", 0, 120_000) ?? 15_000;
        const result = await this.bridge.waitForChange(device, sinceSeq, timeoutMs);
        const lines: string[] = [];
        if (result.changed) {
          lines.push(
            `Change after seq ${sinceSeq}: latest seq ${result.latestSeq}, latest change seq ${result.latestChangeSeq}, ${result.events.length} new event(s).`,
          );
          if (result.snapshot !== null) {
            lines.push(formatSnapshotText(result.snapshot, { maxNodes: 60 }));
          }
          lines.push(...formatEventsText(result.events, { maxEvents: 20 }));
        } else {
          lines.push(
            `No change after seq ${sinceSeq} within ${timeoutMs} ms. Latest seq ${result.latestSeq}, latest change seq ${result.latestChangeSeq}.`,
          );
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "tap",
      "Tap a node by ref from the latest snapshot, or tap pixel coordinates x,y. Refs are validated against the cached tree before sending.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          ref: { type: "string", description: "Node ref from the latest snapshot (for example n12)." },
          x: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          y: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "ref", "x", "y"], "tap");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const target = parseTarget(args, "tap");
        const response = await this.bridge.tap(device, target);
        return {
          content: [
            {
              type: "text",
              text: `Action ok: tap ${describeTarget(target)} on ${sanitizeDisplayText(response.device.name)} (id ${response.result.id}, ${response.result.elapsedMs} ms)`,
            },
          ],
          structuredContent: asStructured({ device: response.device, ...response.result }),
        };
      },
    );

    this.register(
      "long_press",
      "Long-press a node by ref or pixel coordinates x,y for durationMs (default 500 ms). Refs are validated against the latest snapshot.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          ref: { type: "string", description: "Node ref from the latest snapshot." },
          x: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          y: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          durationMs: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_DURATION_MS, description: "Press duration (default 500)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "ref", "x", "y", "durationMs"], "long_press");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const durationMs = optionalIntegerArg(args, "durationMs", 1, BRIDGE_MAX_DURATION_MS) ?? 500;
        const target = parseTarget(args, "long_press", durationMs);
        const response = await this.bridge.longPress(device, target);
        return {
          content: [
            {
              type: "text",
              text: `Action ok: longPress ${describeTarget(target)} for ${durationMs} ms on ${sanitizeDisplayText(response.device.name)} (id ${response.result.id}, ${response.result.elapsedMs} ms)`,
            },
          ],
          structuredContent: asStructured({ device: response.device, ...response.result, durationMs }),
        };
      },
    );

    this.register(
      "swipe",
      "Swipe from (x1,y1) to (x2,y2) in screen pixels for durationMs (default 300 ms). Coordinates must be inside the latest snapshot screen.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          x1: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          y1: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          x2: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          y2: { type: "integer", minimum: 0, maximum: BRIDGE_MAX_ACTION_COORDINATE },
          durationMs: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_DURATION_MS, description: "Swipe duration (default 300)." },
        },
        required: ["x1", "y1", "x2", "y2"],
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "x1", "y1", "x2", "y2", "durationMs"], "swipe");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const x1 = requiredIntegerArg(args, "x1", 0, BRIDGE_MAX_ACTION_COORDINATE);
        const y1 = requiredIntegerArg(args, "y1", 0, BRIDGE_MAX_ACTION_COORDINATE);
        const x2 = requiredIntegerArg(args, "x2", 0, BRIDGE_MAX_ACTION_COORDINATE);
        const y2 = requiredIntegerArg(args, "y2", 0, BRIDGE_MAX_ACTION_COORDINATE);
        const durationMs = optionalIntegerArg(args, "durationMs", 1, BRIDGE_MAX_DURATION_MS) ?? 300;
        const response = await this.bridge.swipe(device, { x1, y1, x2, y2, durationMs });
        return {
          content: [
            {
              type: "text",
              text: `Action ok: swipe (${x1},${y1}) -> (${x2},${y2}) in ${durationMs} ms on ${sanitizeDisplayText(response.device.name)} (id ${response.result.id}, ${response.result.elapsedMs} ms)`,
            },
          ],
          structuredContent: asStructured({ device: response.device, ...response.result, x1, y1, x2, y2, durationMs }),
        };
      },
    );

    this.register(
      "type_text",
      "Type UTF-8 text into the focused field or into the node given by ref. Text is limited to 16 KiB UTF-8.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          text: { type: "string", description: "Text to type." },
          ref: { type: "string", description: "Optional node ref to target after validation." },
        },
        required: ["text"],
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "text", "ref"], "type_text");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const text = requiredStringArg(args, "text", { allowEmpty: true, maxChars: BRIDGE_MAX_ACTION_TEXT_BYTES });
        if (Buffer.byteLength(text, "utf8") > BRIDGE_MAX_ACTION_TEXT_BYTES) {
          throw new BridgeError("invalid_argument", `text exceeds ${BRIDGE_MAX_ACTION_TEXT_BYTES} bytes UTF-8`);
        }
        const ref = optionalRefArg(args, "ref");
        const response = await this.bridge.typeText(device, {
          text,
          ...(ref !== undefined ? { ref } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: `Action ok: type ${JSON.stringify(text.length > 40 ? `${text.slice(0, 40)}...` : text)}${ref !== undefined ? ` into ref ${ref}` : ""} on ${sanitizeDisplayText(response.device.name)} (id ${response.result.id}, ${response.result.elapsedMs} ms)`,
            },
          ],
          structuredContent: asStructured({ device: response.device, ...response.result, textLength: text.length, ...(ref !== undefined ? { ref } : {}) }),
        };
      },
    );

    this.register(
      "press_key",
      "Press an Android navigation key: back, home, or recents.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          key: { type: "string", enum: ["back", "home", "recents"] },
        },
        required: ["key"],
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "key"], "press_key");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const key = requiredStringArg(args, "key", { maxChars: 16 });
        if (key !== "back" && key !== "home" && key !== "recents") {
          throw new BridgeError("invalid_argument", 'key must be "back", "home", or "recents"');
        }
        const response = await this.bridge.pressKey(device, key);
        return {
          content: [
            {
              type: "text",
              text: `Action ok: press ${key} on ${sanitizeDisplayText(response.device.name)} (id ${response.result.id}, ${response.result.elapsedMs} ms)`,
            },
          ],
          structuredContent: asStructured({ device: response.device, ...response.result, key }),
        };
      },
    );

    this.register(
      "screenshot",
      "Request one fresh JPEG screenshot from the phone via capture and return it as an MCP image plus metadata.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "screenshot");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = await this.bridge.screenshot(device);
        const base64 = result.screenshot.data.toString("base64");
        return {
          content: [
            { type: "text", text: `${formatScreenshotMeta(result.meta)} | device ${sanitizeDisplayText(result.device.name)}` },
            { type: "image", data: base64, mimeType: "image/jpeg" },
          ],
          structuredContent: asStructured({ device: result.device, ...result.meta }),
        };
      },
    );

    this.register(
      "events_since",
      "Return buffered phone events with seq > sinceSeq (ring buffer, default 500 events). Reports truncation if older events were evicted.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          sinceSeq: { type: "integer", minimum: 0, description: "Return events with seq greater than this value." },
        },
        required: ["sinceSeq"],
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "sinceSeq"], "events_since");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const sinceSeq = requiredIntegerArg(args, "sinceSeq", 0, Number.MAX_SAFE_INTEGER);
        const result = this.bridge.eventsSince(device, sinceSeq);
        const lines: string[] = [
          `Events after seq ${sinceSeq}: ${result.count} event(s) | latest seq ${result.latestSeq} | latest change seq ${result.latestChangeSeq}`,
        ];
        if (result.truncated) {
          lines.push("Older events were evicted from the ring buffer; call screen_snapshot for the current tree.");
        }
        if (result.events.length === 0) {
          lines.push(`No events after seq ${sinceSeq}.`);
        } else {
          lines.push(...formatEventsText(result.events, { maxEvents: 200 }));
        }
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "bridge_status",
      "Show bridge server identity, state directory, ADB availability, paired devices, active connections, cached state counters, and transport health.",
      EMPTY_SCHEMA,
      async (args) => {
        rejectUnknownArgs(args, [], "bridge_status");
        const status = this.bridge.status();
        return {
          content: [{ type: "text", text: formatStatusText(status) }],
          structuredContent: asStructured(status),
        };
      },
    );

    this.register(
      "bridge_disconnect",
      "Close the active connection to a paired phone (or all active connections when device is omitted) and release any ADB tunnel.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "bridge_disconnect");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = await this.bridge.disconnect(device);
        let text: string;
        if (result.disconnected.length === 0) {
          text = `No active connection${device !== undefined ? ` for "${device}"` : ""}. Active connections: ${result.activeConnections}.`;
        } else {
          const names = result.disconnected
            .map((entry) => `${sanitizeDisplayText(entry.name)} [${sanitizeDisplayText(entry.id)}]`)
            .join(", ");
          text = `Disconnected: ${names}. Active connections: ${result.activeConnections}.`;
        }
        return {
          content: [{ type: "text", text }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "bridge_kill_switch",
      'Engage or release the local kill switch. Engaging immediately blocks every further action, disconnects active phone control sessions, and shows as engaged in bridge_status. Release does not reconnect: call bridge_connect again. Sent actions and their results are recorded in the local action audit log.',
      {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["engage", "release"],
            description: "engage (default) blocks actions and disconnects; release allows actions again.",
          },
          reason: { type: "string", description: "Optional short reason recorded in status and the audit log (engage only)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["action", "reason"], "bridge_kill_switch");
        const action = optionalStringArg(args, "action", { maxChars: 16 }) ?? "engage";
        if (action !== "engage" && action !== "release") {
          throw new BridgeError("invalid_argument", 'action must be "engage" or "release"');
        }
        const reason = optionalStringArg(args, "reason", { maxChars: 200 });
        if (action === "release") {
          const killSwitch = this.bridge.releaseKillSwitch();
          return {
            content: [
              {
                type: "text",
                text: "Kill switch released. Actions are allowed again after bridge_connect.",
              },
            ],
            structuredContent: asStructured({ killSwitch }),
          };
        }
        const result = await this.bridge.engageKillSwitch(reason);
        const names = result.disconnected
          .map((entry) => `${sanitizeDisplayText(entry.name)} [${sanitizeDisplayText(entry.id)}]`)
          .join(", ");
        const text = `Kill switch ENGAGED${reason !== undefined ? ` (${sanitizeDisplayText(reason, 200)})` : ""}. Further actions and new control connections are blocked. ${
          result.disconnected.length > 0 ? `Disconnected: ${names}.` : "No control session was active."
        } Active connections: ${result.activeConnections}. Release with bridge_kill_switch action "release", then bridge_connect.`;
        return {
          content: [{ type: "text", text }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_state",
      "Return the current materialized Eye state for the phone: app, screen, focused node, visible text, interactive nodes with stable refs (use these with eye_act), OCR text, frame metadata, timestamp, and seq. Call eye_start first.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "eye_state");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = this.bridge.eyeState(device);
        return {
          content: [{ type: "text", text: formatEyeStateText(result.state, result.device.name) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_watch",
      "Wait up to timeoutMs for an Eye change (or any change after sinceSeq/sinceRevision) and return the latest diff plus current state, or time out. Event-driven, no polling. Omit cursors to wait for the next change.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          sinceSeq: { type: "integer", minimum: 0, description: "Only return once the phone sequence advances past this value." },
          sinceRevision: { type: "integer", minimum: 0, description: "Only return once the Eye state revision advances past this value." },
          timeoutMs: {
            type: "integer",
            minimum: 0,
            maximum: EYE_WATCH_MAX_TIMEOUT_MS,
            description: `Maximum wait in ms (default ${EYE_WATCH_DEFAULT_TIMEOUT_MS}).`,
          },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "sinceSeq", "sinceRevision", "timeoutMs"], "eye_watch");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const sinceSeq = optionalIntegerArg(args, "sinceSeq", 0, Number.MAX_SAFE_INTEGER);
        const sinceRevision = optionalIntegerArg(args, "sinceRevision", 0, Number.MAX_SAFE_INTEGER);
        const timeoutMs = optionalIntegerArg(args, "timeoutMs", 0, EYE_WATCH_MAX_TIMEOUT_MS);
        const result = await this.bridge.eyeWatch(device, {
          ...(sinceSeq !== undefined ? { sinceSeq } : {}),
          ...(sinceRevision !== undefined ? { sinceRevision } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return {
          content: [{ type: "text", text: formatEyeWatchText(result) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_act",
      "Perform an action (tap, longPress, swipe, type, scroll, focus, back, home, recents, launchApp, openUrl, notificationShade, imeAction) using a stable ref from eye_state or coordinates, wait for the UI to settle, and return the resulting diff and current state in one turn. v1.2 actions are capability gated: the phone must advertise launch-app/open-url/notification-shade/ime-action. Use settleTimeoutMs for slower transitions.",
      EYE_ACT_SCHEMA,
      async (args) => {
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const input = parseEyeActInput(args, { ignoreKeys: ["device"] });
        const result = await this.bridge.eyeAct(device, input);
        return {
          content: [{ type: "text", text: formatEyeActText(result) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_clip",
      "Return a clip of the last N seconds (1-60) of phone activity: JPEG keyframes (also returned as image blocks), OCR regions, a chronology transcript, timeline, and current materialized state.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          seconds: { type: "integer", minimum: EYE_CLIP_MIN_SECONDS, maximum: EYE_CLIP_MAX_SECONDS, description: "Window length in seconds (default 10)." },
          maxKeyframes: { type: "integer", minimum: 1, maximum: EYE_CLIP_MAX_KEYFRAMES, description: "Maximum keyframes to include (default 4)." },
          includeFrames: { type: "boolean", description: "Include JPEG keyframe image blocks (default true)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "seconds", "maxKeyframes", "includeFrames"], "eye_clip");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const seconds = optionalIntegerArg(args, "seconds", EYE_CLIP_MIN_SECONDS, EYE_CLIP_MAX_SECONDS);
        const maxKeyframes = optionalIntegerArg(args, "maxKeyframes", 1, EYE_CLIP_MAX_KEYFRAMES);
        const includeFrames = optionalBooleanArg(args, "includeFrames");
        const result = this.bridge.eyeClip(device, {
          ...(seconds !== undefined ? { seconds } : {}),
          ...(maxKeyframes !== undefined ? { maxKeyframes } : {}),
          ...(includeFrames !== undefined ? { includeFrames } : {}),
        });
        const content: McpContent[] = [{ type: "text", text: formatEyeClipText(result) }];
        const keyframes = result.keyframes.map((keyframe) => {
          const { dataBase64, ...meta } = keyframe;
          if (dataBase64 !== undefined) {
            content.push({ type: "image", data: dataBase64, mimeType: "image/jpeg" });
          }
          return meta;
        });
        return {
          content,
          structuredContent: asStructured({ ...result, keyframes }),
        };
      },
    );

    this.register(
      "eye_video",
      "Export an MP4 segment of the last N seconds (1-60) from the encoded-frame ring for video-native models. Requires FFmpeg 6+ on PATH (or CLOPSIE_FFMPEG), or an injected encoder. The file is written to the configured Eye output directory.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          seconds: { type: "integer", minimum: 1, maximum: EYE_CLIP_MAX_SECONDS, description: "Segment length in seconds (default 10)." },
          fps: { type: "integer", minimum: EYE_VIDEO_MIN_FPS, maximum: EYE_VIDEO_MAX_FPS, description: `Output frame rate (default ${EYE_VIDEO_DEFAULT_FPS}).` },
          includeData: { type: "boolean", description: "Embed MP4 bytes as an MCP resource block when under the embed limit (default true)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "seconds", "fps", "includeData"], "eye_video");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const seconds = optionalIntegerArg(args, "seconds", 1, EYE_CLIP_MAX_SECONDS);
        const fps = optionalIntegerArg(args, "fps", EYE_VIDEO_MIN_FPS, EYE_VIDEO_MAX_FPS);
        const includeData = optionalBooleanArg(args, "includeData");
        const result = await this.bridge.eyeVideo(device, {
          ...(seconds !== undefined ? { seconds } : {}),
          ...(fps !== undefined ? { fps } : {}),
          ...(includeData !== undefined ? { includeData } : {}),
        });
        const { dataBase64, ...meta } = result;
        const content: McpContent[] = [{ type: "text", text: formatEyeVideoText(result) }];
        if (dataBase64 !== undefined) {
          content.push({
            type: "resource",
            resource: {
              uri: pathToFileURL(result.path).href,
              mimeType: "video/mp4",
              blob: dataBase64,
            },
          });
        }
        return {
          content,
          structuredContent: asStructured({ ...meta, dataEmbedded: dataBase64 !== undefined }),
        };
      },
    );

    this.register(
      "eye_ask",
      "Ask a question over the current materialized Eye state using the optional local model provider. Defaults to the built-in deterministic local extractive provider; only loopback local model endpoints are allowed, never hosted calls.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          question: { type: "string", description: "Question about the current phone state." },
          timeoutMs: {
            type: "integer",
            minimum: EYE_ASK_MIN_TIMEOUT_MS,
            maximum: EYE_ASK_MAX_TIMEOUT_MS,
            description: `Local model timeout in ms (default ${EYE_ASK_DEFAULT_TIMEOUT_MS}).`,
          },
        },
        required: ["question"],
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "question", "timeoutMs"], "eye_ask");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const question = requiredStringArg(args, "question", { maxChars: EYE_ASK_MAX_QUESTION_CHARS });
        const timeoutMs = optionalIntegerArg(args, "timeoutMs", EYE_ASK_MIN_TIMEOUT_MS, EYE_ASK_MAX_TIMEOUT_MS);
        const result = await this.bridge.eyeAsk(device, question, {
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return {
          content: [{ type: "text", text: formatEyeAskText(result) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_status",
      "Show Eye daemon lifecycle status: running/stopped, device, buffers (5-minute event log, 60-second frame ring), OCR cache hits/misses, stable refs, and local ask/video providers. Works even when Eye is stopped.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "eye_status");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = this.bridge.eyeStatus(device);
        return {
          content: [{ type: "text", text: formatEyeStatusText(result) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_start",
      "Start the Eye daemon for the connected phone: enables screenshot streaming, materializes stable-ref state, and starts the 5-minute event log, 60-second frame ring, and OCR cache. Call bridge_connect first.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          maxFps: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_FPS_LIMIT, description: "Screenshot stream rate (default keeps the current subscription, normally 5)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "maxFps"], "eye_start");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const maxFps = optionalIntegerArg(args, "maxFps", 1, BRIDGE_MAX_FPS_LIMIT);
        const result = await this.bridge.eyeStart(device, { ...(maxFps !== undefined ? { maxFps } : {}) });
        return {
          content: [{ type: "text", text: formatEyeStartText(result) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "eye_stop",
      "Stop the Eye daemon for a phone and clear its buffers (event log, frame ring, OCR cache). The bridge connection stays open; call eye_start to start Eye again.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "eye_stop");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = this.bridge.eyeStop(device);
        return {
          content: [{ type: "text", text: formatEyeStopText(result) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.registerPhoneRunTool();
  }

  private registerPhoneRunTool(): void {
    this.register(
      "phone_run",
      PHONE_RUN_DESCRIPTION,
      PHONE_RUN_SCHEMA,
      async (args) => {
        rejectUnknownArgs(
          args,
          ["device", "script", "dryRun", "stopOnFailure", "maxSteps"],
          "phone_run",
        );
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const script = requiredStringArg(args, "script", { maxChars: PHONE_RUN_MAX_SCRIPT_BYTES });
        const dryRun = optionalBooleanArg(args, "dryRun") ?? false;
        const stopOnFailure = optionalBooleanArg(args, "stopOnFailure") ?? true;
        const maxSteps =
          optionalIntegerArg(args, "maxSteps", 1, PHONE_RUN_MAX_STEPS) ?? PHONE_RUN_DEFAULT_MAX_STEPS;
        const result = await executePhoneRun(this.bridge, {
          script,
          ...(device !== undefined ? { device } : {}),
          dryRun,
          stopOnFailure,
          maxSteps,
          weak: this.profile === "weak",
        });
        return {
          content: [{ type: "text", text: formatPhoneRunText(result) }],
          structuredContent: asStructured(result),
          isError: !result.ok,
        };
      },
    );
  }

  /**
   * Weak profile: 9 phone_* tools that wrap the existing bridge and Eye calls.
   * The raw and Eye names stay hidden; eye_ask and eye_video are full-profile
   * only (a provider failure mode and FFmpeg respectively add no control
   * capability). phone_connect and phone_disconnect make the lifecycle one call.
   */
  private registerWeakTools(): void {
    this.register(
      "phone_devices",
      "List paired Android phones with connection state, known LAN/ADB endpoints, cached snapshot metadata, and transport health. Start here; pair first with `clopsie link pair`.",
      EMPTY_SCHEMA,
      async (args) => {
        rejectUnknownArgs(args, [], "phone_devices");
        const listing = this.bridge.listDevices();
        return {
          content: [{ type: "text", text: formatDevicesListing(listing) }],
          structuredContent: asStructured(listing),
        };
      },
    );

    this.register(
      "phone_connect",
      "Connect to a paired phone, subscribe, wait for the first snapshot, and start Eye in one call. All-or-nothing: if Eye fails to start, the bridge disconnects and the Eye error is returned.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          transport: { type: "string", enum: ["auto", "adb", "lan"], description: "Endpoint preference (default auto)." },
          maxFps: { type: "integer", minimum: 1, maximum: BRIDGE_MAX_FPS_LIMIT, description: "Frame stream rate for Eye (default 5)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "transport", "maxFps"], "phone_connect");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const transport = optionalStringArg(args, "transport", { maxChars: 16 });
        if (transport !== undefined && transport !== "auto" && transport !== "adb" && transport !== "lan") {
          throw new BridgeError("invalid_argument", 'transport must be "auto", "adb", or "lan"');
        }
        const maxFps = optionalIntegerArg(args, "maxFps", 1, BRIDGE_MAX_FPS_LIMIT);
        const connection = await this.bridge.connect(device, {
          ...(transport !== undefined ? { transport: transport as "auto" | "adb" | "lan" } : {}),
          ...(maxFps !== undefined ? { maxFps } : {}),
        });
        let eye: EyeStartResult;
        try {
          eye = await this.bridge.eyeStart(connection.device.id, {
            ...(maxFps !== undefined ? { maxFps } : {}),
          });
        } catch (error) {
          // All-or-nothing: never leave a connected bridge without the Eye half.
          try {
            await this.bridge.disconnect(connection.device.id);
          } catch (cleanupError) {
            throw attachCleanupFailure(error, cleanupError);
          }
          throw error;
        }
        const endpointSerial =
          connection.endpoint.serial !== undefined ? ` (${sanitizeDisplayText(connection.endpoint.serial)})` : "";
        const text = `Connected to ${sanitizeDisplayText(connection.device.name)} [${sanitizeDisplayText(connection.device.id)}] via ${connection.transport} ${sanitizeDisplayText(connection.endpoint.host)}:${connection.endpoint.port}${endpointSerial} | ${connection.latencyMs} ms | protocol ${connection.phone.protocol}\n${formatEyeStartText(eye, { weak: true })}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: asStructured({ device: eye.device, connection, eye }),
        };
      },
    );

    this.register(
      "phone_observe",
      "Observe the phone: with no sinceRevision or timeoutMs, return the current materialized state (app, focused node, visible text, interactive nodes with stable E refs). With sinceRevision or timeoutMs, wait up to the timeout (default 15000, max 60000) for a change and return the diff plus state. One shape either way.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          sinceRevision: { type: "integer", minimum: 0, description: "Return once the Eye revision advances past this value." },
          timeoutMs: {
            type: "integer",
            minimum: 0,
            maximum: EYE_WATCH_MAX_TIMEOUT_MS,
            description: `Maximum wait in ms (default ${EYE_WATCH_DEFAULT_TIMEOUT_MS}).`,
          },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "sinceRevision", "timeoutMs"], "phone_observe");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const sinceRevision = optionalIntegerArg(args, "sinceRevision", 0, Number.MAX_SAFE_INTEGER);
        const timeoutMs = optionalIntegerArg(args, "timeoutMs", 0, EYE_WATCH_MAX_TIMEOUT_MS);
        if (sinceRevision === undefined && timeoutMs === undefined) {
          const result = this.bridge.eyeState(device);
          const shaped = {
            device: result.device,
            state: result.state,
            changed: false,
            timedOut: false,
            diff: null,
            sinceSeq: null,
            sinceRevision: null,
            revision: result.state.revision,
            seq: result.state.seq,
            timestamp: result.state.timestamp,
          };
          return {
            content: [
              { type: "text", text: formatEyeStateText(result.state, result.device.name, { weak: true }) },
            ],
            structuredContent: asStructured(shaped),
          };
        }
        const result = await this.bridge.eyeWatch(device, {
          ...(sinceRevision !== undefined ? { sinceRevision } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return {
          content: [{ type: "text", text: formatEyeWatchText(result, { weak: true }) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "phone_act",
      "Perform one action (tap, longPress, swipe, type, scroll, focus, back, home, recents, launchApp, openUrl, notificationShade, imeAction), wait for the UI to settle, and return the resulting diff and current state. v1.2 actions require the connected phone to advertise the matching capability; otherwise phone_act returns unsupported without sending.",
      PHONE_ACT_SCHEMA,
      async (args) => {
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const input = parseEyeActInput(args, { ignoreKeys: ["device"] });
        const result = await this.bridge.eyeAct(device, input);
        return {
          content: [{ type: "text", text: formatEyeActText(result, { weak: true }) }],
          structuredContent: asStructured(result),
        };
      },
    );

    this.register(
      "phone_screenshot",
      "Request one fresh JPEG frame from the phone and return it as an image plus metadata. Use when pixels decide the question.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "phone_screenshot");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const result = await this.bridge.screenshot(device);
        const base64 = result.screenshot.data.toString("base64");
        return {
          content: [
            { type: "text", text: `${formatScreenshotMeta(result.meta)} | device ${sanitizeDisplayText(result.device.name)}` },
            { type: "image", data: base64, mimeType: "image/jpeg" },
          ],
          structuredContent: asStructured({ device: result.device, ...result.meta }),
        };
      },
    );

    this.register(
      "phone_clip",
      "Return a clip of the last 1-10 seconds of phone activity: JPEG keyframes (also image blocks), OCR regions, a chronology transcript, timeline, and current state. No video or FFmpeg.",
      {
        type: "object",
        properties: {
          device: DEVICE_PROPERTY,
          seconds: { type: "integer", minimum: EYE_CLIP_MIN_SECONDS, maximum: PHONE_CLIP_MAX_SECONDS, description: "Window length in seconds (default 10)." },
          maxKeyframes: { type: "integer", minimum: 1, maximum: PHONE_CLIP_MAX_KEYFRAMES, description: "Maximum keyframes to include (default 4)." },
        },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device", "seconds", "maxKeyframes"], "phone_clip");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const seconds = optionalIntegerArg(args, "seconds", EYE_CLIP_MIN_SECONDS, PHONE_CLIP_MAX_SECONDS);
        const maxKeyframes = optionalIntegerArg(args, "maxKeyframes", 1, PHONE_CLIP_MAX_KEYFRAMES);
        const result = this.bridge.eyeClip(device, {
          ...(seconds !== undefined ? { seconds } : {}),
          ...(maxKeyframes !== undefined ? { maxKeyframes } : {}),
        });
        const content: McpContent[] = [
          {
            type: "text",
            text: formatEyeClipText(result, { maxSeconds: PHONE_CLIP_MAX_SECONDS, weak: true }),
          },
        ];
        const keyframes = result.keyframes.map((keyframe) => {
          const { dataBase64, ...meta } = keyframe;
          if (dataBase64 !== undefined) {
            content.push({ type: "image", data: dataBase64, mimeType: "image/jpeg" });
          }
          return meta;
        });
        return {
          content,
          structuredContent: asStructured({ ...result, keyframes }),
        };
      },
    );

    this.register(
      "phone_status",
      "One-line diagnostics: bridge version, contract, connections, paired phones, kill switch, ADB, and Eye daemon state. Bridge and Eye details are merged in structured content; an Eye error is reported inline instead of failing the call.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "phone_status");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        const bridgeStatus = this.bridge.status();
        let eye: EyeStatusResult | { error: { code: string; message: string } } = {
          error: { code: "state_error", message: "Eye status unavailable" },
        };
        let eyeText = "status unavailable";
        try {
          const eyeStatus = this.bridge.eyeStatus(device);
          eye = eyeStatus;
          eyeText =
            eyeStatus.running && eyeStatus.daemon !== null
              ? `running rev ${eyeStatus.daemon.revision} seq ${eyeStatus.daemon.seq} frames ${eyeStatus.daemon.frameRing.frames}`
              : "not running";
        } catch (error) {
          const mapped = toBridgeError(error, "state_error");
          eye = { error: { code: mapped.code, message: mapped.message } };
          eyeText = `error ${mapped.code}`;
        }
        const adbAvailable =
          bridgeStatus.adb.available === null ? "unknown" : bridgeStatus.adb.available ? "yes" : "no";
        const text =
          `Clopsie Agent Bridge ${this.version} | contract v${bridgeStatus.contractVersion} | connections ${bridgeStatus.activeConnections} | phones ${bridgeStatus.devices.length} | kill switch ${bridgeStatus.killSwitch.engaged ? "ENGAGED" : "released"} | ADB ${adbAvailable} | Eye ${eyeText}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: asStructured({ bridge: bridgeStatus, eye }),
        };
      },
    );

    this.register(
      "phone_disconnect",
      "Tear down one phone in one call: stop Eye if it is running (an Eye-not-started error is ignored), then close the bridge connection and release any ADB tunnel.",
      {
        type: "object",
        properties: { device: DEVICE_PROPERTY },
        additionalProperties: false,
      },
      async (args) => {
        rejectUnknownArgs(args, ["device"], "phone_disconnect");
        const device = optionalStringArg(args, "device", { maxChars: 256 });
        let eye: EyeStopResult | null = null;
        let eyeError: { code: string; message: string } | null = null;
        try {
          eye = this.bridge.eyeStop(device);
        } catch (error) {
          const mapped = toBridgeError(error);
          if (mapped.code !== "eye_not_started") {
            eyeError = { code: mapped.code, message: mapped.message };
          }
        }
        const result = await this.bridge.disconnect(device);
        const parts: string[] = [];
        if (result.disconnected.length === 0) {
          parts.push(`No active connection${device !== undefined ? ` for "${device}"` : ""}.`);
        } else {
          const names = result.disconnected
            .map((entry) => `${sanitizeDisplayText(entry.name)} [${sanitizeDisplayText(entry.id)}]`)
            .join(", ");
          parts.push(`Disconnected: ${names}.`);
        }
        if (eye !== null && eye.stopped.length > 0) {
          parts.push(`Stopped Eye daemon for ${eye.stopped.length} phone(s).`);
        } else if (eyeError !== null) {
          parts.push(`Eye teardown error ${eyeError.code}: ${sanitizeDisplayText(eyeError.message, 200)}`);
        } else {
          parts.push("Eye was not running.");
        }
        parts.push(`Active connections: ${result.activeConnections}.`);
        return {
          content: [{ type: "text", text: parts.join(" ") }],
          structuredContent: asStructured({ ...result, eye, eyeError }),
        };
      },
    );

    this.registerPhoneRunTool();
  }

  async handle(message: unknown): Promise<JsonRpcResponse | null> {
    if (Array.isArray(message)) {
      return jsonRpcError(null, -32600, "Invalid Request: batch requests are not supported");
    }
    if (!isRecord(message)) {
      return jsonRpcError(null, -32600, "Invalid Request: message must be an object");
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const rawId = message.id;
    if (hasId && rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
      return jsonRpcError(null, -32600, "Invalid Request: id must be a string, number, or null");
    }
    const id: JsonRpcId = hasId ? (rawId as JsonRpcId) : null;
    if (message.jsonrpc !== "2.0") {
      return jsonRpcError(hasId ? id : null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
    }
    const method = message.method;
    if (typeof method !== "string") {
      return jsonRpcError(hasId ? id : null, -32600, "Invalid Request: method must be a string");
    }

    if (!hasId) {
      if (method === "notifications/initialized") return null;
      if (method === "notifications/cancelled") return null;
      return null;
    }

    try {
      switch (method) {
        case "initialize": {
          const params = message.params;
          const requested =
            isRecord(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
          const protocolVersion =
            requested !== undefined && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
              ? requested
              : FALLBACK_PROTOCOL_VERSION;
          this.initialized = true;
          return jsonRpcSuccess(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "clopsie-agent-bridge", version: this.version },
            instructions: this.profile === "weak" ? WEAK_PROFILE_INSTRUCTIONS : FULL_PROFILE_INSTRUCTIONS,
          });
        }
        case "ping":
          return jsonRpcSuccess(id, {});
        case "tools/list": {
          if (!this.initialized) {
            return jsonRpcError(id, -32002, "Server not initialized; send initialize first");
          }
          return jsonRpcSuccess(id, { tools: this.tools });
        }
        case "tools/call": {
          if (!this.initialized) {
            return jsonRpcError(id, -32002, "Server not initialized; send initialize first");
          }
          const params = message.params;
          if (!isRecord(params) || typeof params.name !== "string") {
            return jsonRpcError(id, -32602, "Invalid params: tools/call requires params.name");
          }
          const name = params.name;
          const handler = this.handlers.get(name);
          if (handler === undefined) {
            return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
          }
          let args: Record<string, unknown>;
          try {
            args = parseToolArgs(params.arguments);
          } catch (error) {
            const mapped = toBridgeError(error, "invalid_argument");
            return jsonRpcSuccess(id, this.errorToolResult(mapped));
          }
          try {
            const payload = await handler(args);
            const result: McpToolResult = {
              content: payload.content,
              structuredContent: payload.structuredContent,
              isError: payload.isError === true,
            };
            return jsonRpcSuccess(id, result);
          } catch (error) {
            const mapped = toBridgeError(error, "internal_error");
            return jsonRpcSuccess(id, this.errorToolResult(mapped));
          }
        }
        case "logging/setLevel":
          return jsonRpcSuccess(id, {});
        default:
          return jsonRpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      const mapped = toBridgeError(error, "internal_error");
      return jsonRpcError(id, -32603, formatBridgeError(mapped));
    }
  }

  private errorToolResult(error: BridgeError): McpToolResult {
    const weak = this.profile === "weak";
    const message = weak ? weakErrorMessage(error) : error.message;
    const hint = weak ? weakBridgeErrorHint(error) : bridgeErrorHint(error);
    const errorBody: Record<string, unknown> = {
      code: error.code,
      message,
      hint,
    };
    if (error.reason !== undefined) errorBody.reason = error.reason;
    if (error.details !== undefined) errorBody.details = error.details;
    return {
      content: [{ type: "text", text: `${error.code}: ${message}\nHint: ${hint}` }],
      structuredContent: { error: errorBody },
      isError: true,
    };
  }
}

export interface McpStdioOptions {
  input: Readable;
  output: Writable;
  bridge: AgentBridge;
  version?: string;
  /** Tool surface profile (default "weak"). */
  profile?: BridgeMcpProfile;
}

export interface McpStdioHandle {
  close(): Promise<void>;
}

/** Serve newline-delimited MCP JSON-RPC on readable/writable streams. */
export function serveMcpStdio(options: McpStdioOptions): McpStdioHandle {
  const server = new McpServer({
    bridge: options.bridge,
    version: options.version,
    profile: options.profile,
  });
  const rl = createInterface({ input: options.input, crlfDelay: Infinity });
  let closed = false;
  let closePromise: Promise<void> | null = null;

  const write = (response: JsonRpcResponse): void => {
    if (closed) return;
    try {
      options.output.write(`${JSON.stringify(response)}\n`);
    } catch {
      // Output closed by client.
    }
  };

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0 || closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      write(
        jsonRpcError(null, -32700, "Parse error: each stdio line must be one complete JSON-RPC message"),
      );
      return;
    }
    try {
      const response = await server.handle(parsed);
      if (response !== null) write(response);
    } catch (error) {
      const mapped = toBridgeError(error, "internal_error");
      write(jsonRpcError(null, -32603, formatBridgeError(mapped)));
    }
  };

  rl.on("line", (line: string) => {
    void handleLine(line);
  });

  const close = async (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closed = true;
    rl.close();
    try {
      options.output.end();
    } catch {
      // Output already ended.
    }
    await options.bridge.close().catch(() => {});
    closePromise = Promise.resolve();
    return closePromise;
  };

  rl.on("close", () => {
    if (!closed) {
      closed = true;
      void options.bridge.close().catch(() => {});
    }
  });

  return { close };
}

export async function runMcpStdioMain(): Promise<McpStdioHandle> {
  const profile = parseBridgeMcpProfile(process.env.CLOPSIE_BRIDGE_PROFILE);
  const bridge = await AgentBridge.create({});
  const handle = serveMcpStdio({ input: process.stdin, output: process.stdout, bridge, profile });
  const shutdown = () => {
    void handle.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return handle;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const current = fileURLToPath(import.meta.url);
    const candidate = resolvePath(entry);
    if (process.platform === "win32") return candidate.toLowerCase() === current.toLowerCase();
    return candidate === current;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void runMcpStdioMain().catch((error: unknown) => {
    const mapped = toBridgeError(error, "internal_error");
    process.stderr.write(`clopsie-agent-bridge failed to start: ${formatBridgeError(mapped)}\n`);
    process.exitCode = 1;
  });
}
