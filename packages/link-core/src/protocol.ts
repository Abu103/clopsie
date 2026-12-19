/**
 * Clopsie Link protocol v1 shared constants, message types, and transport scoring.
 * See docs/contracts/link-v1.md for the full wire contract.
 */

export const LINK_PROTOCOL_VERSION = 1 as const;
export const LINK_DEFAULT_PORT = 47923;
/**
 * Device-side port for `adb reverse` tunnels used when the phone initiates a
 * connection to a PC listener. It must stay distinct from LINK_DEFAULT_PORT
 * because the Android app binds 0.0.0.0:47923 for its own Link server.
 */
export const LINK_ADB_REVERSE_PORT = 47925;
export const LINK_MDNS_SERVICE = "_clopsie-link._tcp";
export const LINK_UDP_BEACON_PORT = 47923;
export const LINK_MAX_CONTROL_FRAME = 1024 * 1024;
export const LINK_MAX_BINARY_FRAME = 1024 * 1024;
export const LINK_DEFAULT_CHUNK_SIZE = 256 * 1024;
export const LINK_LARGE_PAYLOAD_BYTES = 1024 * 1024;
export const LINK_FRAME_JSON = 0x4a; // 'J'
export const LINK_FRAME_BINARY = 0x42; // 'B'
export const LINK_BINARY_HEADER_BYTES = 36 + 8; // transferId ASCII + u64 offset
export const LINK_MAX_BINARY_DATA = LINK_MAX_BINARY_FRAME - LINK_BINARY_HEADER_BYTES;
export const LINK_MAX_TEXT_BYTES = 64 * 1024;

export type TransportKind = "adb" | "lan";
export type TransportPreference = "auto" | TransportKind;
export type DevicePlatform = "android" | "windows" | "linux" | "macos" | "unknown";

export interface LinkDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  version: string;
}

export interface HelloMessage {
  type: "hello";
  protocol: typeof LINK_PROTOCOL_VERSION;
  device: LinkDevice;
  capabilities: string[];
}

export interface PingMessage {
  type: "ping";
  nonce: string;
  sentAt: number;
}

export interface PongMessage {
  type: "pong";
  nonce: string;
  sentAt: number;
}

export interface PairRequestMessage {
  type: "pair.request";
  code: string;
  device: LinkDevice;
  fingerprint: string;
}

export type PairingPasswordKind = "code" | "secret";

/**
 * SPAKE2 (RFC 9382) client-to-host first message. The pairing code or QR
 * secret never appears on the wire; only the blinded public value pA does.
 */
export interface PairSpake2Message {
  type: "pair.spake2";
  device: LinkDevice;
  fingerprint: string;
  /** Uncompressed SEC1 P-256 point, 130 lowercase hex characters. */
  message: string;
  /** Which local secret the client used to derive w; default "code". */
  passwordKind?: PairingPasswordKind;
}

/** SPAKE2 host-to-client response carrying pB. */
export interface PairSpake2ReplyMessage {
  type: "pair.spake2.reply";
  device: LinkDevice;
  fingerprint: string;
  /** Uncompressed SEC1 P-256 point, 130 lowercase hex characters. */
  message: string;
}

/** SPAKE2 client key confirmation MAC cA. */
export interface PairConfirmMessage {
  type: "pair.confirm";
  /** HMAC-SHA256 confirmation MAC, 64 lowercase hex characters. */
  mac: string;
}

export interface PairAcceptMessage {
  type: "pair.accept";
  device: LinkDevice;
  fingerprint: string;
  reason?: string;
  /** SPAKE2 host key confirmation MAC cB (required for SPAKE2 pairing). */
  mac?: string;
}

export interface PairRejectMessage {
  type: "pair.reject";
  device: LinkDevice;
  fingerprint: string;
  reason?: string;
}

export interface TextMessage {
  type: "text";
  id: string;
  body: string;
  sentAt: number;
}

