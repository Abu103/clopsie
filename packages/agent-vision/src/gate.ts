import { VisionError } from "./errors.js";
import {
  computeFingerprint,
  hammingDistanceHex,
  histogramDistance,
  type FrameFingerprint,
} from "./image.js";
import { MAX_KEYFRAMES } from "./limits.js";
import { collapseWhitespace, normalizeComparableText, textSimilarity } from "./text.js";
import type { A11yEvent, VisualFrame } from "./types.js";

export type KeyframeReason =
  | "first"
  | "key_moment"
  | "visual_change"
  | "ocr_diff"
  | "a11y_event"
  | "periodic_anchor";

export type KeyframeDropReason = "duplicate" | "coalesced" | "backpressure";

export interface Keyframe {
  id: string;
  frameId: string;
  tMs: number;
  width: number;
  height: number;
  reasons: KeyframeReason[];
  fingerprint: FrameFingerprint;
  ocrText?: string;
  packageName?: string;
  momentCaption?: string;
  momentSource?: string;
}

export interface GateDecision {
  frameId: string;
  tMs: number;
  kept: boolean;
  keyframeId?: string;
  reasons: KeyframeReason[];
  dropReason?: KeyframeDropReason;
}

export interface GateStats {
  considered: number;
  keyframes: number;
  droppedDuplicates: number;
  coalesced: number;
  droppedBackpressure: number;
}

export interface GateResult {
  keyframes: Keyframe[];
  decisions: GateDecision[];
  stats: GateStats;
}

export interface KeyframeGateOptions {
  /** Minimum spacing between kept keyframes' timestamps. Frames inside the window coalesce to the latest. Default 500 ms. */
  minKeyframeIntervalMs?: number;
  /** Maximum dHash Hamming distance still considered a duplicate. Default 4 of 64 bits. */
  dHashThreshold?: number;
  /** Maximum histogram L1/2 distance still considered a duplicate. Default 0.06. */
  histogramThreshold?: number;
  /** OCR token similarity at or above this is not a text change. Default 0.85. */
  ocrSimilarityThreshold?: number;
  /** Keep a frame at least this often even when it is a duplicate. 0 disables. Default 5000 ms. */
  periodicAnchorMs?: number;
  /** How far before/after an accessibility event a frame still matches it. Default 300 ms. */
  a11yWindowMs?: number;
  /** Hard cap on kept keyframes per gate run. Default 240. */
  maxKeyframes?: number;
  /** Frame ids that must be kept (for example AREC key moments). */
  forceFrameIds?: readonly string[];
  a11yEvents?: readonly A11yEvent[];
}

export interface RunKeyframeGateOptions extends KeyframeGateOptions {
  ocrTextByFrameId?: Map<string, string> | Record<string, string>;
}

interface LastKeyState {
  tMs: number;
  fingerprint: FrameFingerprint;
  ocrText: string;
}

interface PendingCandidate {
  frame: VisualFrame;
  fingerprint: FrameFingerprint;
  ocrText: string;
  reasons: KeyframeReason[];
}

const REASON_ORDER: readonly KeyframeReason[] = [
  "first",
  "key_moment",
  "a11y_event",
  "ocr_diff",
  "periodic_anchor",
  "visual_change",
];

function sortReasons(reasons: Iterable<KeyframeReason>): KeyframeReason[] {
  const set = new Set(reasons);
  return REASON_ORDER.filter((reason) => set.has(reason));
}

function mergeReasons(...groups: Array<Iterable<KeyframeReason>>): KeyframeReason[] {
  const all: KeyframeReason[] = [];
  for (const group of groups) {
    for (const reason of group) all.push(reason);
  }
  return sortReasons(all);
}

