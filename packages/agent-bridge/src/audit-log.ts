/**
 * Append-only local action audit log for the Agent Bridge.
 *
 * One JSON object per line (JSONL) under the bridge state directory with
 * owner-only permissions. Each action records what was sent and what came
 * back: timestamp, device id/name, action name, target ref or coordinates,
 * and the result code. Typed text, passwords, and screenshot bytes are never
 * written: a type action records only the UTF-8 byte count of its text.
 *
 * The log is bounded: when the current file reaches maxBytes it is renamed to
 * a numbered backup (oldest backup dropped first), keeping at most maxFiles
 * backups. Existing lines are never rewritten or truncated. Writes are
 * asynchronous and serialized; an audit failure is recorded in status but
 * never breaks phone control.
 */

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { redactUrlToOrigin } from "./action-policy.js";

/** Minimal structural view of an action; BridgeActionInput satisfies it. */
export interface BridgeAuditActionInput {
  action: string;
  ref?: string;
  x?: number | [number, number];
  y?: number | [number, number];
  durationMs?: number;
  direction?: string;
  text?: string;
  /** v1.2 launchApp target package. */
  package?: string;
  /** v1.2 openUrl target; only its origin is recorded. */
  url?: string;
  /** v1.2 notificationShade mode. */
  mode?: string;
}

export interface BridgeAuditTarget {
  ref?: string;
  x?: number | [number, number];
  y?: number | [number, number];
  durationMs?: number;
  direction?: string;
  /** UTF-8 byte length of typed text. The text itself is never recorded. */
  textBytes?: number;
  /** v1.2 launchApp package. */
  package?: string;
  /** v1.2 openUrl origin only; path, query, and fragment are never recorded. */
  urlOrigin?: string;
  /** v1.2 notificationShade mode. */
  mode?: string;
}

export interface BridgeAuditDevice {
  id: string;
  name: string;
}

interface BridgeAuditBaseEntry {
  v: 1;
  ts: number;
  /** Correlation id shared by the sent and result entries of one action. */
  id: string;
  device: BridgeAuditDevice;
  action: string;
}

export interface BridgeAuditSentEntry extends BridgeAuditBaseEntry {
  phase: "sent";
  target: BridgeAuditTarget;
}

export interface BridgeAuditResultEntry extends BridgeAuditBaseEntry {
  phase: "result";
  ok: boolean;
  code: string;
  /** More specific phone-side code when the local code is generic (for example stale_ref). */
  detail?: string;
  elapsedMs?: number;
}

export interface BridgeAuditRefusedEntry extends BridgeAuditBaseEntry {
  phase: "refused";
  target: BridgeAuditTarget;
  code: string;
}

export type BridgeAuditEntry = BridgeAuditSentEntry | BridgeAuditResultEntry | BridgeAuditRefusedEntry;

export interface BridgeAuditOptions {
  /** Default true. */
  enabled?: boolean;
  /** Directory for the log file. Default <state dir>/audit. */
  dir?: string;
  /** Rotate when the current file would exceed this many bytes (default 1 MiB). */
  maxBytes?: number;
  /** Number of rotated backups to keep (default 3, 0 keeps none). */
  maxFiles?: number;
}

export interface BridgeAuditStatus {
  enabled: boolean;
  path: string | null;
  maxBytes: number;
  maxFiles: number;
  entriesWritten: number;
  rotations: number;
  bytes: number;
  lastError: string | null;
}

export const BRIDGE_AUDIT_FILE_NAME = "actions.jsonl";
export const BRIDGE_AUDIT_DEFAULT_MAX_BYTES = 1024 * 1024;
export const BRIDGE_AUDIT_DEFAULT_MAX_FILES = 3;
export const BRIDGE_AUDIT_MIN_MAX_BYTES = 512;
export const BRIDGE_AUDIT_MAX_MAX_BYTES = 64 * 1024 * 1024;
export const BRIDGE_AUDIT_MAX_MAX_FILES = 20;

