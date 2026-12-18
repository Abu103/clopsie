/** Pairing QR payload encoding/parsing with a high-entropy one-time secret. */

import { randomBytes } from "node:crypto";
import { URL, URLSearchParams } from "node:url";
import { LinkError } from "./errors.js";
import { isValidFingerprint, normalizeFingerprint } from "./fingerprint.js";
import { LINK_DEFAULT_PORT, type TransportKind } from "./protocol.js";

export const PAIRING_QR_SCHEME = "clopsie";
export const PAIRING_QR_VERSION = 1 as const;
const MIN_SECRET_BYTES = 16;

export interface PairingQrPayload {
  version: 1;
  host: string;
  port: number;
  fingerprint: string;
  secret: string;
  transport?: TransportKind;
  id?: string;
  name?: string;
}

export type PairingQrInput = Omit<PairingQrPayload, "version"> & { version?: 1 };

export function createPairingSecret(bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < MIN_SECRET_BYTES || bytes > 128) {
    throw new LinkError("pairing_invalid", `pairing secret must be ${MIN_SECRET_BYTES}..128 random bytes`);
  }
  return randomBytes(bytes).toString("base64url");
}

function validateSecret(secret: unknown): string {
  if (typeof secret !== "string" || secret.length < 22 || secret.length > 256 || !/^[A-Za-z0-9_-]+={0,2}$/.test(secret)) {
    throw new LinkError("invalid_qr", "pairing QR secret must be a base64url string of at least 16 random bytes");
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(secret, "base64url");
  } catch {
    throw new LinkError("invalid_qr", "pairing QR secret is not valid base64url");
  }
  if (decoded.length < MIN_SECRET_BYTES) {
    throw new LinkError("invalid_qr", "pairing QR secret must represent at least 16 random bytes");
  }
  return secret;
}

function validateHost(host: unknown): string {
  if (typeof host !== "string") throw new LinkError("invalid_qr", "pairing QR host must be a string");
  const trimmed = host.trim();
  if (trimmed.length === 0 || trimmed.length > 255) throw new LinkError("invalid_qr", "pairing QR host is invalid");
  if (/[\s\u0000\u001f\u007f]/.test(trimmed)) throw new LinkError("invalid_qr", "pairing QR host contains invalid characters");
  if (trimmed.includes("/") || trimmed.includes("@") || trimmed.includes("?")) {
    throw new LinkError("invalid_qr", "pairing QR host must be a hostname or IP address");
  }
  return trimmed;
}

function validatePort(port: unknown): number {
  const value = typeof port === "string" ? Number(port) : port;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new LinkError("invalid_qr", "pairing QR port must be an integer between 1 and 65535");
  }
  return value;
}

function normalizePayload(raw: Record<string, unknown>): PairingQrPayload {
  const versionRaw = raw.version ?? raw.v ?? PAIRING_QR_VERSION;
  const version = typeof versionRaw === "string" ? Number(versionRaw) : versionRaw;
  if (version !== PAIRING_QR_VERSION) {
    throw new LinkError("invalid_qr", `unsupported pairing QR version: ${String(versionRaw)}`);
  }
  const host = validateHost(raw.host);
  const port = validatePort(raw.port ?? LINK_DEFAULT_PORT);
  const fingerprintRaw = raw.fingerprint ?? raw.fp;
  if (!isValidFingerprint(fingerprintRaw)) {
    throw new LinkError("invalid_qr", "pairing QR fingerprint must be a 64-character hex SHA-256");
  }
  const fingerprint = normalizeFingerprint(fingerprintRaw);
  const secret = validateSecret(raw.secret);
  const transportRaw = raw.transport;
  if (transportRaw !== undefined && transportRaw !== "lan" && transportRaw !== "adb") {
    throw new LinkError("invalid_qr", "pairing QR transport must be lan or adb");
  }
  const payload: PairingQrPayload = {
    version: 1,
    host,
    port,
    fingerprint,
    secret,
  };
  if (transportRaw !== undefined) payload.transport = transportRaw;
  if (typeof raw.id === "string" && raw.id.trim().length > 0) payload.id = raw.id.trim();
  if (typeof raw.name === "string" && raw.name.trim().length > 0) payload.name = raw.name.trim();
  return payload;
}

/** Encode host, port, certificate fingerprint, and high-entropy secret as a QR payload URI. */
export function encodePairingQr(input: PairingQrInput): string {
  const payload = normalizePayload({ ...input, version: input.version ?? 1 });
  const params = new URLSearchParams();
  params.set("v", String(PAIRING_QR_VERSION));
  params.set("host", payload.host);
  params.set("port", String(payload.port));
  params.set("fp", payload.fingerprint);
  params.set("secret", payload.secret);
  if (payload.transport) params.set("transport", payload.transport);
  if (payload.id) params.set("id", payload.id);
  if (payload.name) params.set("name", payload.name);
  return `${PAIRING_QR_SCHEME}://pair/v${PAIRING_QR_VERSION}?${params.toString()}`;
}

/** Parse a Clopsie pairing QR payload URI or JSON object/string. */
export function parsePairingQr(input: string | Record<string, unknown>): PairingQrPayload {
  if (typeof input !== "string") {
    if (input && typeof input === "object" && !Array.isArray(input)) return normalizePayload(input);
    throw new LinkError("invalid_qr", "pairing QR payload must be a string or object");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new LinkError("invalid_qr", "pairing QR payload is empty");
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new LinkError("invalid_qr", "pairing QR JSON is malformed");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new LinkError("invalid_qr", "pairing QR JSON must be an object");
    }
    return normalizePayload(parsed as Record<string, unknown>);
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new LinkError("invalid_qr", "pairing QR payload is not a valid URI");
  }
  if (url.protocol !== `${PAIRING_QR_SCHEME}:`) {
    throw new LinkError("invalid_qr", `pairing QR URI must use the ${PAIRING_QR_SCHEME}:// scheme`);
  }
  if (url.hostname !== "pair" && url.hostname !== "") {
    throw new LinkError("invalid_qr", "pairing QR URI must target clopsie://pair");
  }
  if (url.username || url.password) throw new LinkError("invalid_qr", "pairing QR URI must not contain credentials");
  if (url.pathname !== "" && url.pathname !== "/" && url.pathname !== "/v1" && url.pathname !== `/v${PAIRING_QR_VERSION}`) {
    throw new LinkError("invalid_qr", `unsupported pairing QR URI path: ${url.pathname}`);
  }
  const params = url.searchParams;
  const raw: Record<string, unknown> = {
    v: params.get("v") ?? params.get("version") ?? undefined,
    host: params.get("host") ?? undefined,
    port: params.get("port") ?? undefined,
    fp: params.get("fp") ?? params.get("fingerprint") ?? undefined,
    secret: params.get("secret") ?? undefined,
    transport: params.get("transport") ?? undefined,
    id: params.get("id") ?? undefined,
    name: params.get("name") ?? undefined,
  };
  if (raw.host === undefined) throw new LinkError("invalid_qr", "pairing QR payload is missing host");
  if (raw.secret === undefined) throw new LinkError("invalid_qr", "pairing QR payload is missing secret");
  if (raw.fp === undefined) throw new LinkError("invalid_qr", "pairing QR payload is missing fingerprint");
  return normalizePayload(raw);
}

export function pairQrFingerprint(payload: PairingQrPayload): string {
  return normalizeFingerprint(payload.fingerprint);
}
