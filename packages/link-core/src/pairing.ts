/** Paired-peer persistence and one-time pairing codes. */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomic.js";
import { LinkError } from "./errors.js";
import { normalizeFingerprint } from "./fingerprint.js";
import type { LinkDevice } from "./protocol.js";

export interface PairedPeerRecord {
  device: LinkDevice;
  fingerprint: string;
  pairedAt: number;
  lastSeenAt?: number;
  lastLan?: { host: string; port: number };
  adbSerial?: string;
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
  return record;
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
    return [...this.peers.values()].map((record) => ({ ...record, device: { ...record.device } }));
  }

  get(deviceId: string): PairedPeerRecord | undefined {
    this.ensureLoaded();
    const found = this.peers.get(deviceId);
    return found ? { ...found, device: { ...found.device } } : undefined;
  }

  findByFingerprint(fingerprint: string): PairedPeerRecord | undefined {
    this.ensureLoaded();
    const wanted = normalizeFingerprint(fingerprint);
    for (const record of this.peers.values()) {
      if (record.fingerprint === wanted) return { ...record, device: { ...record.device } };
    }
    return undefined;
  }

  findByName(name: string): PairedPeerRecord | undefined {
    this.ensureLoaded();
    const wanted = name.toLowerCase();
    for (const record of this.peers.values()) {
      if (record.device.name.toLowerCase() === wanted) return { ...record, device: { ...record.device } };
    }
    return undefined;
  }

  hasFingerprint(fingerprint: string): boolean {
    return this.findByFingerprint(fingerprint) !== undefined;
  }

  async add(record: PairedPeerRecord): Promise<PairedPeerRecord> {
    this.ensureLoaded();
    const normalized: PairedPeerRecord = {
      ...record,
      device: { ...record.device },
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
    return { ...normalized, device: { ...normalized.device } };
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
    this.peers.set(deviceId, updated);
    await this.save();
    return { ...updated, device: { ...updated.device } };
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
}

export type PairingVerifyResult =
  | { ok: true; device: LinkDevice; fingerprint: string }
  | { ok: false; reason: string };

export class PairingManager {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxAttempts: number;
  private readonly codeLength: number;
  private activeCode: {
    code: string;
    expiresAt: number;
    attempts: number;
    maxAttempts: number;
    used: boolean;
  } | null = null;

  constructor(options: { now?: () => number; ttlMs?: number; maxAttempts?: number; codeLength?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? 120_000;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.codeLength = Math.min(12, Math.max(4, options.codeLength ?? 6));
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

  /** Generate a new one-time code, replacing any previous active code. */
  begin(): PairingCode {
    const max = 10 ** this.codeLength;
    const code = String(randomInt(0, max)).padStart(this.codeLength, "0");
    const expiresAt = this.now() + this.ttlMs;
    this.activeCode = { code, expiresAt, attempts: 0, maxAttempts: this.maxAttempts, used: false };
    return { code, expiresAt, maxAttempts: this.maxAttempts };
  }

  cancel(): void {
    this.activeCode = null;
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
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left).digest();
  const rightHash = createHash("sha256").update(right).digest();
  return timingSafeEqual(leftHash, rightHash);
}

export const LINK_PAIRING_STORE_VERSION = 1;
