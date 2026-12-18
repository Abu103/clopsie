/**
 * RFC 9382 SPAKE2 (P-256-SHA256-HKDF-HMAC) with confirmation MACs and an
 * optional numeric SAS. The pairing password/code never crosses the wire;
 * only blinded group elements and confirmation MACs are exchanged.
 */

import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { p256 } from "@noble/curves/nist.js";
import { PairingError } from "./errors.js";

export const SPAKE2_CIPHERSUITE = "SPAKE2-P256-SHA256-HKDF-HMAC";
export const SPAKE2_M_HEX =
  "02886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f";
export const SPAKE2_N_HEX =
  "03d8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49";

/** P-256 subgroup order n. */
export const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const PASSWORD_DOMAIN = "clopsie-link/spake2/p256/password/v1\u0000";
const SAS_DOMAIN = "clopsie-link/spake2/sas/v1\u0000";
const POINT_BYTES = 65;
const SCALAR_BYTES = 32;

const Point = p256.Point;
type P256Point = ReturnType<typeof Point.fromBytes>;

function invalidMessage(message: string): PairingError {
  return new PairingError("invalid_spake2_message", message);
}

function toBytes(value: Uint8Array | string): Uint8Array {
  if (typeof value === "string") {
    const hex = value.trim();
    if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      throw invalidMessage("expected hexadecimal bytes");
    }
    return Uint8Array.from(Buffer.from(hex, "hex"));
  }
  return value;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function hexToBytes(hex: string): Uint8Array {
  return toBytes(hex);
}

function scalarToBytes(scalar: bigint): Buffer {
  if (scalar <= 0n || scalar >= P256_ORDER) {
    throw new PairingError("invalid_scalar", "SPAKE2 scalar is outside the P-256 subgroup range");
  }
  return Buffer.from(scalar.toString(16).padStart(SCALAR_BYTES * 2, "0"), "hex");
}

function bytesToScalar(bytes: Uint8Array): bigint {
  return BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
}

function decodePoint(bytes: Uint8Array, label: string): P256Point {
  if (bytes.length !== POINT_BYTES || bytes[0] !== 0x04) {
    throw invalidMessage(`${label} must be a 65-byte uncompressed SEC1 P-256 point`);
  }
  try {
    const point = Point.fromBytes(bytes);
    point.assertValidity();
    if (point.is0()) throw invalidMessage(`${label} must not be the point at infinity`);
    return point;
  } catch (error) {
    if (error instanceof PairingError) throw error;
    throw invalidMessage(`${label} is not a valid P-256 point`);
  }
}

function decodeScalar(bytes: Uint8Array, label: string): bigint {
  if (bytes.length !== SCALAR_BYTES) throw invalidMessage(`${label} must be 32 bytes`);
  const value = bytesToScalar(bytes);
  if (value <= 0n || value >= P256_ORDER) throw invalidMessage(`${label} is outside the P-256 subgroup range`);
  return value;
}

function pointHex(point: P256Point): string {
  return Buffer.from(point.toBytes(false)).toString("hex");
}

function decodeFixedPoint(hex: string, label: string): P256Point {
  try {
    const point = Point.fromBytes(hexToBytes(hex));
    point.assertValidity();
    if (point.is0()) throw invalidMessage(`${label} must not be the point at infinity`);
    return point;
  } catch (error) {
    if (error instanceof PairingError) throw error;
    throw invalidMessage(`${label} is not a valid P-256 point`);
  }
}

function mPoint(): P256Point {
  return decodeFixedPoint(SPAKE2_M_HEX, "SPAKE2 M");
}

function nPoint(): P256Point {
  return decodeFixedPoint(SPAKE2_N_HEX, "SPAKE2 N");
}

let cachedM: P256Point | null = null;
let cachedN: P256Point | null = null;

function fixedM(): P256Point {
  if (!cachedM) cachedM = mPoint();
  return cachedM;
}

function fixedN(): P256Point {
  if (!cachedN) cachedN = nPoint();
  return cachedN;
}