export interface OfferMessage {
  type: "offer";
  transferId: string;
  name: string;
  size: number;
  sha256: string;
  kind: "file" | "bundle-member";
  bundleId?: string;
}

export interface AcceptMessage {
  type: "accept";
  transferId: string;
  offset: number;
}

export interface CompleteMessage {
  type: "complete";
  transferId: string;
  sha256: string;
}

export interface DoneMessage {
  type: "done";
  transferId: string;
  path?: string;
}

export interface RejectMessage {
  type: "reject";
  transferId: string;
  reason: string;
}

export interface CancelMessage {
  type: "cancel";
  transferId: string;
  reason: string;
}

export interface ErrorMessage {
  type: "error";
  code: string;
  message: string;
  transferId?: string;
}

export type LinkControlMessage =
  | HelloMessage
  | PingMessage
  | PongMessage
  | PairRequestMessage
  | PairSpake2Message
  | PairSpake2ReplyMessage
  | PairConfirmMessage
  | PairAcceptMessage
  | PairRejectMessage
  | TextMessage
  | OfferMessage
  | AcceptMessage
  | CompleteMessage
  | DoneMessage
  | RejectMessage
  | CancelMessage
  | ErrorMessage;

/** Measurements collected by a health probe for one transport to one peer. */
export interface TransportCandidate {
  kind: TransportKind;
  available: boolean;
  /** Last handshake/ping round-trip time in milliseconds. */
  latencyMs?: number;
  /** Last measured throughput in megabits per second. */
  throughputMbps?: number;
  /** Number of failed attempts within the last five minutes. */
  recentFailures?: number;
}

export interface TransportSelection {
  kind: TransportKind;
  score: number;
  reason: string;
}

/**
 * Score a candidate for a payload. Unavailable candidates score -Infinity.
 * Small payloads prefer latency; large payloads prefer throughput with a
 * latency adjustment. Each recent failure subtracts a fixed penalty so flaky
 * paths lose ties and two failures deprioritize an otherwise fast path.
 */
export function scoreCandidate(candidate: TransportCandidate, payloadBytes: number): number {
  if (!candidate.available) return Number.NEGATIVE_INFINITY;
  const latency = Math.max(0, candidate.latencyMs ?? 100);
  const throughput = Math.max(0, candidate.throughputMbps ?? 1);
  const failures = Math.max(0, candidate.recentFailures ?? 0);

  const base =
    payloadBytes >= LINK_LARGE_PAYLOAD_BYTES
      ? (throughput * 100) / (1 + latency / 100)
      : 100 / (1 + latency / 20);
  return base - failures * 50;
}

/**
 * Choose the best available transport for a payload, or null when neither
 * transport is available. Ties keep the first candidate in input order.
 */
export function chooseTransport(
  candidates: readonly TransportCandidate[],
  payloadBytes: number,
  preference: TransportPreference = "auto",
): TransportSelection | null {
  if (preference !== "auto") {
    const forced = candidates.find((candidate) => candidate.kind === preference && candidate.available);
    if (!forced) return null;
    const score = scoreCandidate(forced, payloadBytes);
    return { kind: forced.kind, score, reason: `forced by --transport ${preference}` };
  }

  let best: TransportSelection | null = null;
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, payloadBytes);
    if (!Number.isFinite(score)) continue;
    if (best === null || score > best.score) {
      const large = payloadBytes >= LINK_LARGE_PAYLOAD_BYTES;
      const latency = Math.max(0, candidate.latencyMs ?? 100);
      const throughput = Math.max(0, candidate.throughputMbps ?? 1);
      const failures = Math.max(0, candidate.recentFailures ?? 0);
      const metric = large ? `${throughput.toFixed(1)} Mbps, ${latency.toFixed(0)} ms` : `${latency.toFixed(0)} ms`;
      best = {
        kind: candidate.kind,
        score,
        reason: `${candidate.kind} best ${large ? "throughput" : "latency"} score (${metric}, ${failures} recent failures)`,
      };
    }
  }
  return best;
}
