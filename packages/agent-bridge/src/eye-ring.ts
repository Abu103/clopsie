/** Bounded Eye buffers: 60-second encoded-frame ring and 5-minute event log. */

import { createHash } from "node:crypto";
import { BridgeError } from "./errors.js";
import {
  EYE_EVENT_LOG_MAX_ENTRIES,
  EYE_EVENT_LOG_WINDOW_MS,
  EYE_FRAME_RING_MAX_BYTES,
  EYE_FRAME_RING_MAX_FRAMES,
  EYE_FRAME_RING_WINDOW_MS,
} from "./eye-types.js";
import type { EyeFrameMeta, EyeOcrRegion, EyeTimelineEntry } from "./eye-types.js";

export interface EyeFrame {
  seq: number;
  timestamp: number;
  receivedAt: number;
  width: number;
  height: number;
  bytes: number;
  data: Buffer;
  hash: string;
  ocrRegions: EyeOcrRegion[];
}

export interface EyeFrameInput {
  seq: number;
  timestamp: number;
  receivedAt: number;
  width: number;
  height: number;
  data: Buffer;
}

export interface EyeFrameRingOptions {
  windowMs?: number;
  maxFrames?: number;
  maxBytes?: number;
}

export interface EyeFrameRingStats {
  frames: number;
  bytes: number;
  windowMs: number;
  maxFrames: number;
  maxBytes: number;
  evicted: number;
  oldestAt: number | null;
  newestAt: number | null;
}

export interface EyeFrameRingAddResult {
  frame: EyeFrame | null;
  evicted: number;
  dropped: boolean;
}

function assertPositiveInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError("invalid_argument", `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/**
 * 60-second ring of encoded JPEG frames. Insertion is synchronous and bounded:
 * old frames are evicted by age, frame count, and total bytes. A full ring
 * never blocks the phone link.
 */
export class EyeFrameRing {
  private readonly windowMs: number;
  private readonly maxFrames: number;
  private readonly maxBytes: number;
  private frames: EyeFrame[] = [];
  private bytes = 0;
  private evicted = 0;

  constructor(options: EyeFrameRingOptions = {}) {
    this.windowMs = assertPositiveInteger("frameRing.windowMs", options.windowMs ?? EYE_FRAME_RING_WINDOW_MS, 100, 600_000);
    this.maxFrames = assertPositiveInteger("frameRing.maxFrames", options.maxFrames ?? EYE_FRAME_RING_MAX_FRAMES, 1, 10_000);
    this.maxBytes = assertPositiveInteger(
      "frameRing.maxBytes",
      options.maxBytes ?? EYE_FRAME_RING_MAX_BYTES,
      1024,
      256 * 1024 * 1024,
    );
  }

  prune(now: number): number {
    const cutoff = now - this.windowMs;
    let removed = 0;
    while (this.frames.length > 0 && this.frames[0].receivedAt < cutoff) {
      const gone = this.frames.shift() as EyeFrame;
      this.bytes -= gone.bytes;
      removed += 1;
      this.evicted += 1;
    }
    return removed;
  }

  add(input: EyeFrameInput, now: number = Date.now()): EyeFrameRingAddResult {
    const timeEvicted = this.prune(now);
    if (input.data.length > this.maxBytes) {
      return { frame: null, evicted: timeEvicted, dropped: true };
    }
    const frame: EyeFrame = {
      seq: input.seq,
      timestamp: input.timestamp,
      receivedAt: input.receivedAt,
      width: input.width,
      height: input.height,
      bytes: input.data.length,
      data: input.data,
      hash: createHash("sha256").update(input.data).digest("hex"),
      ocrRegions: [],
    };
    this.frames.push(frame);
    this.bytes += frame.bytes;
    let evictedNow = timeEvicted;
    while (this.frames.length > this.maxFrames || this.bytes > this.maxBytes) {
      const gone = this.frames.shift() as EyeFrame;
      this.bytes -= gone.bytes;
      this.evicted += 1;
      evictedNow += 1;
    }
    return { frame, evicted: evictedNow, dropped: false };
  }

  latest(): EyeFrame | null {
    return this.frames.length > 0 ? this.frames[this.frames.length - 1] : null;
  }

  latestMeta(): EyeFrameMeta | null {
    const frame = this.latest();
    if (frame === null) return null;
    return {
      seq: frame.seq,
      timestamp: frame.timestamp,
      receivedAt: frame.receivedAt,
      width: frame.width,
      height: frame.height,
      bytes: frame.bytes,
      hash: frame.hash,
    };
  }

  framesInWindow(now: number, seconds: number): EyeFrame[] {
    this.prune(now);
    const from = now - seconds * 1000;
    return this.frames
      .filter((frame) => frame.receivedAt >= from && frame.receivedAt <= now)
      .slice()
      .sort((a, b) => a.receivedAt - b.receivedAt);
  }

  all(now?: number): EyeFrame[] {
    if (now !== undefined) this.prune(now);
    return this.frames.slice();
  }

  stats(now?: number): EyeFrameRingStats {
    if (now !== undefined) this.prune(now);
    return {
      frames: this.frames.length,
      bytes: this.bytes,
      windowMs: this.windowMs,
      maxFrames: this.maxFrames,
      maxBytes: this.maxBytes,
      evicted: this.evicted,
      oldestAt: this.frames.length > 0 ? this.frames[0].receivedAt : null,
      newestAt: this.frames.length > 0 ? this.frames[this.frames.length - 1].receivedAt : null,
    };
  }

  clear(): void {
    this.frames = [];
    this.bytes = 0;
    this.evicted = 0;
  }
}

export interface EyeEventLogOptions {
  windowMs?: number;
  maxEntries?: number;
}

export interface EyeEventLogStats {
  entries: number;
  windowMs: number;
  maxEntries: number;
  evicted: number;
  oldestAt: number | null;
  newestAt: number | null;
}

function cloneTimelineEntry(entry: EyeTimelineEntry): EyeTimelineEntry {
  const copy: EyeTimelineEntry = {
    at: entry.at,
    revision: entry.revision,
    seq: entry.seq,
    kind: entry.kind,
    summary: entry.summary,
  };
  if (entry.event !== undefined) copy.event = entry.event;
  if (entry.action !== undefined) copy.action = entry.action;
  if (entry.ref !== undefined) copy.ref = entry.ref;
  return copy;
}

/** Time- and size-bounded chronological event log (5 minutes by default). */
export class EyeEventLog {
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private entries: EyeTimelineEntry[] = [];
  private evicted = 0;
  private newestEvictedAt: number | null = null;

  constructor(options: EyeEventLogOptions = {}) {
    this.windowMs = assertPositiveInteger(
      "eventLog.windowMs",
      options.windowMs ?? EYE_EVENT_LOG_WINDOW_MS,
      1000,
      3_600_000,
    );
    this.maxEntries = assertPositiveInteger(
      "eventLog.maxEntries",
      options.maxEntries ?? EYE_EVENT_LOG_MAX_ENTRIES,
      1,
      100_000,
    );
  }

  private evict(entry: EyeTimelineEntry): void {
    this.evicted += 1;
    this.newestEvictedAt = this.newestEvictedAt === null ? entry.at : Math.max(this.newestEvictedAt, entry.at);
  }

  prune(now: number): number {
    const cutoff = now - this.windowMs;
    let removed = 0;
    while (this.entries.length > 0 && this.entries[0].at < cutoff) {
      const gone = this.entries.shift() as EyeTimelineEntry;
      this.evict(gone);
      removed += 1;
    }
    return removed;
  }

  add(entry: EyeTimelineEntry, now: number = Date.now()): void {
    this.prune(now);
    this.entries.push(cloneTimelineEntry(entry));
    while (this.entries.length > this.maxEntries) {
      const gone = this.entries.shift() as EyeTimelineEntry;
      this.evict(gone);
    }
  }

  between(from: number, to: number, now: number = Date.now()): { entries: EyeTimelineEntry[]; truncated: boolean } {
    this.prune(now);
    const entries = this.entries
      .filter((entry) => entry.at >= from && entry.at <= to)
      .map(cloneTimelineEntry);
    const truncated = this.newestEvictedAt !== null && this.newestEvictedAt >= from;
    return { entries, truncated };
  }

  all(now: number = Date.now()): EyeTimelineEntry[] {
    this.prune(now);
    return this.entries.map(cloneTimelineEntry);
  }

  stats(now: number = Date.now()): EyeEventLogStats {
    this.prune(now);
    return {
      entries: this.entries.length,
      windowMs: this.windowMs,
      maxEntries: this.maxEntries,
      evicted: this.evicted,
      oldestAt: this.entries.length > 0 ? this.entries[0].at : null,
      newestAt: this.entries.length > 0 ? this.entries[this.entries.length - 1].at : null,
    };
  }

  clear(): void {
    this.entries = [];
    this.evicted = 0;
    this.newestEvictedAt = null;
  }
}
