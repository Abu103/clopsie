/** Strict validators for Agent Bridge v1 messages. Any violation is a protocol error. */

import { validateLaunchPackage, validateOpenUrl, validateShadeMode } from "./action-policy.js";
import { BridgeError } from "./errors.js";
import {
  BRIDGE_DEFAULT_CAPABILITIES,
  BRIDGE_MAX_ACTION_COORDINATE,
  BRIDGE_MAX_ACTION_TEXT_BYTES,
  BRIDGE_MAX_BOUNDS_VALUE,
  BRIDGE_MAX_DURATION_MS,
  BRIDGE_MAX_ERROR_CODE_CHARS,
  BRIDGE_MAX_ERROR_MESSAGE_CHARS,
  BRIDGE_MAX_EVENT_DETAIL_BYTES,
  BRIDGE_MAX_EVENT_NAME_CHARS,
  BRIDGE_MAX_EVENTS_LIMIT,
  BRIDGE_MAX_FLAG_CHARS,
  BRIDGE_MAX_FLAGS,
  BRIDGE_MAX_FPS_LIMIT,
  BRIDGE_MAX_ID_CHARS,
  BRIDGE_MAX_LABEL_CHARS,
  BRIDGE_MAX_NODES,
  BRIDGE_MAX_NONCE_CHARS,
  BRIDGE_MAX_PACKAGE_CHARS,
  BRIDGE_MAX_REF_CHARS,
  BRIDGE_MAX_ROLE_CHARS,
  BRIDGE_MAX_SCREEN_DIMENSION,
  BRIDGE_MAX_SCREENSHOT_BYTES,
  BRIDGE_MAX_TEXT_CHARS,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_REF_PATTERN,
  bridgeActionCapability,
  normalizeBridgeActionErrorCode,
  type BridgeActionMessage,
  type BridgeActionName,
  type BridgeDevice,
  type BridgeJsonValue,
  type BridgeMessage,
  type BridgeNode,
  type BridgeScreen,
  type BridgeScrollDirection,
  type BridgeSnapshotDiff,
  type BridgeSnapshotMessage,
} from "./protocol.js";

export interface BridgeValidationOptions {
  /**
   * Negotiated capability strings the sender may use. Omitted means base v1
   * only: v1.1 fields and scroll/focus actions are rejected as unknown.
   */
  capabilities?: readonly string[];
}

const PLATFORMS = new Set(["android", "windows", "linux", "macos", "unknown"]);
const ACTION_NAMES = new Set<BridgeActionName>([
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
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_SCREENSHOT_BASE64_CHARS = Math.ceil(BRIDGE_MAX_SCREENSHOT_BYTES / 3) * 4;

function capabilitySet(options?: BridgeValidationOptions): ReadonlySet<string> {
  return new Set(options?.capabilities ?? BRIDGE_DEFAULT_CAPABILITIES);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string, reason = "invalid_message"): never {
  throw new BridgeError("protocol_error", `invalid bridge message: ${message}`, { reason });
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], context: string): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) fail(`unexpected field "${key}" in ${context}`);
  }
}

/**
 * Run a shared action-policy validator inside the strict wire validator. The
 * policy throws invalid_argument for tool callers; on the wire the same
 * violation is a fatal protocol_error.
 */
function policyField<T>(validate: () => T): T {
  try {
    return validate();
  } catch (error) {
    if (error instanceof BridgeError) fail(error.message);
    throw error;
  }
}

function requireStringField(
  obj: Record<string, unknown>,
  key: string,
  options: { maxChars?: number; allowEmpty?: boolean } = {},
): string {
  const value = obj[key];
  if (typeof value !== "string") fail(`${key} must be a string`);
  if (!options.allowEmpty && value.length === 0) fail(`${key} must not be empty`);
  if (value.length > (options.maxChars ?? 1024)) fail(`${key} is too long`);
  return value;
}

function requireNonNegativeSafeInteger(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(`${key} must be a non-negative safe integer`);
  }
  return value;
}

