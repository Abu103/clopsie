/** Self-signed per-device ECDSA P-256 certificate generation using node:crypto only. */

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign as cryptoSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, writeFileAtomic } from "./atomic.js";
import { LinkError } from "./errors.js";
import { normalizeFingerprint } from "./fingerprint.js";

export interface DeviceIdentity {
  privateKeyPem: string;
  certificatePem: string;
  /** SHA-256 of the DER certificate as 64 lowercase hex characters. */
  fingerprint: string;
}

export interface SelfSignedIdentityOptions {
  commonName?: string;
  validDays?: number;
  now?: Date;
}

// Minimal DER helpers -------------------------------------------------------

function encodeLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value = Math.floor(value / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

function sequence(...items: Buffer[]): Buffer {
  return tlv(0x30, Buffer.concat(items));
}

function set(...items: Buffer[]): Buffer {
  return tlv(0x31, Buffer.concat(items));
}

function integerBytes(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new LinkError("cert_error", "invalid DER integer");
  const bytes: number[] = [];
  let remaining = value;
  do {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  } while (remaining > 0);
  if ((bytes[0] & 0x80) !== 0) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function positiveInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  let content = bytes.subarray(start);
  if (content.length === 0) content = Buffer.from([0]);
  if ((content[0] & 0x80) !== 0) content = Buffer.concat([Buffer.from([0]), content]);
  return tlv(0x02, content);
}

function base128(value: number): Buffer {
  const parts: number[] = [];
  let remaining = value;
  do {
    parts.unshift(remaining & 0x7f);
    remaining = Math.floor(remaining / 128);
  } while (remaining > 0);
  for (let index = 0; index < parts.length - 1; index += 1) parts[index] |= 0x80;
  return Buffer.from(parts);
}

function oid(dotted: string): Buffer {
  const arcs = dotted.split(".").map((part) => Number(part));
  if (arcs.length < 2 || arcs.some((arc) => !Number.isInteger(arc) || arc < 0)) {
    throw new LinkError("cert_error", `invalid object identifier: ${dotted}`);
  }
  const encoded: Buffer[] = [base128(arcs[0] * 40 + arcs[1])];
  for (let index = 2; index < arcs.length; index += 1) encoded.push(base128(arcs[index]));
  return tlv(0x06, Buffer.concat(encoded));
}

function utf8String(value: string): Buffer {
  return tlv(0x0c, Buffer.from(value, "utf8"));
}

function boolean(value: boolean): Buffer {
  return tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function octetString(value: Buffer): Buffer {
  return tlv(0x04, value);
}

function bitString(value: Buffer, unusedBits = 0): Buffer {
  return tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), value]));
}

function derTime(date: Date): Buffer {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const year = date.getUTCFullYear();
  const month = pad(date.getUTCMonth() + 1);
  const day = pad(date.getUTCDate());
  const hour = pad(date.getUTCHours());
  const minute = pad(date.getUTCMinutes());
  const second = pad(date.getUTCSeconds());
  if (year >= 1950 && year <= 2049) {
    return tlv(0x17, Buffer.from(`${pad(year % 100)}${month}${day}${hour}${minute}${second}Z`, "ascii"));
  }
  return tlv(0x18, Buffer.from(`${pad(year, 4)}${month}${day}${hour}${minute}${second}Z`, "ascii"));
}

function distinguishedName(commonName: string): Buffer {
  const atv = sequence(oid("2.5.4.3"), utf8String(commonName));
  return sequence(set(atv));
}

function extension(extensionOid: string, critical: boolean, value: Buffer): Buffer {
  const parts = [oid(extensionOid)];
  if (critical) parts.push(boolean(true));
  parts.push(octetString(value));
  return sequence(...parts);
}

