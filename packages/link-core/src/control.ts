/** Strict validation for Link v1 control messages. */

import { ProtocolError } from "./errors.js";
import { isValidFingerprint, isValidSha256 } from "./fingerprint.js";
import {
  LINK_MAX_TEXT_BYTES,
  LINK_PROTOCOL_VERSION,
  type DevicePlatform,
  type LinkControlMessage,
  type LinkDevice,
} from "./protocol.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLATFORMS: ReadonlySet<string> = new Set(["android", "windows", "linux", "macos", "unknown"]);
const MAX_NAME_CHARS = 1024;
const MAX_REASON_CHARS = 1024;
const MAX_MESSAGE_CHARS = 2048;
const MAX_CODE_CHARS = 128;
const MAX_NONCE_CHARS = 256;

export function isUuidString(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new ProtocolError(`invalid control message: ${message}`);
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${field} must be an object`);
  return value;
}

function requireString(
  obj: Record<string, unknown>,
  key: string,
  options: { maxChars?: number; allowEmpty?: boolean } = {},
): string {
  const value = obj[key];
  if (typeof value !== "string") fail(`${key} must be a string`);
  if (!options.allowEmpty && value.length === 0) fail(`${key} must not be empty`);
  if (value.length > (options.maxChars ?? MAX_NAME_CHARS)) fail(`${key} is too long`);
  return value;
}

function optionalString(obj: Record<string, unknown>, key: string, maxChars: number): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail(`${key} must be a string`);
  if (value.length > maxChars) fail(`${key} is too long`);
  return value;
}

function requireNumber(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) fail(`${key} must be a finite number`);
  return value;
}

function requireNonNegativeInteger(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(`${key} must be a non-negative safe integer`);
  }
  return value;
}

function requireUuid(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (!isUuidString(value)) fail(`${key} must be a UUID string`);
  return value;
}

function requireFingerprint(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (!isValidFingerprint(value)) fail(`${key} must be a 64-character hex SHA-256 fingerprint`);
  return value;
}

function requireSha256(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (!isValidSha256(value)) fail(`${key} must be a 64-character hex SHA-256 digest`);
  return value;
}

function requireHex(obj: Record<string, unknown>, key: string, chars: number): string {
  const value = obj[key];
  if (typeof value !== "string" || !new RegExp(`^[0-9a-fA-F]{${chars}}$`).test(value)) {
    fail(`${key} must be ${chars} hex characters`);
  }
  return (value as string).toLowerCase();
}

function requireSpake2Point(obj: Record<string, unknown>, key: string): string {
  const value = requireHex(obj, key, 130);
  if (!value.startsWith("04")) fail(`${key} must be an uncompressed SEC1 P-256 point (0x04 prefix)`);
  return value;
}

export function validateLinkDevice(value: unknown): LinkDevice {
  const obj = requireRecord(value, "device");
  const id = requireString(obj, "id", { maxChars: 128 });
  const name = requireString(obj, "name", { maxChars: 256 });
  const platformValue = requireString(obj, "platform", { maxChars: 32 });
  if (!PLATFORMS.has(platformValue)) fail("device.platform is not a known platform");
  const version = requireString(obj, "version", { maxChars: 128, allowEmpty: true });
  return { id, name, platform: platformValue as DevicePlatform, version };
}

/**
 * Validate and narrow an unknown JSON value to a Link v1 control message.
 * Throws ProtocolError when the value does not match the contract.
 */
export function validateControlMessage(value: unknown): LinkControlMessage {
  const obj = requireRecord(value, "message");
  const type = obj.type;
  if (typeof type !== "string") fail("type must be a string");

  switch (type) {
    case "hello": {
      const protocol = obj.protocol;
      if (protocol !== LINK_PROTOCOL_VERSION) fail(`unsupported protocol version: ${String(protocol)}`);
      const device = validateLinkDevice(obj.device);
      const capabilities = obj.capabilities;
      if (!Array.isArray(capabilities) || capabilities.length > 128) {
        fail("capabilities must be an array of strings");
      }
      const checkedCapabilities: string[] = [];
      for (const capability of capabilities) {
        if (typeof capability !== "string" || capability.length === 0 || capability.length > 128) {
          fail("capabilities must contain non-empty strings");
        }
        checkedCapabilities.push(capability);
      }
      return { type: "hello", protocol: LINK_PROTOCOL_VERSION, device, capabilities: checkedCapabilities };
    }
    case "ping": {
      const nonce = requireString(obj, "nonce", { maxChars: MAX_NONCE_CHARS });
      const sentAt = requireNumber(obj, "sentAt");
      if (sentAt < 0) fail("sentAt must not be negative");
      return { type: "ping", nonce, sentAt };
    }
    case "pong": {
      const nonce = requireString(obj, "nonce", { maxChars: MAX_NONCE_CHARS });
      const sentAt = requireNumber(obj, "sentAt");
      if (sentAt < 0) fail("sentAt must not be negative");
      return { type: "pong", nonce, sentAt };
    }
    case "pair.request": {
      const code = requireString(obj, "code", { maxChars: 64 });
      const device = validateLinkDevice(obj.device);
      const fingerprint = requireFingerprint(obj, "fingerprint");
      return { type: "pair.request", code, device, fingerprint };
    }
    case "pair.spake2": {
      const device = validateLinkDevice(obj.device);
      const fingerprint = requireFingerprint(obj, "fingerprint");
      const message = requireSpake2Point(obj, "message");
      const passwordKind = obj.passwordKind;
      if (passwordKind !== undefined && passwordKind !== "code" && passwordKind !== "secret") {
        fail("passwordKind must be code or secret");
      }
      return {
        type: "pair.spake2",
        device,
        fingerprint,
        message,
        ...(passwordKind !== undefined ? { passwordKind } : {}),
      };
    }
    case "pair.spake2.reply": {
      const device = validateLinkDevice(obj.device);
      const fingerprint = requireFingerprint(obj, "fingerprint");
      const message = requireSpake2Point(obj, "message");
      return { type: "pair.spake2.reply", device, fingerprint, message };
    }
    case "pair.confirm": {
      const mac = requireHex(obj, "mac", 64);
      return { type: "pair.confirm", mac };
    }
    case "pair.accept":
    case "pair.reject": {
      const device = validateLinkDevice(obj.device);
      const fingerprint = requireFingerprint(obj, "fingerprint");
      const reason = optionalString(obj, "reason", MAX_REASON_CHARS);
      if (type === "pair.accept") {
        const macValue = obj.mac;
        if (macValue !== undefined && (typeof macValue !== "string" || !/^[0-9a-fA-F]{64}$/.test(macValue))) {
          fail("mac must be 64 hex characters");
        }
        return {
          type: "pair.accept",
          device,
          fingerprint,
          ...(reason !== undefined ? { reason } : {}),
          ...(macValue !== undefined ? { mac: (macValue as string).toLowerCase() } : {}),
        };
      }
      return { type: "pair.reject", device, fingerprint, ...(reason !== undefined ? { reason } : {}) };
    }
    case "text": {
      const id = requireUuid(obj, "id");
      const body = requireString(obj, "body", { maxChars: Number.MAX_SAFE_INTEGER, allowEmpty: true });
      if (Buffer.byteLength(body, "utf8") > LINK_MAX_TEXT_BYTES) fail("text body exceeds 64 KiB UTF-8");
      const sentAt = requireNumber(obj, "sentAt");
      if (sentAt < 0) fail("sentAt must not be negative");
      return { type: "text", id, body, sentAt };
    }
    case "offer": {
      const transferId = requireUuid(obj, "transferId");
      const name = requireString(obj, "name", { maxChars: MAX_NAME_CHARS });
      const size = requireNonNegativeInteger(obj, "size");
      const sha256 = requireSha256(obj, "sha256");
      const kindValue = obj.kind;
      if (kindValue !== "file" && kindValue !== "bundle-member") fail("kind must be file or bundle-member");
      const bundleId = optionalString(obj, "bundleId", 64);
      if (bundleId !== undefined && !isUuidString(bundleId)) fail("bundleId must be a UUID string");
      if (kindValue === "bundle-member" && bundleId === undefined) fail("bundle-member offer requires bundleId");
      const message: LinkControlMessage = {
        type: "offer",
        transferId,
        name,
        size,
        sha256,
        kind: kindValue,
        ...(bundleId !== undefined ? { bundleId } : {}),
      };
      return message;
    }
    case "accept": {
      const transferId = requireUuid(obj, "transferId");
      const offset = requireNonNegativeInteger(obj, "offset");
      return { type: "accept", transferId, offset };
    }
    case "complete": {
      const transferId = requireUuid(obj, "transferId");
      const sha256 = requireSha256(obj, "sha256");
      return { type: "complete", transferId, sha256 };
    }
    case "done": {
      const transferId = requireUuid(obj, "transferId");
      const path = optionalString(obj, "path", MAX_NAME_CHARS);
      return { type: "done", transferId, ...(path !== undefined ? { path } : {}) };
    }
    case "reject": {
      const transferId = requireUuid(obj, "transferId");
      const reason = requireString(obj, "reason", { maxChars: MAX_REASON_CHARS });
      return { type: "reject", transferId, reason };
    }
    case "cancel": {
      const transferId = requireUuid(obj, "transferId");
      const reason = requireString(obj, "reason", { maxChars: MAX_REASON_CHARS });
      return { type: "cancel", transferId, reason };
    }
    case "error": {
      const code = requireString(obj, "code", { maxChars: MAX_CODE_CHARS });
      const message = requireString(obj, "message", { maxChars: MAX_MESSAGE_CHARS, allowEmpty: true });
      const transferId = obj.transferId;
      if (transferId !== undefined && !isUuidString(transferId)) fail("transferId must be a UUID string");
      return {
        type: "error",
        code,
        message,
        ...(transferId !== undefined ? { transferId: transferId as string } : {}),
      };
    }
    default:
      fail(`unknown control message type: ${type}`);
  }
}