/**
 * Derive the SPAKE2 password scalar w from a pairing code or QR secret.
 * The one-time code/secret itself is never transmitted.
 */
export function deriveSpake2PasswordScalar(password: string): bigint {
  if (typeof password !== "string" || password.length === 0) {
    throw new PairingError("invalid_code", "pairing code or secret must not be empty");
  }
  const digest = createHash("sha256").update(PASSWORD_DOMAIN, "utf8").update(password, "utf8").digest();
  const value = bytesToScalar(digest) % P256_ORDER;
  return value === 0n ? 1n : value;
}

function randomScalar(random: (length: number) => Uint8Array): bigint {
  for (let attempt = 0; attempt < 1024; attempt += 1) {
    const bytes = random(SCALAR_BYTES);
    if (bytes.length !== SCALAR_BYTES) throw new PairingError("invalid_rng", "random source returned the wrong length");
    const value = bytesToScalar(bytes);
    if (value > 0n && value < P256_ORDER) return value;
  }
  throw new PairingError("invalid_rng", "could not generate a uniform SPAKE2 scalar");
}

function encodeLength(length: number): Buffer {
  const buffer = Buffer.allocUnsafe(8);
  buffer.writeBigUInt64LE(BigInt(length), 0);
  return buffer;
}

export interface Spake2SessionOptions {
  role: "A" | "B";
  /** Pairing code or high-entropy QR secret. */
  password?: string;
  /** Explicit w scalar for RFC 9382 vectors/tests. */
  passwordScalar?: bigint;
  identityA: string;
  identityB: string;
  /** Optional AAD bound into the confirmation key derivation. */
  aad?: Uint8Array | string;
  /** Injectable random source (defaults to node:crypto randomBytes). */
  random?: (length: number) => Uint8Array;
  /** Deterministic ephemeral scalar x/y for RFC 9382 vectors/tests only. */
  ephemeralScalar?: bigint;
}

export interface Spake2KeyResult {
  /** RFC 9382 shared secret Ke (16 bytes for SHA-256). */
  sharedKey: Uint8Array;
  keHex: string;
  kaHex: string;
  kcAHex: string;
  kcBHex: string;
  transcript: Uint8Array;
  transcriptHex: string;
  hashTranscriptHex: string;
  /** Client (A) confirmation MAC cA. */
  confirmA: Uint8Array;
  confirmAHex: string;
  /** Host (B) confirmation MAC cB. */
  confirmB: Uint8Array;
  confirmBHex: string;
  /** Numeric short authentication string derived from Ke. */
  sas: string;
  pAHex: string;
  pBHex: string;
  kHex: string;
}

function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return Uint8Array.from(createHmac("sha256", key).update(data).digest());
}

function constantTimeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Derive a numeric short authentication string (default 6 digits) from the
 * SPAKE2 shared key. Both sides display the same SAS after a successful
 * exchange; a mismatch aborts the pairing.
 */
export function deriveSpake2Sas(sharedKey: Uint8Array | string, digits = 6): string {
  if (!Number.isInteger(digits) || digits < 4 || digits > 12) {
    throw new PairingError("invalid_sas", "SAS digits must be an integer between 4 and 12");
  }
  const key = toBytes(sharedKey);
  if (key.length < 8) throw new PairingError("invalid_sas", "SPAKE2 shared key is too short");
  const digest = createHash("sha256").update(SAS_DOMAIN, "utf8").update(key).digest();
  const modulus = 10 ** digits;
  const value = digest.readUInt32BE(0) % modulus;
  return String(value).padStart(digits, "0");
}

export function isValidSas(value: string, digits = 6): boolean {
  return new RegExp(`^\\d{${digits}}$`).test(value);
}

export function verifySpake2Sas(expected: string, actual: string): boolean {
  if (typeof expected !== "string" || typeof actual !== "string") return false;
  if (!/^\d{4,12}$/.test(expected) || expected.length !== actual.length || !/^\d+$/.test(actual)) return false;
  // Hash both values to compare fixed-size digests in constant time.
  const left = createHash("sha256").update(expected, "utf8").digest();
  const right = createHash("sha256").update(actual, "utf8").digest();
  return timingSafeEqual(left, right);
}