function pemEncode(label: string, der: Buffer): string {
  const base64 = der.toString("base64");
  const lines: string[] = [];
  for (let index = 0; index < base64.length; index += 64) lines.push(base64.slice(index, index + 64));
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** Extract DER bytes from a PEM or raw DER certificate. */
export function certificateDer(certificate: string | Buffer): Buffer {
  if (Buffer.isBuffer(certificate) && certificate.length > 0 && certificate[0] === 0x30) {
    return certificate;
  }
  const text = Buffer.isBuffer(certificate) ? certificate.toString("utf8") : certificate;
  if (text.includes("BEGIN CERTIFICATE")) {
    const body = text
      .replace(/-----BEGIN CERTIFICATE-----/g, "")
      .replace(/-----END CERTIFICATE-----/g, "")
      .replace(/\s+/g, "");
    return Buffer.from(body, "base64");
  }
  if (Buffer.isBuffer(certificate)) return certificate;
  return Buffer.from(text.replace(/\s+/g, ""), "base64");
}

export function fingerprintOfDer(der: Uint8Array): string {
  return createHash("sha256").update(der).digest("hex");
}

export function fingerprintOfCertificate(certificate: string | Buffer): string {
  return fingerprintOfDer(certificateDer(certificate));
}

/**
 * Generate a new ECDSA P-256 key pair and a self-signed X.509 v3 certificate
 * with basicConstraints=CA:FALSE, digitalSignature keyUsage, and TLS
 * serverAuth/clientAuth extended key usage.
 */
export function createSelfSignedIdentity(options: SelfSignedIdentityOptions = {}): DeviceIdentity {
  const commonName = (options.commonName ?? "clopsie-link-device").trim().slice(0, 64) || "clopsie-link-device";
  const validDays = options.validDays ?? 3650;
  if (!Number.isFinite(validDays) || validDays <= 0) {
    throw new LinkError("cert_error", "validDays must be positive");
  }
  const now = options.now ?? new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + validDays * 24 * 60 * 60 * 1000);

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privateKeyPem = String(privateKey.export({ type: "pkcs8", format: "pem" }));
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  const signatureAlgorithm = sequence(oid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const serial = positiveInteger(randomSerial());
  const name = distinguishedName(commonName);

  const extensions = sequence(
    extension("2.5.29.19", true, sequence()), // basicConstraints: CA false
    extension("2.5.29.15", true, bitString(Buffer.from([0x80]), 7)), // keyUsage: digitalSignature
    extension(
      "2.5.29.37",
      false,
      sequence(
        oid("1.3.6.1.5.5.7.3.1"), // serverAuth
        oid("1.3.6.1.5.5.7.3.2"), // clientAuth
      ),
    ),
  );

  const tbsCertificate = sequence(
    tlv(0xa0, integerBytes(2)), // version v3
    serial,
    signatureAlgorithm,
    name, // issuer (self-signed)
    sequence(derTime(notBefore), derTime(notAfter)),
    name, // subject
    spkiDer,
    tlv(0xa3, extensions),
  );

  const signature = cryptoSign("sha256", tbsCertificate, privateKey);
  const certificate = sequence(tbsCertificate, signatureAlgorithm, bitString(signature));
  return {
    privateKeyPem,
    certificatePem: pemEncode("CERTIFICATE", certificate),
    fingerprint: fingerprintOfDer(certificate),
  };
}

function randomSerial(): Buffer {
  // 16 random bytes, positive integer with the top bit cleared to stay compact.
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return bytes;
}

/** Validate a PEM identity pair loaded from disk. */
export function identityFromPem(privateKeyPem: string, certificatePem: string): DeviceIdentity {
  const fingerprint = normalizeFingerprint(fingerprintOfCertificate(certificatePem));
  try {
    createPrivateKey(privateKeyPem);
  } catch (error) {
    throw new LinkError("identity_invalid", "device private key is not a valid PEM key", { cause: error });
  }
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new LinkError("identity_invalid", "device certificate is not a valid PEM certificate");
  }
  return { privateKeyPem, certificatePem, fingerprint };
}

/**
 * Load the device identity from stateDir, generating and persisting a new
 * self-signed key/certificate pair on first use. Key files are 0600 and
 * written atomically.
 */
export async function loadOrCreateIdentity(
  stateDir: string,
  options: SelfSignedIdentityOptions = {},
): Promise<DeviceIdentity> {
  await ensurePrivateDir(stateDir);
  const keyPath = join(stateDir, "identity.key");
  const certPath = join(stateDir, "identity.crt");
  let keyPem: string | null = null;
  let certPem: string | null = null;
  try {
    keyPem = await readFile(keyPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    certPem = await readFile(certPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (keyPem !== null && certPem !== null) return identityFromPem(keyPem, certPem);
  if (keyPem !== null || certPem !== null) {
    throw new LinkError("identity_incomplete", `state directory has only part of the device identity: ${stateDir}`);
  }
  const identity = createSelfSignedIdentity({ ...options, commonName: options.commonName ?? "clopsie-link-device" });
  await writeFileAtomic(keyPath, identity.privateKeyPem, { mode: 0o600 });
  await writeFileAtomic(certPath, identity.certificatePem, { mode: 0o600 });
  return identity;
}