/** Replace control characters and collapse whitespace so a field cannot forge log lines. */
export function sanitizeAuditField(value: string, maxChars: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

export function auditDevice(device: { id: string; name: string }): BridgeAuditDevice {
  return {
    id: sanitizeAuditField(device.id, 128),
    name: sanitizeAuditField(device.name, 128),
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function coordinate(value: unknown): number | [number, number] | undefined {
  if (Array.isArray(value)) {
    const first = finiteNumber(value[0]);
    const second = finiteNumber(value[1]);
    if (first === undefined || second === undefined) return undefined;
    return [first, second];
  }
  return finiteNumber(value);
}

/**
 * Build the redacted audit target for an action. Text becomes its byte count;
 * passwords or typed content can never reach the log through this helper.
 */
export function auditTargetForAction(input: BridgeAuditActionInput): BridgeAuditTarget {
  const target: BridgeAuditTarget = {};
  if (input.ref !== undefined) target.ref = sanitizeAuditField(input.ref, 64);
  const x = coordinate(input.x);
  if (x !== undefined) target.x = x;
  const y = coordinate(input.y);
  if (y !== undefined) target.y = y;
  if (input.durationMs !== undefined && Number.isFinite(input.durationMs)) {
    target.durationMs = input.durationMs;
  }
  if (input.direction !== undefined) target.direction = sanitizeAuditField(input.direction, 16);
  if (input.text !== undefined) target.textBytes = Buffer.byteLength(input.text, "utf8");
  if (input.package !== undefined) target.package = sanitizeAuditField(input.package, 255);
  if (input.url !== undefined) target.urlOrigin = redactUrlToOrigin(input.url);
  if (input.mode !== undefined) target.mode = sanitizeAuditField(input.mode, 16);
  return target;
}

/** Fresh correlation id for one action attempt. */
export function newAuditActionId(): string {
  return randomUUID();
}

function ensureInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export class BridgeActionAuditLog {
  private readonly enabled: boolean;
  private readonly dir: string;
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private bytes = -1;
  private entries = 0;
  private rotations = 0;
  private lastError: string | null = null;
  private chain: Promise<void> = Promise.resolve();

  constructor(stateDir: string, options: BridgeAuditOptions = {}) {
    this.enabled = options.enabled !== false;
    this.dir = resolve(options.dir ?? join(stateDir, "audit"));
    this.filePath = join(this.dir, BRIDGE_AUDIT_FILE_NAME);
    this.maxBytes = ensureInteger(
      "audit.maxBytes",
      options.maxBytes ?? BRIDGE_AUDIT_DEFAULT_MAX_BYTES,
      BRIDGE_AUDIT_MIN_MAX_BYTES,
      BRIDGE_AUDIT_MAX_MAX_BYTES,
    );
    this.maxFiles = ensureInteger(
      "audit.maxFiles",
      options.maxFiles ?? BRIDGE_AUDIT_DEFAULT_MAX_FILES,
      0,
      BRIDGE_AUDIT_MAX_MAX_FILES,
    );
  }

  get path(): string {
    return this.filePath;
  }

  /** Queue one entry; writing is asynchronous and serialized. */
  record(entry: BridgeAuditEntry): void {
    if (!this.enabled) return;
    const line = `${JSON.stringify(entry)}\n`;
    this.chain = this.chain.then(() => this.append(line));
  }

  private async append(line: string): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      if (this.bytes < 0) {
        try {
          this.bytes = (await stat(this.filePath)).size;
        } catch {
          this.bytes = 0;
        }
      }
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (this.bytes > 0 && this.bytes + lineBytes > this.maxBytes) {
        await this.rotate();
      }
      await appendFile(this.filePath, line, { encoding: "utf8", mode: 0o600 });
      this.bytes += lineBytes;
      this.entries += 1;
    } catch (error) {
      this.lastError = sanitizeAuditField(error instanceof Error ? error.message : String(error), 200);
    }
  }

  private async rotate(): Promise<void> {
    for (let index = this.maxFiles; index >= 1; index -= 1) {
      const target = `${this.filePath}.${index}`;
      await rm(target, { force: true });
      const source = index === 1 ? this.filePath : `${this.filePath}.${index - 1}`;
      try {
        await rename(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (this.maxFiles === 0) await rm(this.filePath, { force: true });
    this.bytes = 0;
    this.rotations += 1;
  }

  async flush(): Promise<void> {
    await this.chain;
  }

  async close(): Promise<void> {
    await this.flush();
  }

  status(): BridgeAuditStatus {
    return {
      enabled: this.enabled,
      path: this.enabled ? this.filePath : null,
      maxBytes: this.maxBytes,
      maxFiles: this.maxFiles,
      entriesWritten: this.entries,
      rotations: this.rotations,
      bytes: this.bytes > 0 ? this.bytes : 0,
      lastError: this.lastError,
    };
  }
}
