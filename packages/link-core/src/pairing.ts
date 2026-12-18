/** Paired-peer persistence and one-time pairing codes. */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomic.js";
import { LinkError } from "./errors.js";
import { normalizeFingerprint } from "./fingerprint.js";
import type { LinkDevice, PairingPasswordKind, TransportKind } from "./protocol.js";

export interface PairedPeerEndpoint {
  transport: TransportKind;
  host: string;
  port: number;
  source?: string;
  lastSeenAt?: number;
}

export interface PairedPeerRecord {
  device: LinkDevice;
  fingerprint: string;
  pairedAt: number;
  lastSeenAt?: number;
  lastLan?: { host: string; port: number };
  adbSerial?: string;
  /** Last known endpoints for this peer, ordered by recency. */
  endpoints?: PairedPeerEndpoint[];
}

interface PeerStoreFile {
  version: 1;
  peers: PairedPeerRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePeerRecord(value: unknown): PairedPeerRecord | null {
  if (!isRecord(value) || !isRecord(value.device)) return null;
  const device = value.device;
  if (
    typeof device.id !== "string" ||
    typeof device.name !== "string" ||
    typeof device.platform !== "string" ||
    typeof device.version !== "string"
  ) {
    return null;
  }
  if (typeof value.fingerprint !== "string") return null;
  const fingerprint = normalizeFingerprint(value.fingerprint);
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  const pairedAt = typeof value.pairedAt === "number" && Number.isFinite(value.pairedAt) ? value.pairedAt : Date.now();
  const record: PairedPeerRecord = {
    device: {
      id: device.id,
      name: device.name,
      platform: device.platform as LinkDevice["platform"],
      version: device.version,
    },
    fingerprint,
    pairedAt,
  };
  if (typeof value.lastSeenAt === "number" && Number.isFinite(value.lastSeenAt)) record.lastSeenAt = value.lastSeenAt;
  if (
    isRecord(value.lastLan) &&
    typeof value.lastLan.host === "string" &&
    typeof value.lastLan.port === "number" &&
    Number.isInteger(value.lastLan.port) &&
    value.lastLan.port > 0 &&
    value.lastLan.port <= 65535
  ) {
    record.lastLan = { host: value.lastLan.host, port: value.lastLan.port };
  }
  if (typeof value.adbSerial === "string" && value.adbSerial.length > 0) record.adbSerial = value.adbSerial;
  if (Array.isArray(value.endpoints)) {
    const endpoints: PairedPeerEndpoint[] = [];
    const seen = new Set<string>();
    for (const entry of value.endpoints.slice(0, 32)) {
      if (!isRecord(entry)) continue;
      if (entry.transport !== "lan" && entry.transport !== "adb") continue;
      if (typeof entry.host !== "string" || entry.host.trim().length === 0) continue;
      if (
        typeof entry.port !== "number" ||
        !Number.isInteger(entry.port) ||
        entry.port < 1 ||
        entry.port > 65535
      ) {
        continue;
      }
      const key = `${entry.transport}\u0000${entry.host}\u0000${entry.port}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const endpoint: PairedPeerEndpoint = {
        transport: entry.transport,
        host: entry.host,
        port: entry.port,
      };
      if (typeof entry.source === "string" && entry.source.length > 0) endpoint.source = entry.source;
      if (typeof entry.lastSeenAt === "number" && Number.isFinite(entry.lastSeenAt)) endpoint.lastSeenAt = entry.lastSeenAt;
      endpoints.push(endpoint);
    }
    if (endpoints.length > 0) record.endpoints = endpoints;
  }
  return record;
}

function clonePeerRecord(record: PairedPeerRecord): PairedPeerRecord {
  const copy: PairedPeerRecord = { ...record, device: { ...record.device } };
  if (record.lastLan) copy.lastLan = { ...record.lastLan };
  if (record.endpoints) copy.endpoints = record.endpoints.map((endpoint) => ({ ...endpoint }));
  return copy;
}

/**
 * JSON-backed paired-peer store. All writes are atomic with mode 0600 and the
 * store is keyed by device id with a fingerprint lookup index.
 */
export class FilePairedPeerStore {
  readonly filePath: string;
  private peers: Map<string, PairedPeerRecord> = new Map();
  private loaded = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.peers.clear();
        this.loaded = true;
        return;
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new LinkError("peer_store_invalid", `paired peer store is not valid JSON: ${this.filePath}`, {
        cause: error,
      });
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.peers)) {
      throw new LinkError("peer_store_invalid", `paired peer store has an unsupported format: ${this.filePath}`);
    }
    const peers = new Map<string, PairedPeerRecord>();
    for (const entry of parsed.peers) {
      const record = parsePeerRecord(entry);
      if (record) peers.set(record.device.id, record);
    }
    this.peers = peers;
    this.loaded = true;
  }

  private ensureLoaded(): void {
    if (!this.loaded) throw new LinkError("peer_store_not_loaded", "paired peer store has not been loaded");
  }

  list(): PairedPeerRecord[] {
    this.ensureLoaded();
    return [...this.peers.values()].map(clonePeerRecord);
  }

  get(deviceId: string): PairedPeerRecord | undefined {
    this.ensureLoaded();
    const found = this.peers.get(deviceId);
    return found ? clonePeerRecord(found) : undefined;
  }

  findByFingerprint(fingerprint: string): PairedPeerRecord | undefined {
    this.ensureLoaded();
    const wanted = normalizeFingerprint(fingerprint);
    for (const record of this.peers.values()) {
      if (record.fingerprint === wanted) return clonePeerRecord(record);
    }
    return undefined;
  }

  findByName(name: string): PairedPeerRecord | undefined {
    this.ensureLoaded();
    const wanted = name.toLowerCase();
    for (const record of this.peers.values()) {
      if (record.device.name.toLowerCase() === wanted) return clonePeerRecord(record);
    }
    return undefined;
  }

  hasFingerprint(fingerprint: string): boolean {
    return this.findByFingerprint(fingerprint) !== undefined;
  }

  async add(record: PairedPeerRecord): Promise<PairedPeerRecord> {
    this.ensureLoaded();
    const normalized: PairedPeerRecord = {
      ...clonePeerRecord(record),
      fingerprint: normalizeFingerprint(record.fingerprint),
    };
    if (!/^[0-9a-f]{64}$/.test(normalized.fingerprint)) {
      throw new LinkError("peer_invalid", "paired peer fingerprint must be a 64-character hex SHA-256");
    }
    // If the same device was previously paired with a different cert, replace it.
    for (const [id, existing] of this.peers) {
      if (id !== normalized.device.id && existing.fingerprint === normalized.fingerprint) {
        this.peers.delete(id);
      }
    }
    this.peers.set(normalized.device.id, normalized);
    await this.save();
    return clonePeerRecord(normalized);
  }

  async update(deviceId: string, patch: Partial<Omit<PairedPeerRecord, "device" | "fingerprint">>): Promise<PairedPeerRecord | undefined> {
    this.ensureLoaded();
    const existing = this.peers.get(deviceId);
    if (!existing) return undefined;
    const updated: PairedPeerRecord = {
      ...existing,
      ...patch,
      device: { ...existing.device },
      fingerprint: existing.fingerprint,
    };
    if (patch.lastLan) updated.lastLan = { ...patch.lastLan };
    if (patch.endpoints) updated.endpoints = patch.endpoints.map((endpoint) => ({ ...endpoint }));
    this.peers.set(deviceId, updated);
    await this.save();
    return clonePeerRecord(updated);
  }

  async remove(deviceIdOrFingerprint: string): Promise<boolean> {
    this.ensureLoaded();
    let removed = false;
    if (this.peers.delete(deviceIdOrFingerprint)) removed = true;
    const wanted = normalizeFingerprint(deviceIdOrFingerprint);
    for (const [id, record] of this.peers) {
      if (record.fingerprint === wanted) {
        this.peers.delete(id);
        removed = true;
      }
    }
    if (removed) await this.save();
    return removed;
  }

  async save(): Promise<void> {
    this.ensureLoaded();
    const payload: PeerStoreFile = { version: 1, peers: [...this.peers.values()] };
    await writeFileAtomic(this.filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }
}

export interface PairingCode {
  code: string;
  expiresAt: number;
  maxAttempts: number;
  /** High-entropy QR pairing secret when QR pairing was requested. */
  secret?: string;
}

export type PairingVerifyResult =
  | { ok: true; device: LinkDevice; fingerprint: string }
  | { ok: false; reason: string };

export type Spake2AttemptResult =
  | { ok: true; password: string; expiresAt: number; maxAttempts: number; passwordKind: PairingPasswordKind }
  | { ok: false; reason: string };

export interface PairingRateLimitOptions {
  /** Maximum pairing attempts allowed in the rate-limit window. */
  maxAttempts?: number;
  /** Sliding window in milliseconds (default 60 s). */
  windowMs?: number;
}

export class PairingManager {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly codeLength: number;
  private readonly rateLimitMaxAttempts: number;
  private readonly rateLimitWindowMs: number;
  private attemptTimes: number[] = [];
  private activeCode: {
    code: string;
    secret?: string;
    expiresAt: number;
    attempts: number;
    maxAttempts: number;
    used: boolean;
  } | null = null;

  constructor(
    options: {
      now?: () => number;
      ttlMs?: number;
      maxAttempts?: number;
      codeLength?: number;
      rateLimit?: PairingRateLimitOptions | false;
    } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? 120_000;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.codeLength = Math.min(12, Math.max(4, options.codeLength ?? 6));
    const rateLimit = options.rateLimit === false ? null : options.rateLimit ?? {};
    this.rateLimitMaxAttempts = Math.max(1, rateLimit?.maxAttempts ?? 50);
    this.rateLimitWindowMs = Math.max(100, rateLimit?.windowMs ?? 60_000);
    if (!Number.isFinite(this.ttlMs) || this.ttlMs <= 0) {
      throw new LinkError("pairing_invalid", "pairing TTL must be positive");
    }
  }

  get ttl(): number {
    return this.ttlMs;
  }

  get hasActiveCode(): boolean {
    return this.activeCode !== null && !this.activeCode.used && this.now() < this.activeCode.expiresAt;
  }

  get hasActiveSecret(): boolean {
    return this.hasActiveCode && typeof this.activeCode?.secret === "string";
  }

  /** Generate a new one-time code (and optional QR secret), replacing any previous active code. */
  begin(options: { secret?: string } = {}): PairingCode {
    if (options.secret !== undefined) {
      if (
        typeof options.secret !== "string" ||
        options.secret.length < 16 ||
        options.secret.length > 256 ||
        /[\s\u0000]/.test(options.secret)
      ) {
        throw new LinkError("pairing_invalid", "QR pairing secret must be a non-empty high-entropy string");
      }
    }
    const max = 10 ** this.codeLength;
    const code = String(randomInt(0, max)).padStart(this.codeLength, "0");
    const expiresAt = this.now() + this.ttlMs;
    this.activeCode = {
      code,
      ...(options.secret !== undefined ? { secret: options.secret } : {}),
      expiresAt,
      attempts: 0,
      maxAttempts: this.maxAttempts,
      used: false,
    };
    const result: PairingCode = { code, expiresAt, maxAttempts: this.maxAttempts };
    if (options.secret !== undefined) result.secret = options.secret;
    return result;
  }

  cancel(): void {
    this.activeCode = null;
  }

  private checkRateLimit(): boolean {
    const now = this.now();
    const cutoff = now - this.rateLimitWindowMs;
    while (this.attemptTimes.length > 0 && this.attemptTimes[0] <= cutoff) this.attemptTimes.shift();
    if (this.attemptTimes.length >= this.rateLimitMaxAttempts) return false;
    this.attemptTimes.push(now);
    return true;
  }

  /** Verify and consume the active code. Codes are one-time and attempt-limited. */
  verify(code: string, device: LinkDevice, fingerprint: string): PairingVerifyResult {
    const active = this.activeCode;
    if (!active || active.used) return { ok: false, reason: "no active pairing code" };
    if (this.now() >= active.expiresAt) {
      this.activeCode = null;
      return { ok: false, reason: "pairing code expired" };
    }
    if (active.attempts >= active.maxAttempts) {
      this.activeCode = null;
      return { ok: false, reason: "too many pairing attempts" };
    }
    if (!this.checkRateLimit()) return { ok: false, reason: "pairing rate limited" };
    if (!constantTimeStringEqual(active.code, code)) {
      active.attempts += 1;
      if (active.attempts >= active.maxAttempts) {
        this.activeCode = null;
        return { ok: false, reason: "too many pairing attempts" };
      }
      return { ok: false, reason: "pairing code mismatch" };
    }
    active.used = true;
    this.activeCode = null;
    return { ok: true, device: { ...device }, fingerprint: normalizeFingerprint(fingerprint) };
  }

  /**
   * Reserve one SPAKE2 attempt against the active invitation. The password
   * (numeric code or QR secret) stays local and is used to derive the SPAKE2
   * scalar w; it is never transmitted.
   */
  beginSpake2Attempt(kind: PairingPasswordKind = "code"): Spake2AttemptResult {
    const active = this.activeCode;
    if (!active || active.used) return { ok: false, reason: "no active pairing code" };
    if (this.now() >= active.expiresAt) {
      this.activeCode = null;
      return { ok: false, reason: "pairing code expired" };
    }
    if (active.attempts >= active.maxAttempts) {
      this.activeCode = null;
      return { ok: false, reason: "too many pairing attempts" };
    }
    if (kind === "secret") {
      if (!active.secret) return { ok: false, reason: "no active pairing secret" };
    } else if (kind !== "code") {
      return { ok: false, reason: "invalid pairing password kind" };
    }
    if (!this.checkRateLimit()) return { ok: false, reason: "pairing rate limited" };
    active.attempts += 1;
    const password = kind === "secret" ? (active.secret as string) : active.code;
    return { ok: true, password, expiresAt: active.expiresAt, maxAttempts: active.maxAttempts, passwordKind: kind };
  }

  /** Record that a SPAKE2 attempt failed; invalidates the code after max attempts. */
  failSpake2Attempt(): void {
    const active = this.activeCode;
    if (!active) return;
    if (active.used || this.now() >= active.expiresAt || active.attempts >= active.maxAttempts) {
      this.activeCode = null;
    }
  }

  /** Consume the active one-time code after both SPAKE2 confirmation MACs verify. */
  completeSpake2(device: LinkDevice, fingerprint: string): PairingVerifyResult {
    const active = this.activeCode;
    if (!active || active.used) return { ok: false, reason: "no active pairing code" };
    if (this.now() >= active.expiresAt) {
      this.activeCode = null;
      return { ok: false, reason: "pairing code expired" };
    }
    active.used = true;
    this.activeCode = null;
    return { ok: true, device: { ...device }, fingerprint: normalizeFingerprint(fingerprint) };
  }
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export const LINK_PAIRING_STORE_VERSION = 1;