/**
 * One side of a SPAKE2 exchange. Construct with role "A" (client, uses M) or
 * role "B" (host, uses N), send `message`, then call `finish(peerMessage)`.
 */
export class Spake2Session {
  readonly role: "A" | "B";
  readonly identityA: string;
  readonly identityB: string;
  private readonly w: bigint;
  private readonly ephemeral: bigint;
  private readonly pShare: Uint8Array;
  private readonly aadBytes: Uint8Array;
  private keyResult: Spake2KeyResult | null = null;
  private finished = false;

  constructor(options: Spake2SessionOptions) {
    if (options.role !== "A" && options.role !== "B") throw new PairingError("invalid_role", "SPAKE2 role must be A or B");
    this.role = options.role;
    this.identityA = options.identityA;
    this.identityB = options.identityB;
    if (options.passwordScalar !== undefined) {
      this.w = options.passwordScalar;
      if (this.w <= 0n || this.w >= P256_ORDER) {
        throw new PairingError("invalid_scalar", "SPAKE2 password scalar is outside the P-256 subgroup range");
      }
    } else if (options.password !== undefined) {
      this.w = deriveSpake2PasswordScalar(options.password);
    } else {
      throw new PairingError("invalid_code", "SPAKE2 requires a password, secret, or passwordScalar");
    }
    if (options.ephemeralScalar !== undefined) {
      if (options.ephemeralScalar <= 0n || options.ephemeralScalar >= P256_ORDER) {
        throw new PairingError("invalid_scalar", "SPAKE2 ephemeral scalar is outside the P-256 subgroup range");
      }
      this.ephemeral = options.ephemeralScalar;
    } else {
      this.ephemeral = randomScalar(options.random ?? ((length) => randomBytes(length)));
    }
    const blind = (this.role === "A" ? fixedM() : fixedN()).multiply(this.w);
    const share = Point.BASE.multiply(this.ephemeral).add(blind);
    if (share.is0()) throw new PairingError("invalid_spake2_message", "SPAKE2 share is the point at infinity");
    this.pShare = Uint8Array.from(share.toBytes(false));
    this.aadBytes =
      options.aad === undefined
        ? new Uint8Array(0)
        : typeof options.aad === "string"
          ? Uint8Array.from(Buffer.from(options.aad, "utf8"))
          : Uint8Array.from(options.aad);
  }

  /** Uncompressed SEC1 pA/pB message to send to the peer. */
  get message(): Uint8Array {
    return Uint8Array.from(this.pShare);
  }

  get messageHex(): string {
    return bytesToHex(this.pShare);
  }

  get result(): Spake2KeyResult {
    if (!this.keyResult) throw new PairingError("spake2_incomplete", "SPAKE2 has not been completed");
    return this.keyResult;
  }

  get sas(): string {
    return this.result.sas;
  }