function requireTimestamp(obj: Record<string, unknown>, key = "timestamp"): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    fail(`${key} must be a non-negative finite number`);
  }
  return value;
}

function requireDimension(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > BRIDGE_MAX_SCREEN_DIMENSION
  ) {
    fail(`${field} must be an integer between 1 and ${BRIDGE_MAX_SCREEN_DIMENSION}`);
  }
  return value;
}

function requireId(value: unknown, field = "id"): string {
  if (typeof value !== "string" || value.length > BRIDGE_MAX_ID_CHARS || !ID_PATTERN.test(value)) {
    fail(`${field} must be 1-${BRIDGE_MAX_ID_CHARS} safe ASCII identifier characters`);
  }
  return value;
}

export function requireRefValue(value: unknown, field = "ref"): string {
  if (typeof value !== "string" || value.length > BRIDGE_MAX_REF_CHARS || !BRIDGE_REF_PATTERN.test(value)) {
    fail(`${field} must match ${BRIDGE_REF_PATTERN}`);
  }
  return value;
}

export function validateBridgeDevice(value: unknown, field = "device"): BridgeDevice {
  if (!isRecord(value)) fail(`${field} must be an object`);
  rejectUnknownKeys(value, ["id", "name", "platform", "version"], field);
  const id = requireStringField(value, "id", { maxChars: 128 });
  const name = requireStringField(value, "name", { maxChars: 256 });
  const platform = requireStringField(value, "platform", { maxChars: 32 });
  if (!PLATFORMS.has(platform)) fail(`${field}.platform is not a known platform`);
  const version = requireStringField(value, "version", { maxChars: 128, allowEmpty: true });
  return { id, name, platform: platform as BridgeDevice["platform"], version };
}

function validateNodeWithCapabilities(
  value: unknown,
  context: string,
  capabilities: ReadonlySet<string>,
): BridgeNode {
  if (!isRecord(value)) fail(`${context} must be an object`);
  const allowed = ["ref", "role", "label", "flags", "bounds", "parent", "text"];
  if (capabilities.has("node-package")) allowed.push("package");
  rejectUnknownKeys(value, allowed, context);
  const ref = requireRefValue(value.ref, `${context}.ref`);
  const role = requireStringField(value, "role", { maxChars: BRIDGE_MAX_ROLE_CHARS });
  const node: BridgeNode = { ref, role, flags: [], bounds: [0, 0, 0, 0] };

  if (value.flags !== undefined) {
    if (!Array.isArray(value.flags)) fail(`${context}.flags must be an array of strings`);
    if (value.flags.length > BRIDGE_MAX_FLAGS) fail(`${context}.flags has too many entries`);
    const flags: string[] = [];
    for (const flag of value.flags) {
      if (typeof flag !== "string" || flag.length === 0 || flag.length > BRIDGE_MAX_FLAG_CHARS) {
        fail(`${context}.flags must contain non-empty strings up to ${BRIDGE_MAX_FLAG_CHARS} chars`);
      }
      flags.push(flag);
    }
    node.flags = flags;
  }

  if (value.label !== undefined) {
    if (typeof value.label !== "string") fail(`${context}.label must be a string`);
    if (value.label.length > BRIDGE_MAX_LABEL_CHARS) fail(`${context}.label is too long`);
    node.label = value.label;
  }

  if (value.text !== undefined) {
    if (typeof value.text !== "string") fail(`${context}.text must be a string`);
    if (value.text.length > BRIDGE_MAX_TEXT_CHARS) fail(`${context}.text is too long`);
    node.text = value.text;
  }

  if (!Array.isArray(value.bounds) || value.bounds.length !== 4) {
    fail(`${context}.bounds must be [left, top, right, bottom]`);
  }
  const coordinates: number[] = [];
  for (const coordinate of value.bounds) {
    if (
      typeof coordinate !== "number" ||
      !Number.isFinite(coordinate) ||
      Math.abs(coordinate) > BRIDGE_MAX_BOUNDS_VALUE
    ) {
      fail(`${context}.bounds must contain finite numbers within +/-${BRIDGE_MAX_BOUNDS_VALUE}`);
    }
    coordinates.push(coordinate);
  }
  if (coordinates[2] < coordinates[0] || coordinates[3] < coordinates[1]) {
    fail(`${context}.bounds must have right >= left and bottom >= top`);
  }
  node.bounds = [coordinates[0], coordinates[1], coordinates[2], coordinates[3]];

  if (value.parent !== undefined && value.parent !== null) {
    const parent = requireRefValue(value.parent, `${context}.parent`);
    if (parent === ref) fail(`${context}.parent must not reference itself`);
    node.parent = parent;
  }

  if (capabilities.has("node-package") && value.package !== undefined) {
    if (typeof value.package !== "string") fail(`${context}.package must be a string`);
    if (value.package.length === 0 || value.package.length > BRIDGE_MAX_PACKAGE_CHARS) {
      fail(`${context}.package must be 1-${BRIDGE_MAX_PACKAGE_CHARS} chars`);
    }
    node.package = value.package;
  }
  return node;
}