function validateFrame(frame: VisualFrame): void {
  if (typeof frame.id !== "string" || frame.id.length === 0 || frame.id.length > 128) {
    throw new VisionError("invalid_argument", "frame id must be a non-empty string up to 128 characters");
  }
  if (!Number.isFinite(frame.tMs) || frame.tMs < 0) {
    throw new VisionError("invalid_argument", `frame ${frame.id} has an invalid tMs`);
  }
  if (
    !Number.isInteger(frame.width) ||
    !Number.isInteger(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0
  ) {
    throw new VisionError("invalid_argument", `frame ${frame.id} has invalid dimensions`);
  }
  if (frame.rgba.byteLength !== frame.width * frame.height * 4) {
    throw new VisionError("invalid_argument", `frame ${frame.id} RGBA length does not match its dimensions`);
  }
}

function isNearDuplicate(a: FrameFingerprint, b: FrameFingerprint, dHashThreshold: number, histogramThreshold: number): boolean {
  const dh = hammingDistanceHex(a.dHash, b.dHash);
  if (dh > dHashThreshold) return false;
  return histogramDistance(a.histogram, b.histogram) <= histogramThreshold;
}

/** Streaming keyframe gate: drops duplicates, keeps change peaks, accessibility events, OCR changes, anchors, and applies backpressure. */
export class KeyframeGate {
  private readonly minIntervalMs: number;
  private readonly dHashThreshold: number;
  private readonly histogramThreshold: number;
  private readonly ocrSimilarityThreshold: number;
  private readonly periodicAnchorMs: number;
  private readonly a11yWindowMs: number;
  private readonly maxKeyframes: number;
  private readonly forceFrameIds: Set<string>;
  private readonly events: A11yEvent[];

  private eventCursor = 0;
  private lastKey: LastKeyState | null = null;
  private pending: PendingCandidate | null = null;
  private lastFrameTMs = -1;
  private seenFrames = new Set<string>();
  private keyframes: Keyframe[] = [];
  private frameOrder: Array<{ frameId: string; tMs: number }> = [];
  private decisions = new Map<string, GateDecision>();
  private stats: GateStats = {
    considered: 0,
    keyframes: 0,
    droppedDuplicates: 0,
    coalesced: 0,
    droppedBackpressure: 0,
  };
  private finished: GateResult | null = null;

  constructor(options: KeyframeGateOptions = {}) {
    this.minIntervalMs = options.minKeyframeIntervalMs ?? 500;
    this.dHashThreshold = options.dHashThreshold ?? 4;
    this.histogramThreshold = options.histogramThreshold ?? 0.06;
    this.ocrSimilarityThreshold = options.ocrSimilarityThreshold ?? 0.85;
    this.periodicAnchorMs = options.periodicAnchorMs ?? 5_000;
    this.a11yWindowMs = options.a11yWindowMs ?? 300;
    this.maxKeyframes = options.maxKeyframes ?? MAX_KEYFRAMES;
    if (!Number.isFinite(this.minIntervalMs) || this.minIntervalMs < 0) {
      throw new VisionError("invalid_argument", "minKeyframeIntervalMs must be a non-negative number");
    }
    if (!Number.isInteger(this.dHashThreshold) || this.dHashThreshold < 0 || this.dHashThreshold > 64) {
      throw new VisionError("invalid_argument", "dHashThreshold must be an integer between 0 and 64");
    }
    if (!Number.isFinite(this.histogramThreshold) || this.histogramThreshold < 0 || this.histogramThreshold > 1) {
      throw new VisionError("invalid_argument", "histogramThreshold must be between 0 and 1");
    }
    if (!Number.isFinite(this.ocrSimilarityThreshold) || this.ocrSimilarityThreshold < 0 || this.ocrSimilarityThreshold > 1) {
      throw new VisionError("invalid_argument", "ocrSimilarityThreshold must be between 0 and 1");
    }
    if (!Number.isFinite(this.periodicAnchorMs) || this.periodicAnchorMs < 0) {
      throw new VisionError("invalid_argument", "periodicAnchorMs must be a non-negative number");
    }
    if (!Number.isFinite(this.a11yWindowMs) || this.a11yWindowMs < 0) {
      throw new VisionError("invalid_argument", "a11yWindowMs must be a non-negative number");
    }
    if (!Number.isInteger(this.maxKeyframes) || this.maxKeyframes < 1) {
      throw new VisionError("invalid_argument", "maxKeyframes must be a positive integer");
    }
    this.forceFrameIds = new Set(options.forceFrameIds ?? []);
    this.events = [...(options.a11yEvents ?? [])].sort((a, b) => a.tMs - b.tMs);
  }

  private hasPendingA11y(tMs: number): boolean {
    if (this.eventCursor >= this.events.length) return false;
    return this.events[this.eventCursor].tMs <= tMs + this.a11yWindowMs;
  }

  private consumeA11y(tMs: number): void {
    const limit = tMs + this.a11yWindowMs;
    while (this.eventCursor < this.events.length && this.events[this.eventCursor].tMs <= limit) {
      this.eventCursor += 1;
    }
  }

  private keyframeFromFrame(
    frame: VisualFrame,
    fingerprint: FrameFingerprint,
    ocrText: string,
    reasons: KeyframeReason[],
  ): Keyframe {
    const keyframe: Keyframe = {
      id: `kf_${String(this.keyframes.length + 1).padStart(4, "0")}`,
      frameId: frame.id,
      tMs: frame.tMs,
      width: frame.width,
      height: frame.height,
      reasons: sortReasons(reasons),
      fingerprint,
    };
    if (ocrText.length > 0) keyframe.ocrText = ocrText;
    if (frame.packageName !== undefined) keyframe.packageName = frame.packageName;
    if (frame.momentCaption !== undefined) keyframe.momentCaption = frame.momentCaption;
    if (frame.momentSource !== undefined) keyframe.momentSource = frame.momentSource;
    return keyframe;
  }

  private emit(
    frame: VisualFrame,
    fingerprint: FrameFingerprint,
    ocrText: string,
    reasons: KeyframeReason[],
  ): void {
    const keyframe = this.keyframeFromFrame(frame, fingerprint, ocrText, reasons);
    this.keyframes.push(keyframe);
    this.decisions.set(frame.id, {
      frameId: frame.id,
      tMs: frame.tMs,
      kept: true,
      keyframeId: keyframe.id,
      reasons: [...keyframe.reasons],
    });
    this.lastKey = {
      tMs: frame.tMs,
      fingerprint,
      ocrText: normalizeComparableText(ocrText),
    };
    this.consumeA11y(frame.tMs);
  }

  private markDropped(frame: VisualFrame, dropReason: KeyframeDropReason, reasons: KeyframeReason[] = []): void {
    this.decisions.set(frame.id, {
      frameId: frame.id,
      tMs: frame.tMs,
      kept: false,
      reasons: sortReasons(reasons),
      dropReason,
    });
  }

  push(frame: VisualFrame, options: { ocrText?: string } = {}): void {
    if (this.finished !== null) {
      throw new VisionError("invalid_argument", "KeyframeGate has finished; create a new gate for another stream");
    }
    validateFrame(frame);
    if (this.seenFrames.has(frame.id)) {
      throw new VisionError("invalid_argument", `Duplicate frame id "${frame.id}"`);
    }
    if (frame.tMs < this.lastFrameTMs) {
      throw new VisionError("invalid_argument", "Frames must be pushed in non-decreasing tMs order");
    }
    this.seenFrames.add(frame.id);
    this.lastFrameTMs = frame.tMs;
    this.frameOrder.push({ frameId: frame.id, tMs: frame.tMs });
    this.stats.considered += 1;

    const fingerprint = computeFingerprint({ width: frame.width, height: frame.height, data: frame.rgba });
    const ocrText = options.ocrText !== undefined ? collapseWhitespace(options.ocrText) : "";

    if (this.lastKey === null) {
      this.emit(frame, fingerprint, ocrText, ["first"]);
      return;
    }

    const forced: KeyframeReason[] = [];
    if (this.forceFrameIds.has(frame.id)) forced.push("key_moment");
    if (this.hasPendingA11y(frame.tMs)) forced.push("a11y_event");
    const lastOcr = this.lastKey.ocrText;
    const currentOcr = normalizeComparableText(ocrText);
    if ((lastOcr.length > 0 || currentOcr.length > 0) && textSimilarity(lastOcr, currentOcr) < this.ocrSimilarityThreshold) {
      forced.push("ocr_diff");
    }
    if (this.periodicAnchorMs > 0 && frame.tMs - this.lastKey.tMs >= this.periodicAnchorMs) {
      forced.push("periodic_anchor");
    }
    if (this.pending !== null) {
      const carry = this.pending.reasons.filter((reason) => reason !== "visual_change" && reason !== "first");
      forced.push(...carry);
    }

    const nearLast = isNearDuplicate(fingerprint, this.lastKey.fingerprint, this.dHashThreshold, this.histogramThreshold);
    if (nearLast && forced.length === 0) {
      if (this.pending !== null) {
        // The screen came back to the last kept state; the pending transition was transient.
        this.markDropped(this.pending.frame, "coalesced", this.pending.reasons);
        this.stats.coalesced += 1;
        this.pending = null;
      }
      this.markDropped(frame, "duplicate");
      this.stats.droppedDuplicates += 1;
      return;
    }

    const candidateReasons = mergeReasons(forced, nearLast ? [] : ["visual_change"]);

    if (frame.tMs - this.lastKey.tMs < this.minIntervalMs) {
      if (this.pending !== null) {
        this.markDropped(this.pending.frame, "coalesced", this.pending.reasons);
        this.stats.coalesced += 1;
      }
      this.pending = { frame, fingerprint, ocrText, reasons: candidateReasons };
      return;
    }

    if (this.keyframes.length >= this.maxKeyframes) {
      if (this.pending !== null) {
        this.markDropped(this.pending.frame, "backpressure", this.pending.reasons);
        this.pending = null;
        this.stats.droppedBackpressure += 1;
      }
      this.markDropped(frame, "backpressure", candidateReasons);
      this.stats.droppedBackpressure += 1;
      return;
    }

    if (this.pending !== null) {
      this.markDropped(this.pending.frame, "coalesced", this.pending.reasons);
      this.stats.coalesced += 1;
      this.pending = null;
    }
    this.emit(frame, fingerprint, ocrText, candidateReasons);
  }

  finish(): GateResult {
    if (this.finished !== null) return this.finished;
    if (this.pending !== null) {
      const pending = this.pending;
      this.pending = null;
      if (this.keyframes.length >= this.maxKeyframes) {
        this.markDropped(pending.frame, "backpressure", pending.reasons);
        this.stats.droppedBackpressure += 1;
      } else {
        this.emit(pending.frame, pending.fingerprint, pending.ocrText, pending.reasons);
      }
    }
    const decisions: GateDecision[] = [];
    for (const entry of this.frameOrder) {
      const decision = this.decisions.get(entry.frameId);
      if (decision !== undefined) {
        decisions.push(decision);
      } else {
        decisions.push({
          frameId: entry.frameId,
          tMs: entry.tMs,
          kept: false,
          reasons: [],
          dropReason: "duplicate",
        });
      }
    }
    this.stats.keyframes = this.keyframes.length;
    this.finished = { keyframes: [...this.keyframes], decisions, stats: { ...this.stats } };
    return this.finished;
  }
}

/** Convenience wrapper around KeyframeGate for a finite batch of frames. */
export function runKeyframeGate(frames: readonly VisualFrame[], options: RunKeyframeGateOptions = {}): GateResult {
  const ordered = [...frames].sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id));
  const gate = new KeyframeGate(options);
  for (const frame of ordered) {
    let ocrText: string | undefined;
    if (options.ocrTextByFrameId !== undefined) {
      ocrText =
        options.ocrTextByFrameId instanceof Map
          ? options.ocrTextByFrameId.get(frame.id)
          : options.ocrTextByFrameId[frame.id];
    }
    gate.push(frame, ocrText === undefined ? {} : { ocrText });
  }
  return gate.finish();
}