  /** Complete SPAKE2 with the peer's pA/pB and derive keys/confirmations. */
  finish(peerMessage: Uint8Array | string): Spake2KeyResult {
    if (this.finished) throw new PairingError("spake2_reused", "SPAKE2 session already completed");
    const peerBytes = Uint8Array.from(toBytes(peerMessage));
    const peerPoint = decodePoint(peerBytes, "peer SPAKE2 share");
    const peerBlind = (this.role === "A" ? fixedN() : fixedM()).multiply(this.w);
    const unblinded = peerPoint.subtract(peerBlind);
    if (unblinded.is0()) throw invalidMessage("peer SPAKE2 share is invalid");
    const sharedPoint = unblinded.multiply(this.ephemeral);
    if (sharedPoint.is0()) throw invalidMessage("SPAKE2 shared point is the point at infinity");
    const kBytes = Uint8Array.from(sharedPoint.toBytes(false));
    const pA = this.role === "A" ? this.pShare : peerBytes;
    const pB = this.role === "A" ? peerBytes : this.pShare;

    const aBytes = Buffer.from(this.identityA, "utf8");
    const bBytes = Buffer.from(this.identityB, "utf8");
    const wBytes = scalarToBytes(this.w);
    const transcript = Buffer.concat([
      encodeLength(aBytes.length),
      aBytes,
      encodeLength(bBytes.length),
      bBytes,
      encodeLength(pA.length),
      Buffer.from(pA),
      encodeLength(pB.length),
      Buffer.from(pB),
      encodeLength(kBytes.length),
      Buffer.from(kBytes),
      encodeLength(wBytes.length),
      wBytes,
    ]);

    const transcriptHash = createHash("sha256").update(transcript).digest();
    const ke = Uint8Array.from(transcriptHash.subarray(0, 16));
    const ka = Uint8Array.from(transcriptHash.subarray(16, 32));
    const info = Buffer.concat([Buffer.from("ConfirmationKeys", "ascii"), Buffer.from(this.aadBytes)]);
    const derivedRaw = hkdfSync("sha256", ka, Buffer.alloc(0), info, 32);
    const derived = new Uint8Array(derivedRaw);
    const kcA = derived.subarray(0, 16);
    const kcB = derived.subarray(16, 32);
    const kcAHex = bytesToHex(kcA);
    const kcBHex = bytesToHex(kcB);
    const confirmA = hmacSha256(kcA, transcript);
    const confirmB = hmacSha256(kcB, transcript);
    const kHex = bytesToHex(kBytes);
    const result: Spake2KeyResult = {
      sharedKey: ke,
      keHex: bytesToHex(ke),
      kaHex: bytesToHex(ka),
      kcAHex,
      kcBHex,
      transcript: Uint8Array.from(transcript),
      transcriptHex: transcript.toString("hex"),
      hashTranscriptHex: transcriptHash.toString("hex"),
      confirmA,
      confirmAHex: bytesToHex(confirmA),
      confirmB,
      confirmBHex: bytesToHex(confirmB),
      sas: deriveSpake2Sas(ke),
      pAHex: bytesToHex(pA),
      pBHex: bytesToHex(pB),
      kHex,
    };
    this.keyResult = result;
    this.finished = true;
    return result;
  }

  /** Confirmation MAC this side must send to the peer (A sends cA, B sends cB). */
  ownConfirmation(): Uint8Array {
    return Uint8Array.from(this.role === "A" ? this.result.confirmA : this.result.confirmB);
  }

  ownConfirmationHex(): string {
    return this.role === "A" ? this.result.confirmAHex : this.result.confirmBHex;
  }

  /** Verify the confirmation MAC sent by the peer. */
  verifyPeerConfirmation(mac: Uint8Array | string): boolean {
    const expected = this.role === "A" ? this.result.confirmB : this.result.confirmA;
    let provided: Uint8Array;
    try {
      provided = toBytes(mac);
    } catch {
      return false;
    }
    if (provided.length !== expected.length) return false;
    return constantTimeEqualBytes(provided, expected);
  }

  /** Verify a confirmation MAC from a named role ("A" client or "B" host). */
  verifyConfirmation(fromRole: "A" | "B", mac: Uint8Array | string): boolean {
    const expected = fromRole === "A" ? this.result.confirmA : this.result.confirmB;
    let provided: Uint8Array;
    try {
      provided = toBytes(mac);
    } catch {
      return false;
    }
    if (provided.length !== expected.length) return false;
    return constantTimeEqualBytes(provided, expected);
  }

  /** Check a user-supplied numeric SAS against the derived SAS. */
  verifySas(expected: string): boolean {
    return verifySpake2Sas(expected, this.result.sas);
  }

  /** Abort when the user-supplied SAS does not match the derived SAS. */
  requireSas(expected: string): void {
    if (!this.verifySas(expected)) {
      throw new PairingError("sas_mismatch", "SAS mismatch: the paired devices derived different short authentication strings");
    }
  }
}

export { Point as P256PointConstructor };
export type { P256Point };