export function validateBridgeNode(
  value: unknown,
  context = "node",
  options?: BridgeValidationOptions,
): BridgeNode {
  return validateNodeWithCapabilities(value, context, capabilitySet(options));
}

/** Validate that a set of nodes forms a single acyclic tree by parent refs. */
export function validateNodeTree(nodes: Iterable<BridgeNode>): Map<string, BridgeNode> {
  const map = new Map<string, BridgeNode>();
  for (const node of nodes) {
    if (map.has(node.ref)) fail(`duplicate node ref "${node.ref}"`);
    map.set(node.ref, node);
  }
  for (const node of map.values()) {
    if (node.parent !== undefined && !map.has(node.parent)) {
      fail(`node "${node.ref}" references missing parent "${node.parent}"`);
    }
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  for (const node of map.values()) {
    if (done.has(node.ref)) continue;
    let current: BridgeNode | undefined = node;
    while (current !== undefined) {
      if (done.has(current.ref)) break;
      if (visiting.has(current.ref)) fail(`node parent cycle at "${current.ref}"`);
      visiting.add(current.ref);
      current = current.parent !== undefined ? map.get(current.parent) : undefined;
    }
    for (const ref of visiting) done.add(ref);
    visiting.clear();
  }
  return map;
}

function validateScreen(value: unknown): BridgeScreen {
  if (!isRecord(value)) fail("screen must be an object");
  rejectUnknownKeys(value, ["width", "height"], "screen");
  return {
    width: requireDimension(value.width, "screen.width"),
    height: requireDimension(value.height, "screen.height"),
  };
}

function validateSnapshotWithCapabilities(
  obj: Record<string, unknown>,
  capabilities: ReadonlySet<string>,
): BridgeSnapshotMessage {
  const allowed = ["type", "seq", "timestamp", "package", "screen", "nodes", "diff"];
  if (capabilities.has("snapshot-truncated")) allowed.push("truncated");
  rejectUnknownKeys(obj, allowed, "snapshot");
  const seq = requireNonNegativeSafeInteger(obj, "seq");
  const timestamp = requireTimestamp(obj);
  const packageName = requireStringField(obj, "package", { maxChars: BRIDGE_MAX_PACKAGE_CHARS });
  const screen = validateScreen(obj.screen);
  if (!Array.isArray(obj.nodes)) fail("nodes must be an array");
  if (obj.nodes.length > BRIDGE_MAX_NODES) fail(`nodes exceeds limit ${BRIDGE_MAX_NODES}`);
  const nodes: BridgeNode[] = [];
  const seenRefs = new Set<string>();
  for (let index = 0; index < obj.nodes.length; index += 1) {
    const node = validateNodeWithCapabilities(obj.nodes[index], `nodes[${index}]`, capabilities);
    if (seenRefs.has(node.ref)) fail(`duplicate node ref "${node.ref}"`);
    seenRefs.add(node.ref);
    nodes.push(node);
  }

  let diff: BridgeSnapshotDiff | undefined;
  if (obj.diff !== undefined) {
    if (!isRecord(obj.diff)) fail("diff must be an object");
    rejectUnknownKeys(obj.diff, ["baseSeq", "removed"], "snapshot.diff");
    const baseSeq = requireNonNegativeSafeInteger(obj.diff, "baseSeq");
    if (!Array.isArray(obj.diff.removed)) fail("diff.removed must be an array of refs");
    if (obj.diff.removed.length > BRIDGE_MAX_NODES) fail("diff.removed exceeds node limit");
    const removed: string[] = [];
    const removedSeen = new Set<string>();
    for (const rawRef of obj.diff.removed) {
      const ref = requireRefValue(rawRef, "diff.removed[]");
      if (!removedSeen.has(ref)) {
        removedSeen.add(ref);
        removed.push(ref);
      }
    }
    diff = { baseSeq, removed };
  } else {
    validateNodeTree(nodes);
  }

  const message: BridgeSnapshotMessage = {
    type: "snapshot",
    seq,
    timestamp,
    package: packageName,
    screen,
    nodes,
  };
  if (diff !== undefined) message.diff = diff;
  if (capabilities.has("snapshot-truncated") && obj.truncated !== undefined) {
    if (typeof obj.truncated !== "boolean") fail("truncated must be a boolean");
    message.truncated = obj.truncated;
  }
  return message;
}

export function validateBridgeSnapshotMessage(
  obj: Record<string, unknown>,
  options?: BridgeValidationOptions,
): BridgeSnapshotMessage {
  return validateSnapshotWithCapabilities(obj, capabilitySet(options));
}

function validateJsonValue(value: unknown, depth: number, field: string): BridgeJsonValue {
  if (depth > 8) fail(`${field} is nested too deeply`);
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`${field} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 1000) fail(`${field} has too many entries`);
    for (const entry of value) validateJsonValue(entry, depth + 1, field);
    return value as BridgeJsonValue[];
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > 256) fail(`${field} has too many keys`);
    for (const key of keys) {
      if (key.length > 128) fail(`${field} has a key longer than 128 chars`);
      validateJsonValue(value[key], depth + 1, field);
    }
    return value as { [key: string]: BridgeJsonValue };
  }
  return fail(`${field} must contain JSON values`);
}

function validateScreenshotData(value: unknown): string {
  if (typeof value !== "string") fail("data must be a base64 string");
  if (value.length === 0 || value.length % 4 !== 0 || value.length > MAX_SCREENSHOT_BASE64_CHARS) {
    fail("data must be valid non-empty base64 within the screenshot size limit");
  }
  if (!BASE64_PATTERN.test(value)) fail("data must be valid base64");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.length > BRIDGE_MAX_SCREENSHOT_BYTES) {
    fail("screenshot data exceeds size limit");
  }
  if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
    fail("screenshot data is not a JPEG");
  }
  return value;
}

function validateCoordinate(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > BRIDGE_MAX_ACTION_COORDINATE
  ) {
    fail(`${field} must be an integer between 0 and ${BRIDGE_MAX_ACTION_COORDINATE}`);
  }
  return value;
}

function validatePointPair(value: unknown, field: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) {
    fail(`${field} must be a [from, to] coordinate pair for swipe`);
  }
  return [validateCoordinate(value[0], `${field}[0]`), validateCoordinate(value[1], `${field}[1]`)];
}

function validateDuration(value: unknown, field = "durationMs"): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > BRIDGE_MAX_DURATION_MS
  ) {
    fail(`${field} must be an integer between 1 and ${BRIDGE_MAX_DURATION_MS}`);
  }
  return value;
}

function validateActionWithCapabilities(
  value: unknown,
  capabilities: ReadonlySet<string>,
): BridgeActionMessage {
  if (!isRecord(value)) fail("action must be an object");
  if (value.type !== "action") fail("type must be action");
  const actionValue = value.action;
  if (typeof actionValue !== "string") fail("action must be a string");
  if (!ACTION_NAMES.has(actionValue as BridgeActionName)) {
    fail(
      "action must be tap, longPress, swipe, type, scroll, focus, back, home, recents, launchApp, openUrl, notificationShade, or imeAction",
    );
  }
  const requiredCapability = bridgeActionCapability(actionValue as BridgeActionName);
  if (requiredCapability !== null && !capabilities.has(requiredCapability)) {
    fail(`action ${actionValue} requires peer capability "${requiredCapability}"`);
  }
  const action = actionValue as BridgeActionName;
  const id = requireId(value.id);

  if (action === "launchApp") {
    rejectUnknownKeys(value, ["type", "id", "action", "package"], "launchApp");
    return {
      type: "action",
      id,
      action,
      package: policyField(() => validateLaunchPackage(value.package)),
    };
  }

  if (action === "openUrl") {
    rejectUnknownKeys(value, ["type", "id", "action", "url"], "openUrl");
    return { type: "action", id, action, url: policyField(() => validateOpenUrl(value.url)) };
  }

  if (action === "notificationShade") {
    rejectUnknownKeys(value, ["type", "id", "action", "mode"], "notificationShade");
    return { type: "action", id, action, mode: policyField(() => validateShadeMode(value.mode)) };
  }

  if (action === "imeAction") {
    rejectUnknownKeys(value, ["type", "id", "action"], "imeAction");
    return { type: "action", id, action };
  }

  if (action === "tap" || action === "longPress") {
    rejectUnknownKeys(
      value,
      action === "longPress" ? ["type", "id", "action", "ref", "x", "y", "durationMs"] : ["type", "id", "action", "ref", "x", "y"],
      action,
    );
    const hasRef = value.ref !== undefined;
    const hasX = value.x !== undefined;
    const hasY = value.y !== undefined;
    if (hasRef && (hasX || hasY)) fail(`${action} must use ref or x/y, not both`);
    const message: BridgeActionMessage = { type: "action", id, action };
    if (hasRef) {
      message.ref = requireRefValue(value.ref);
    } else if (hasX && hasY) {
      message.x = validateCoordinate(value.x, "x");
      message.y = validateCoordinate(value.y, "y");
    } else {
      fail(`${action} requires ref or both x and y`);
    }
    if (action === "longPress" && value.durationMs !== undefined) {
      message.durationMs = validateDuration(value.durationMs);
    }
    return message;
  }

  if (action === "swipe") {
    rejectUnknownKeys(value, ["type", "id", "action", "x", "y", "durationMs"], "swipe");
    const message: BridgeActionMessage = {
      type: "action",
      id,
      action,
      x: validatePointPair(value.x, "x"),
      y: validatePointPair(value.y, "y"),
    };
    if (value.durationMs !== undefined) message.durationMs = validateDuration(value.durationMs);
    return message;
  }

  if (action === "type") {
    rejectUnknownKeys(value, ["type", "id", "action", "text", "ref"], "type");
    if (typeof value.text !== "string") fail("type action requires text");
    if (Buffer.byteLength(value.text, "utf8") > BRIDGE_MAX_ACTION_TEXT_BYTES) {
      fail(`type action text exceeds ${BRIDGE_MAX_ACTION_TEXT_BYTES} bytes UTF-8`);
    }
    const message: BridgeActionMessage = { type: "action", id, action, text: value.text };
    if (value.ref !== undefined) message.ref = requireRefValue(value.ref);
    return message;
  }

  if (action === "scroll") {
    rejectUnknownKeys(value, ["type", "id", "action", "direction", "ref", "x", "y"], "scroll");
    if (typeof value.direction !== "string" || !SCROLL_DIRECTIONS.has(value.direction as BridgeScrollDirection)) {
      fail("scroll direction must be forward, backward, left, or right");
    }
    const hasRef = value.ref !== undefined;
    const hasX = value.x !== undefined;
    const hasY = value.y !== undefined;
    if (hasRef && (hasX || hasY)) fail("scroll must use ref or x/y anchor, not both");
    if (hasX !== hasY) fail("scroll requires both x and y for an anchor");
    const message: BridgeActionMessage = {
      type: "action",
      id,
      action,
      direction: value.direction as BridgeScrollDirection,
    };
    if (hasRef) {
      message.ref = requireRefValue(value.ref);
    } else if (hasX && hasY) {
      message.x = validateCoordinate(value.x, "x");
      message.y = validateCoordinate(value.y, "y");
    }
    return message;
  }

  if (action === "focus") {
    rejectUnknownKeys(value, ["type", "id", "action", "ref"], "focus");
    if (value.ref === undefined) fail("focus action requires ref");
    return { type: "action", id, action, ref: requireRefValue(value.ref) };
  }

  rejectUnknownKeys(value, ["type", "id", "action"], action);
  return { type: "action", id, action };
}

export function validateBridgeActionMessage(
  value: unknown,
  options?: BridgeValidationOptions,
): BridgeActionMessage {
  return validateActionWithCapabilities(value, capabilitySet(options));
}

/**
 * Validate and narrow an unknown value to an Agent Bridge v1 message.
 * Throws BridgeError with code "protocol_error" on any mismatch.
 */
export function validateBridgeMessage(value: unknown, options?: BridgeValidationOptions): BridgeMessage {
  if (!isRecord(value)) fail("message must be an object");
  const type = value.type;
  if (typeof type !== "string") fail("type must be a string");
  const capabilities = capabilitySet(options);

  switch (type) {
    case "hello": {
      rejectUnknownKeys(value, ["type", "protocol", "device", "capabilities"], "hello");
      if (value.protocol !== BRIDGE_PROTOCOL_VERSION) {
        fail(`unsupported protocol version: ${String(value.protocol)}`);
      }
      const device = validateBridgeDevice(value.device);
      if (!Array.isArray(value.capabilities) || value.capabilities.length > 64) {
        fail("capabilities must be an array of up to 64 strings");
      }
      const advertisedCapabilities: string[] = [];
      for (const capability of value.capabilities) {
        if (typeof capability !== "string" || capability.length === 0 || capability.length > 128) {
          fail("capabilities must contain non-empty strings up to 128 chars");
        }
        advertisedCapabilities.push(capability);
      }
      return {
        type: "hello",
        protocol: BRIDGE_PROTOCOL_VERSION,
        device,
        capabilities: advertisedCapabilities,
      };
    }
    case "subscribe": {
      rejectUnknownKeys(value, ["type", "includeScreenshots", "maxFps", "maxEvents"], "subscribe");
      if (typeof value.includeScreenshots !== "boolean") {
        fail("includeScreenshots must be a boolean");
      }
      if (
        typeof value.maxFps !== "number" ||
        !Number.isSafeInteger(value.maxFps) ||
        value.maxFps < 1 ||
        value.maxFps > BRIDGE_MAX_FPS_LIMIT
      ) {
        fail(`maxFps must be an integer between 1 and ${BRIDGE_MAX_FPS_LIMIT}`);
      }
      if (
        typeof value.maxEvents !== "number" ||
        !Number.isSafeInteger(value.maxEvents) ||
        value.maxEvents < 1 ||
        value.maxEvents > BRIDGE_MAX_EVENTS_LIMIT
      ) {
        fail(`maxEvents must be an integer between 1 and ${BRIDGE_MAX_EVENTS_LIMIT}`);
      }
      return {
        type: "subscribe",
        includeScreenshots: value.includeScreenshots,
        maxFps: value.maxFps,
        maxEvents: value.maxEvents,
      };
    }
    case "snapshot":
      return validateSnapshotWithCapabilities(value, capabilities);
    case "event": {
      rejectUnknownKeys(value, ["type", "seq", "timestamp", "event", "package", "detail"], "event");
      const seq = requireNonNegativeSafeInteger(value, "seq");
      const timestamp = requireTimestamp(value);
      const event = requireStringField(value, "event", { maxChars: BRIDGE_MAX_EVENT_NAME_CHARS });
      const packageName = requireStringField(value, "package", { maxChars: BRIDGE_MAX_PACKAGE_CHARS });
      let detail: BridgeJsonValue | undefined;
      if (value.detail !== undefined) {
        detail = validateJsonValue(value.detail, 0, "detail");
        if (Buffer.byteLength(JSON.stringify(detail), "utf8") > BRIDGE_MAX_EVENT_DETAIL_BYTES) {
          fail(`detail exceeds ${BRIDGE_MAX_EVENT_DETAIL_BYTES} bytes`);
        }
      }
      const message: Extract<BridgeMessage, { type: "event" }> = {
        type: "event",
        seq,
        timestamp,
        event,
        package: packageName,
      };
      if (detail !== undefined) message.detail = detail;
      return message;
    }
    case "screenshot": {
      const allowed = ["type", "seq", "timestamp", "format", "width", "height", "data"];
      if (capabilities.has("capture-id")) allowed.push("captureId");
      rejectUnknownKeys(value, allowed, "screenshot");
      const seq = requireNonNegativeSafeInteger(value, "seq");
      const timestamp = requireTimestamp(value);
      if (value.format !== "jpeg") fail('format must be "jpeg"');
      const width = requireDimension(value.width, "width");
      const height = requireDimension(value.height, "height");
      const data = validateScreenshotData(value.data);
      const message: Extract<BridgeMessage, { type: "screenshot" }> = {
        type: "screenshot",
        seq,
        timestamp,
        format: "jpeg",
        width,
        height,
        data,
      };
      if (capabilities.has("capture-id") && value.captureId !== undefined) {
        message.captureId = requireId(value.captureId, "captureId");
      }
      return message;
    }
    case "capture": {
      rejectUnknownKeys(value, ["type", "id"], "capture");
      return { type: "capture", id: requireId(value.id) };
    }
    case "action":
      return validateActionWithCapabilities(value, capabilities);
    case "action.result": {
      const allowed = ["type", "id", "ok", "error"];
      if (capabilities.has("action-error-code")) allowed.push("code", "elapsedMs");
      rejectUnknownKeys(value, allowed, "action.result");
      const id = requireId(value.id);
      if (typeof value.ok !== "boolean") fail("ok must be a boolean");
      let error: string | undefined;
      if (value.error !== undefined) {
        if (typeof value.error !== "string" || value.error.length > BRIDGE_MAX_ERROR_MESSAGE_CHARS) {
          fail(`error must be a string up to ${BRIDGE_MAX_ERROR_MESSAGE_CHARS} chars`);
        }
        error = value.error;
      }
      const message: Extract<BridgeMessage, { type: "action.result" }> = { type: "action.result", id, ok: value.ok };
      if (error !== undefined) message.error = error;
      if (capabilities.has("action-error-code")) {
        if (value.code !== undefined) {
          if (
            typeof value.code !== "string" ||
            value.code.length === 0 ||
            value.code.length > BRIDGE_MAX_ERROR_CODE_CHARS
          ) {
            fail(`code must be a non-empty string up to ${BRIDGE_MAX_ERROR_CODE_CHARS} chars`);
          }
          message.code = normalizeBridgeActionErrorCode(value.code);
        }
        if (value.elapsedMs !== undefined) {
          message.elapsedMs = requireNonNegativeSafeInteger(value, "elapsedMs");
        }
      }
      return message;
    }
    case "ping":
    case "pong": {
      rejectUnknownKeys(value, ["type", "nonce"], type);
      const nonce = requireStringField(value, "nonce", { maxChars: BRIDGE_MAX_NONCE_CHARS });
      return type === "ping" ? { type: "ping", nonce } : { type: "pong", nonce };
    }
    case "error": {
      rejectUnknownKeys(value, ["type", "code", "message"], "error");
      const code = requireStringField(value, "code", { maxChars: BRIDGE_MAX_ERROR_CODE_CHARS });
      const message = requireStringField(value, "message", { maxChars: BRIDGE_MAX_ERROR_MESSAGE_CHARS });
      return { type: "error", code, message };
    }
    default:
      return fail(`unknown message type "${type}"`);
  }
}
