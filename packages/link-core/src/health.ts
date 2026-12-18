/** Transport health tracking, probe helpers, and sticky session selection. */

import {
  chooseTransport,
  scoreCandidate,
  type TransportCandidate,
  type TransportKind,
  type TransportPreference,
  type TransportSelection,
} from "./protocol.js";

export const LINK_FAILURE_WINDOW_MS = 5 * 60 * 1000;
export const LINK_THROUGHPUT_PROBE_BYTES = 256 * 1024;

export interface TransportMetrics {
  latencyMs?: number;
  throughputMbps?: number;
}

export interface TransportHealthOptions {
  windowMs?: number;
  now?: () => number;
}

/**
 * Tracks recent failures (rolling 5 minute window by default) and the latest
 * latency/throughput measurements measured for each transport kind.
 */
export class TransportHealthTracker {
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly failures: Record<TransportKind, number[]> = { adb: [], lan: [] };
  private readonly metrics: Record<TransportKind, TransportMetrics> = { adb: {}, lan: {} };

  constructor(options: TransportHealthOptions = {}) {
    this.windowMs = options.windowMs ?? LINK_FAILURE_WINDOW_MS;
    this.now = options.now ?? (() => Date.now());
  }

  recordFailure(kind: TransportKind, at: number = this.now()): void {
    const list = this.failures[kind];
    list.push(at);
    this.trim(kind, at);
  }

  recordSuccess(kind: TransportKind, metrics: TransportMetrics = {}): void {
    // A success breaks a streak of consecutive failures.
    this.failures[kind] = [];
    if (metrics.latencyMs !== undefined && Number.isFinite(metrics.latencyMs)) {
      this.metrics[kind].latencyMs = Math.max(0, metrics.latencyMs);
    }
    if (metrics.throughputMbps !== undefined && Number.isFinite(metrics.throughputMbps)) {
      this.metrics[kind].throughputMbps = Math.max(0, metrics.throughputMbps);
    }
  }

  recentFailures(kind: TransportKind, at: number = this.now()): number {
    this.trim(kind, at);
    return this.failures[kind].length;
  }

  lastMetrics(kind: TransportKind): TransportMetrics {
    return { ...this.metrics[kind] };
  }

  candidate(kind: TransportKind, available: boolean): TransportCandidate {
    const metrics = this.metrics[kind];
    const candidate: TransportCandidate = {
      kind,
      available,
      recentFailures: this.recentFailures(kind),
    };
    if (metrics.latencyMs !== undefined) candidate.latencyMs = metrics.latencyMs;
    if (metrics.throughputMbps !== undefined) candidate.throughputMbps = metrics.throughputMbps;
    return candidate;
  }

  private trim(kind: TransportKind, at: number): void {
    const cutoff = at - this.windowMs;
    const list = this.failures[kind];
    while (list.length > 0 && list[0] <= cutoff) list.shift();
  }
}

/**
 * Keeps the selected transport sticky for a session while delegating actual
 * scoring and explicit auto|adb|lan overrides to chooseTransport(). A failure
 * on the sticky transport clears stickiness so the next selection can fail
 * over to the other path and resume.
 */
export class StickyTransportSelector {
  readonly health: TransportHealthTracker;
  readonly preference: TransportPreference;
  private sticky: { kind: TransportKind; selection: TransportSelection } | null = null;

  constructor(health: TransportHealthTracker, preference: TransportPreference = "auto") {
    this.health = health;
    this.preference = preference;
  }

  get currentKind(): TransportKind | null {
    return this.sticky?.kind ?? null;
  }

  get currentSelection(): TransportSelection | null {
    return this.sticky ? { ...this.sticky.selection } : null;
  }

  choose(
    candidates: readonly TransportCandidate[],
    payloadBytes: number,
    preference: TransportPreference = this.preference,
  ): TransportSelection | null {
    if (this.sticky) {
      const stickyKind = this.sticky.kind;
      const preferenceAllowsSticky = preference === "auto" || preference === stickyKind;
      const available = candidates.find((candidate) => candidate.kind === stickyKind && candidate.available);
      if (preferenceAllowsSticky && available) {
        const selection: TransportSelection = {
          kind: stickyKind,
          score: scoreCandidate(available, payloadBytes),
          reason: `sticky ${this.sticky.selection.reason}`,
        };
        this.sticky = { kind: stickyKind, selection };
        return selection;
      }
      if (preference !== "auto" && preference !== stickyKind) {
        this.sticky = null;
      }
    }
    const selection = chooseTransport(candidates, payloadBytes, preference);
    if (selection) this.sticky = { kind: selection.kind, selection };
    return selection;
  }

  markFailure(kind: TransportKind): void {
    this.health.recordFailure(kind);
    if (this.sticky?.kind === kind) this.sticky = null;
  }

  markSuccess(kind: TransportKind, metrics: TransportMetrics = {}): void {
    this.health.recordSuccess(kind, metrics);
  }

  clearSticky(): void {
    this.sticky = null;
  }
}

export function measureThroughputMbps(bytes: number, elapsedMs: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  return (bytes * 8) / (elapsedMs / 1000) / 1_000_000;
}

/**
 * Options for the optional 256 KiB throughput probe. The protocol contract has
 * no dedicated throughput-probe frame, so callers provide the probe body over
 * an already-established session (or measure a real transfer) and this helper
 * converts elapsed time to Mbps.
 */
export interface ThroughputProbeResult {
  bytes: number;
  elapsedMs: number;
  throughputMbps: number;
}

export async function runThroughputProbe(
  probe: () => Promise<void>,
  bytes: number = LINK_THROUGHPUT_PROBE_BYTES,
): Promise<ThroughputProbeResult> {
  const start = Date.now();
  await probe();
  const elapsedMs = Math.max(1, Date.now() - start);
  return { bytes, elapsedMs, throughputMbps: measureThroughputMbps(bytes, elapsedMs) };
}
