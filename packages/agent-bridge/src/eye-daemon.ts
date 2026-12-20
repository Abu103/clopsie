/**
 * Eye daemon for one phone session: materialized state, stable refs, 5 minute
 * event log, 60 second encoded-frame ring, OCR cache, settle semantics, clip,
 * MP4 export, and local question answering.
 */

import { BridgeError } from "./errors.js";
import {
  buildBridgeActionInput,
  parseEyeActInput,
  summarizeEyeActInput,
  summarizeBridgeActionInput,
} from "./eye-actions.js";
import { createDefaultAskProvider, type EyeAskProvider } from "./eye-ask.js";
import { EyeEventLog, EyeFrameRing, type EyeFrame } from "./eye-ring.js";
import { EyeOcrCache, NOOP_OCR_PROVIDER, type EyeOcrProvider } from "./eye-ocr.js";
import { cloneEyeState, diffEyeStates, EyeMaterializer } from "./eye-state.js";
import type {
  EyeActInput,
  EyeActResult,
  EyeAskOptions,
  EyeAskResult,
  EyeBounds,
  EyeClipOptions,
  EyeClipResult,
  EyeDaemonStatus,
  EyeKeyframe,
  EyeOcrRegion,
  EyeState,
  EyeStateDiff,
  EyeTimelineEntry,
  EyeVideoOptions,
  EyeVideoResult,
  EyeWatchOptions,
  EyeWatchResult,
} from "./eye-types.js";
import {
  EYE_ACT_DEFAULT_QUIET_MS,
  EYE_ACT_DEFAULT_SETTLE_TIMEOUT_MS,
  EYE_ACT_MAX_QUIET_MS,
  EYE_ACT_MAX_SETTLE_TIMEOUT_MS,
  EYE_ACT_MIN_QUIET_MS,
  EYE_ACT_MIN_SETTLE_TIMEOUT_MS,
  EYE_ASK_DEFAULT_TIMEOUT_MS,
  EYE_ASK_MAX_ANSWER_CHARS,
  EYE_ASK_MAX_QUESTION_CHARS,
  EYE_ASK_MAX_TIMEOUT_MS,
  EYE_ASK_MIN_TIMEOUT_MS,
  EYE_CLIP_DEFAULT_MAX_KEYFRAMES,
  EYE_CLIP_DEFAULT_SECONDS,
  EYE_CLIP_MAX_KEYFRAMES,
  EYE_CLIP_MAX_KEYFRAME_BYTES,
  EYE_CLIP_MAX_SECONDS,
  EYE_CLIP_MIN_SECONDS,
  EYE_OCR_MAX_BLOCKS,
  EYE_OCR_MAX_TEXT_CHARS,
  EYE_TIMELINE_MAX_ENTRIES,
  EYE_VIDEO_DEFAULT_FPS,
  EYE_VIDEO_MAX_FPS,
  EYE_VIDEO_MAX_FRAMES,
  EYE_VIDEO_MAX_SECONDS,
  EYE_VIDEO_MIN_FPS,
  EYE_WATCH_DEFAULT_TIMEOUT_MS,
  EYE_WATCH_MAX_TIMEOUT_MS,
} from "./eye-types.js";
import { EyeVideoExporter, type EyeVideoExporterOptions } from "./eye-video.js";
import type {
  BridgeActionResult,
  BridgeEventMessage,
  BridgeResolvedSnapshot,
} from "./protocol.js";
import type { BridgeActionInput } from "./session.js";
import type { BridgeScreenshotEntry } from "./state.js";

export interface EyeOptions {
  now?: () => number;
  eventLogWindowMs?: number;
  eventLogMaxEntries?: number;
  frameRingWindowMs?: number;
  frameRingMaxFrames?: number;
  frameRingMaxBytes?: number;
  ocrCacheMaxEntries?: number;
  ocrProvider?: EyeOcrProvider;
  askProvider?: EyeAskProvider;
  video?: EyeVideoExporterOptions;
  videoExporter?: EyeVideoExporter;
  settleTimeoutMs?: number;
  settleQuietMs?: number;
}

export interface EyeDaemonOptions extends EyeOptions {
  deviceId: string;
  startedAt?: number;
}

interface RevisionWaiter {
  afterRevision: number;
  predicate?: () => boolean;
  resolve: (changed: boolean) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface OcrResultText {
  text: string[];
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
}

function capSummary(value: string): string {
  const compact = value.replace(/\s+/g, " ").trim();
  return compact.length > 500 ? `${compact.slice(0, 500)}...` : compact;
}

function ocrTextFromRegions(regions: EyeOcrRegion[]): OcrResultText {
  const text: string[] = [];
  const seen = new Set<string>();
  let chars = 0;
  let truncated = false;
  for (const region of regions) {
    const value = region.text.trim();
    if (value.length === 0 || seen.has(value)) continue;
    if (text.length >= 100 || chars + value.length > 32_768) {
      truncated = true;
      continue;
    }
    seen.add(value);
    text.push(value);
    chars += value.length;
  }
  return { text, truncated };
}

function ocrSignature(regions: EyeOcrRegion[]): string {
  return regions
    .map((region) => `${region.regionHash}|${region.bounds.join(",")}|${region.text}`)
    .join("\u0000");
}

function redactEventDetail(value: unknown, depth: number, isTextEvent: boolean): unknown {
  if (depth > 6) return "[depth limit]";
  if (typeof value === "string") return value.length > 200 ? `${value.slice(0, 200)}...` : value;
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redactEventDetail(entry, depth + 1, isTextEvent));
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (/(pass(word|code)?|secret|token|pin)/i.test(key)) {
      copy[key] = "[redacted]";
    } else if (isTextEvent && /^(text|value)$/i.test(key) && typeof entry === "string") {
      copy[key] = `[${entry.length} chars redacted]`;
    } else {
      copy[key] = redactEventDetail(entry, depth + 1, isTextEvent);
    }
  }
  return copy;
}

function safeEventDetailPreview(event: BridgeEventMessage): string {
  if (event.detail === undefined) return "";
  const isTextEvent = event.event.toLowerCase().includes("text");
  const detail = redactEventDetail(event.detail, 0, isTextEvent);
  let raw: string;
  try {
    raw = JSON.stringify(detail);
  } catch {
    raw = "[unserializable detail]";
  }
  return raw.length > 240 ? `${raw.slice(0, 240)}...` : raw;
}

function summarizeDiff(diff: EyeStateDiff): string {
  const parts: string[] = [];
  if (diff.appChanged) {
    parts.push(`app ${diff.app.package}${diff.app.title !== null ? ` "${clipText(diff.app.title, 80)}"` : ""}`);
  }
  if (diff.screenChanged) parts.push(`screen ${diff.screen.width}x${diff.screen.height}`);
  if (diff.focus !== null) {
    const from = diff.focus.from ?? "none";
    const to = diff.focus.to ?? "none";
    parts.push(from === to ? `focus ${to} changed` : `focus ${from} -> ${to}`);
  }
  if (diff.added.length > 0) {
    const items = diff.added.slice(0, 4).map((node) => `${node.ref} ${node.role}${node.label ? ` "${clipText(node.label, 40)}"` : ""}`);
    parts.push(`+${diff.added.length} added (${items.join(", ")}${diff.added.length > 4 ? ", ..." : ""})`);
  }
  if (diff.updated.length > 0) {
    const items = diff.updated.slice(0, 4).map((item) => `${item.ref}(${item.changes.join("/")})`);
    parts.push(`~${diff.updated.length} updated (${items.join(", ")}${diff.updated.length > 4 ? ", ..." : ""})`);
  }
  if (diff.removed.length > 0) {
    const items = diff.removed.slice(0, 4).map((node) => `${node.ref} ${node.role}`);
    parts.push(`-${diff.removed.length} removed (${items.join(", ")}${diff.removed.length > 4 ? ", ..." : ""})`);
  }
  if (diff.visibleText.added.length > 0) parts.push(`text +${diff.visibleText.added.length}`);
  if (diff.visibleText.removed.length > 0) parts.push(`text -${diff.visibleText.removed.length}`);
  if (diff.ocrText.added.length > 0) parts.push(`ocr +${diff.ocrText.added.length}`);
  if (diff.ocrText.removed.length > 0) parts.push(`ocr -${diff.ocrText.removed.length}`);
  if (diff.events.length > 0) parts.push(`${diff.events.length} event(s)`);
  if (parts.length === 0) return "no materialized change";
  return parts.join(", ");
}

function selectEvenly<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items.slice();
  if (max === 1) return [items[items.length - 1]];
  const result: T[] = [];
  for (let index = 0; index < max; index += 1) {
    const pick = Math.round((index * (items.length - 1)) / (max - 1));
    const value = items[pick];
    if (result.length === 0 || result[result.length - 1] !== value) result.push(value);
  }
  return result;
}

function validateInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError("invalid_argument", `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export class EyeDaemon {
  readonly deviceId: string;
  readonly startedAt: number;
  private readonly now: () => number;
  private readonly materializer = new EyeMaterializer();
  private readonly frameRing: EyeFrameRing;
  private readonly eventLog: EyeEventLog;
  private readonly ocrCache: EyeOcrCache;
  private readonly ocrProvider: EyeOcrProvider;
  private readonly askProvider: EyeAskProvider;
  private readonly videoExporter: EyeVideoExporter;
  private readonly defaultSettleTimeoutMs: number;
  private readonly defaultQuietMs: number;
  private readonly revisionWaiters = new Set<RevisionWaiter>();
  private readonly ocrIdleWaiters: Array<() => void> = [];
  private readonly recentEvents: Array<{ revision: number; at: number; event: BridgeEventMessage }> = [];
  private currentState: EyeState | null = null;
  private lastDiff: EyeStateDiff | null = null;
  private revision = 0;
  private lastRevisionAt: number | null = null;
  private treeTruncated = false;
  private ocrTextTruncated = false;
  private pendingOcrRegions: EyeOcrRegion[] = [];
  private ocrRunning = false;
  private ocrPendingFrame: EyeFrame | null = null;
  private ocrCompleted = 0;
  private ocrFailed = 0;
  private ocrDroppedFrames = 0;
  private lastOcrError: string | null = null;
  private lastAppliedOcrFrameSeq = -1;
  private closed = false;
  private closedError: BridgeError | null = null;

  constructor(options: EyeDaemonOptions) {
    this.deviceId = options.deviceId;
    this.now = options.now ?? (() => Date.now());
    this.startedAt = options.startedAt ?? this.now();
    this.defaultSettleTimeoutMs = options.settleTimeoutMs ?? EYE_ACT_DEFAULT_SETTLE_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(this.defaultSettleTimeoutMs) ||
      this.defaultSettleTimeoutMs < EYE_ACT_MIN_SETTLE_TIMEOUT_MS ||
      this.defaultSettleTimeoutMs > EYE_ACT_MAX_SETTLE_TIMEOUT_MS
    ) {
      throw new BridgeError(
        "invalid_argument",
        `settleTimeoutMs must be an integer between ${EYE_ACT_MIN_SETTLE_TIMEOUT_MS} and ${EYE_ACT_MAX_SETTLE_TIMEOUT_MS}`,
      );
    }
    this.defaultQuietMs = options.settleQuietMs ?? EYE_ACT_DEFAULT_QUIET_MS;
    if (
      !Number.isSafeInteger(this.defaultQuietMs) ||
      this.defaultQuietMs < EYE_ACT_MIN_QUIET_MS ||
      this.defaultQuietMs > EYE_ACT_MAX_QUIET_MS
    ) {
      throw new BridgeError(
        "invalid_argument",
        `settleQuietMs must be an integer between ${EYE_ACT_MIN_QUIET_MS} and ${EYE_ACT_MAX_QUIET_MS}`,
      );
    }
    this.frameRing = new EyeFrameRing({
      ...(options.frameRingWindowMs !== undefined ? { windowMs: options.frameRingWindowMs } : {}),
      ...(options.frameRingMaxFrames !== undefined ? { maxFrames: options.frameRingMaxFrames } : {}),
      ...(options.frameRingMaxBytes !== undefined ? { maxBytes: options.frameRingMaxBytes } : {}),
    });
    this.eventLog = new EyeEventLog({
      ...(options.eventLogWindowMs !== undefined ? { windowMs: options.eventLogWindowMs } : {}),
      ...(options.eventLogMaxEntries !== undefined ? { maxEntries: options.eventLogMaxEntries } : {}),
    });
    this.ocrCache = new EyeOcrCache({
      ...(options.ocrCacheMaxEntries !== undefined ? { maxEntries: options.ocrCacheMaxEntries } : {}),
    });
    this.ocrProvider = options.ocrProvider ?? NOOP_OCR_PROVIDER;
    this.askProvider = options.askProvider ?? createDefaultAskProvider();
    this.videoExporter = options.videoExporter ?? new EyeVideoExporter(options.video ?? {});
  }

  get isRunning(): boolean {
    return !this.closed;
  }

  get hasState(): boolean {
    return this.currentState !== null;
  }

  get currentRevision(): number {
    return this.revision;
  }

  get frameCount(): number {
    return this.frameRing.stats().frames;
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw this.closedError ?? new BridgeError("eye_not_started", "Eye daemon is stopped", { hint: "Call eye_start." });
    }
  }

  /** Seed from existing bridge cache without emitting watcher revisions for old events. */
  seed(
    snapshot: BridgeResolvedSnapshot | null,
    events: BridgeEventMessage[] = [],
    screenshot: BridgeScreenshotEntry | null = null,
  ): void {
    if (this.closed) return;
    if (snapshot !== null) this.ingestSnapshot(snapshot);
    for (const event of events) this.ingestEvent(event, { seed: true });
    if (screenshot !== null) this.ingestScreenshot(screenshot);
  }

  ingestSnapshot(snapshot: BridgeResolvedSnapshot): void {
    if (this.closed) return;
    const now = this.now();
    const tree = this.materializer.applySnapshot(snapshot);
    const previous = this.currentState;
    const nextRevision = this.revision + 1;
    const sameSurface =
      previous !== null &&
      previous.app.package === tree.package &&
      previous.screen.width === tree.screen.width &&
      previous.screen.height === tree.screen.height;
    let ocrRegions: EyeOcrRegion[];
    let ocrText: string[];
    if (sameSurface && previous !== null) {
      ocrRegions = previous.ocrRegions.map((region) => ({ ...region, bounds: [...region.bounds] as EyeBounds }));
      ocrText = [...previous.ocrText];
    } else if (this.pendingOcrRegions.length > 0) {
      ocrRegions = this.pendingOcrRegions.map((region) => ({ ...region, bounds: [...region.bounds] as EyeBounds }));
      const pendingText = ocrTextFromRegions(ocrRegions);
      ocrText = pendingText.text;
      this.ocrTextTruncated = pendingText.truncated;
      this.pendingOcrRegions = [];
    } else {
      ocrRegions = [];
      ocrText = [];
      this.ocrTextTruncated = false;
    }
    this.treeTruncated = tree.truncated;
    const nextState: EyeState = {
      seq: snapshot.seq,
      timestamp: snapshot.timestamp,
      revision: nextRevision,
      materializedAt: now,
      app: { package: tree.package, title: tree.title },
      screen: { width: tree.screen.width, height: tree.screen.height },
      focused: tree.focused,
      visibleText: tree.visibleText,
      interactive: tree.interactive,
      ocrText,
      ocrRegions,
      frame: this.frameRing.latestMeta(),
      nodeCount: tree.nodeCount,
      truncated: tree.truncated || this.ocrTextTruncated,
    };
    const diff = diffEyeStates(previous, nextState, {
      events: [],
      baseRevision: previous?.revision ?? 0,
    });
    if (!diff.changed) {
      nextState.revision = this.revision;
      diff.revision = this.revision;
      this.currentState = nextState;
      this.lastDiff = diff;
      return;
    }
    this.eventLog.add(
      {
        at: now,
        revision: nextRevision,
        seq: snapshot.seq,
        kind: "state",
        summary: capSummary(`snapshot seq ${snapshot.seq}: ${summarizeDiff(diff)}`),
      },
      now,
    );
    this.publishState(nextState, diff);
  }

  ingestEvent(event: BridgeEventMessage, options: { seed?: boolean } = {}): void {
    if (this.closed) return;
    const now = this.now();
    const detailPreview = safeEventDetailPreview(event);
    const summary = capSummary(
      `${event.event} on ${event.package}${detailPreview.length > 0 ? `: ${detailPreview}` : ""}`,
    );
    if (options.seed === true || this.currentState === null) {
      this.eventLog.add(
        {
          at: now,
          revision: this.currentState !== null ? this.revision : null,
          seq: event.seq,
          kind: "event",
          summary,
          event: event.event,
        },
        now,
      );
      return;
    }
    this.materializer.applyFocusEvent(event);
    this.materializer.applyWindowEvent(event);
    const previous = cloneEyeState(this.currentState as EyeState);
    const tree = this.materializer.describe();
    this.treeTruncated = tree.truncated;
    const nextRevision = this.revision + 1;
    const nextState: EyeState = {
      ...previous,
      seq: event.seq,
      timestamp: event.timestamp,
      revision: nextRevision,
      materializedAt: now,
      app: { package: tree.package, title: tree.title },
      screen: { width: tree.screen.width, height: tree.screen.height },
      focused: tree.focused,
      visibleText: tree.visibleText,
      interactive: tree.interactive,
      frame: this.frameRing.latestMeta(),
      nodeCount: tree.nodeCount,
      truncated: tree.truncated || this.ocrTextTruncated,
    };
    const diff = diffEyeStates(previous, nextState, {
      events: [event],
      baseRevision: previous.revision,
    });
    this.eventLog.add(
      {
        at: now,
        revision: nextRevision,
        seq: event.seq,
        kind: "event",
        summary,
        event: event.event,
      },
      now,
    );
    this.recentEvents.push({ revision: nextRevision, at: now, event });
    while (this.recentEvents.length > 500) this.recentEvents.shift();
    this.publishState(nextState, diff);
  }

  ingestScreenshot(entry: BridgeScreenshotEntry): void {
    if (this.closed) return;
    const now = this.now();
    const added = this.frameRing.add(
      {
        seq: entry.seq,
        timestamp: entry.timestamp,
        receivedAt: entry.receivedAt,
        width: entry.width,
        height: entry.height,
        data: entry.data,
      },
      now,
    );
    if (added.dropped || added.frame === null) return;
    if (this.ocrProvider.name === "none") return;
    if (this.ocrRunning) {
      if (this.ocrPendingFrame !== null) this.ocrDroppedFrames += 1;
      this.ocrPendingFrame = added.frame;
      return;
    }
    this.ocrPendingFrame = added.frame;
    void this.runOcrLoop();
  }

  private async runOcrLoop(): Promise<void> {
    if (this.ocrRunning) return;
    this.ocrRunning = true;
    try {
      while (!this.closed && this.ocrPendingFrame !== null) {
        const frame = this.ocrPendingFrame;
        this.ocrPendingFrame = null;
        try {
          const bounds: EyeBounds = [0, 0, frame.width, frame.height];
          const result = await this.ocrCache.recognize(
            { data: frame.data, bounds, width: frame.width, height: frame.height },
            this.ocrProvider,
          );
          if (this.closed) break;
          const regions: EyeOcrRegion[] = result.blocks.map((block) => {
            const region: EyeOcrRegion = {
              text: block.text,
              bounds: block.bounds ? [block.bounds[0], block.bounds[1], block.bounds[2], block.bounds[3]] : [...bounds],
              regionHash: result.regionHash,
              frameSeq: frame.seq,
            };
            if (block.confidence !== undefined) region.confidence = block.confidence;
            return region;
          });
          frame.ocrRegions = regions;
          this.ocrCompleted += 1;
          this.applyOcrFromFrame(frame, regions);
        } catch (error) {
          this.ocrFailed += 1;
          this.lastOcrError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
        }
      }
    } finally {
      this.ocrRunning = false;
      if (!this.closed && this.ocrPendingFrame !== null) {
        void this.runOcrLoop();
      } else {
        this.resolveOcrIdle();
      }
    }
  }

  private applyOcrFromFrame(frame: EyeFrame, regions: EyeOcrRegion[]): void {
    if (this.closed) return;
    const latest = this.frameRing.latest();
    if (latest !== null && latest.seq > frame.seq) return;
    if (frame.seq < this.lastAppliedOcrFrameSeq) return;
    this.lastAppliedOcrFrameSeq = frame.seq;
    const now = this.now();
    const text = ocrTextFromRegions(regions);
    if (this.currentState === null) {
      this.pendingOcrRegions = regions.map((region) => ({ ...region, bounds: [...region.bounds] as EyeBounds }));
      this.ocrTextTruncated = text.truncated;
      return;
    }
    const previous = cloneEyeState(this.currentState);
    if (ocrSignature(previous.ocrRegions) === ocrSignature(regions)) {
      this.ocrTextTruncated = text.truncated;
      return;
    }
    this.ocrTextTruncated = text.truncated;
    const nextRevision = this.revision + 1;
    const nextState: EyeState = {
      ...previous,
      revision: nextRevision,
      materializedAt: now,
      ocrText: text.text,
      ocrRegions: regions.map((region) => ({ ...region, bounds: [...region.bounds] as EyeBounds })),
      truncated: this.treeTruncated || text.truncated,
    };
    const diff = diffEyeStates(previous, nextState, {
      events: [],
      baseRevision: previous.revision,
    });
    this.eventLog.add(
      {
        at: now,
        revision: nextRevision,
        seq: previous.seq,
        kind: "ocr",
        summary: capSummary(
          `OCR ${regions.length} block(s)${text.text.length > 0 ? `: ${clipText(text.text.join(" | "), 180)}` : " (no text)"}`,
        ),
      },
      now,
    );
    this.publishState(nextState, diff);
  }

  waitForOcrIdle(): Promise<void> {
    if (this.closed || (!this.ocrRunning && this.ocrPendingFrame === null)) return Promise.resolve();
    return new Promise<void>((resolvePromise) => {
      this.ocrIdleWaiters.push(resolvePromise);
    });
  }

  private resolveOcrIdle(): void {
    for (const resolvePromise of this.ocrIdleWaiters.splice(0)) resolvePromise();
  }

  private publishState(nextState: EyeState, diff: EyeStateDiff): void {
    this.currentState = nextState;
    this.lastDiff = diff;
    this.revision = nextState.revision;
    this.lastRevisionAt = this.now();
    this.notifyRevision();
  }

  private notifyRevision(): void {
    for (const waiter of [...this.revisionWaiters]) {
      if (this.revision <= waiter.afterRevision) continue;
      if (waiter.predicate !== undefined && !waiter.predicate()) continue;
      this.revisionWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(true);
    }
  }

  private waitForRevision(afterRevision: number, timeoutMs: number, predicate?: () => boolean): Promise<boolean> {
    if (this.closed) {
      return Promise.reject(
        this.closedError ?? new BridgeError("eye_not_started", "Eye daemon is stopped", { hint: "Call eye_start." }),
      );
    }
    if (this.revision > afterRevision && (predicate === undefined || predicate())) {
      return Promise.resolve(true);
    }
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise<boolean>((resolvePromise, rejectPromise) => {
      const waiter: RevisionWaiter = {
        afterRevision,
        ...(predicate !== undefined ? { predicate } : {}),
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          if (this.revisionWaiters.delete(waiter)) resolvePromise(false);
        }, timeoutMs),
      };
      this.revisionWaiters.add(waiter);
    });
  }

  private rejectWaiters(error: BridgeError): void {
    for (const waiter of [...this.revisionWaiters]) {
      this.revisionWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  recordAction(info: {
    action: string;
    summary: string;
    ref?: string;
    ok: boolean;
    error?: string;
    at?: number;
  }): void {
    if (this.closed) return;
    const at = info.at ?? this.now();
    // openUrl errors are never recorded with phone-supplied text: the URL can carry
    // tokens or personal data in its path, query, or fragment.
    const errorText = info.action === "openUrl" ? undefined : info.error;
    const suffix = info.ok
      ? ""
      : ` [failed${errorText !== undefined && errorText.length > 0 ? `: ${clipText(errorText, 120)}` : ""}]`;
    const entry: EyeTimelineEntry = {
      at,
      revision: this.currentState !== null ? this.revision : null,
      seq: this.currentState?.seq ?? null,
      kind: "action",
      summary: capSummary(`${info.summary}${suffix}`),
      action: info.action,
    };
    if (info.ref !== undefined) entry.ref = info.ref;
    this.eventLog.add(entry, at);
  }

  recordBridgeAction(input: BridgeActionInput, ok: boolean, error?: string, at?: number): void {
    const phoneRef = input.ref;
    const stableRef = phoneRef !== undefined ? this.materializer.currentTree?.wireToStable.get(phoneRef) : undefined;
    this.recordAction({
      action: input.action,
      summary: summarizeBridgeActionInput(input),
      ...(phoneRef !== undefined ? { ref: phoneRef } : stableRef !== undefined ? { ref: stableRef } : {}),
      ok,
      ...(error !== undefined ? { error } : {}),
      ...(at !== undefined ? { at } : {}),
    });
  }

  tryState(): EyeState | null {
    if (this.currentState === null) return null;
    return this.getState();
  }

  getState(): EyeState {
    this.ensureOpen();
    if (this.currentState === null) {
      throw new BridgeError("no_snapshot", "Eye daemon has not materialized a snapshot yet", {
        hint: "Call bridge_connect and wait for the initial snapshot, then eye_start.",
      });
    }
    const copy = cloneEyeState(this.currentState);
    copy.frame = this.frameRing.latestMeta();
    return copy;
  }

  getLastDiff(): EyeStateDiff | null {
    return this.lastDiff;
  }

  watch(options: EyeWatchOptions = {}): Promise<EyeWatchResult> {
    try {
      this.ensureOpen();
      if (this.currentState === null) {
        throw new BridgeError("no_snapshot", "Eye daemon has not materialized a snapshot yet", {
          hint: "Call bridge_connect and wait for the initial snapshot, then eye_start.",
        });
      }
      if (options.sinceSeq !== undefined && options.sinceRevision !== undefined) {
        throw new BridgeError("invalid_argument", "pass sinceSeq or sinceRevision, not both");
      }
      const sinceSeq = options.sinceSeq;
      const sinceRevision = options.sinceRevision;
      if (sinceSeq !== undefined && (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0)) {
        throw new BridgeError("invalid_argument", "sinceSeq must be a non-negative safe integer");
      }
      if (sinceRevision !== undefined && (!Number.isSafeInteger(sinceRevision) || sinceRevision < 0)) {
        throw new BridgeError("invalid_argument", "sinceRevision must be a non-negative safe integer");
      }
      const timeoutMs = options.timeoutMs ?? EYE_WATCH_DEFAULT_TIMEOUT_MS;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > EYE_WATCH_MAX_TIMEOUT_MS) {
        throw new BridgeError(
          "invalid_argument",
          `timeoutMs must be an integer between 0 and ${EYE_WATCH_MAX_TIMEOUT_MS}`,
        );
      }
      const currentRevision = this.revision;
      const stateNow = this.getState();
      const immediate =
        sinceRevision !== undefined
          ? currentRevision > sinceRevision
          : sinceSeq !== undefined
            ? stateNow.seq > sinceSeq
            : false;
      if (immediate) {
        return Promise.resolve(this.buildWatchResult(stateNow, true, false, sinceSeq, sinceRevision));
      }
      const afterRevision = sinceRevision !== undefined ? sinceRevision : currentRevision;
      const predicate =
        sinceRevision === undefined && sinceSeq !== undefined
          ? () => (this.currentState?.seq ?? 0) > sinceSeq
          : undefined;
      return this.waitForRevision(afterRevision, timeoutMs, predicate).then((changed) => {
        const state = this.getState();
        if (changed) return this.buildWatchResult(state, true, false, sinceSeq, sinceRevision);
        return this.buildWatchResult(state, false, true, sinceSeq, sinceRevision);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private buildWatchResult(
    state: EyeState,
    changed: boolean,
    timedOut: boolean,
    sinceSeq: number | undefined,
    sinceRevision: number | undefined,
  ): EyeWatchResult {
    let diff: EyeStateDiff | null = null;
    if (changed && this.lastDiff !== null) {
      diff = cloneEyeStateDiff(this.lastDiff);
    }
    return {
      changed,
      timedOut,
      sinceSeq: sinceSeq ?? null,
      sinceRevision: sinceRevision ?? null,
      seq: state.seq,
      revision: state.revision,
      timestamp: state.timestamp,
      state,
      diff,
    };
  }

  async act(
    rawInput: EyeActInput | Record<string, unknown>,
    execute: (input: BridgeActionInput) => Promise<BridgeActionResult>,
  ): Promise<EyeActResult> {
    this.ensureOpen();
    if (this.currentState === null) {
      throw new BridgeError("no_snapshot", "Eye daemon has not materialized a snapshot yet", {
        hint: "Call bridge_connect and wait for the initial snapshot, then eye_start.",
      });
    }
    const input = parseEyeActInput(rawInput);
    const settleTimeoutMs = input.settleTimeoutMs ?? this.defaultSettleTimeoutMs;
    validateInteger(
      "settleTimeoutMs",
      settleTimeoutMs,
      EYE_ACT_MIN_SETTLE_TIMEOUT_MS,
      EYE_ACT_MAX_SETTLE_TIMEOUT_MS,
    );
    const quietMs = this.defaultQuietMs;
    const stableRef = input.ref !== undefined
      ? this.materializer.currentTree?.nodes.has(input.ref)
        ? input.ref
        : this.materializer.currentTree?.wireToStable.get(input.ref)
      : undefined;
    const bridgeInput = buildBridgeActionInput(input, (ref) => this.materializer.resolveRef(ref));
    const phoneRef = bridgeInput.ref;
    const summary = summarizeEyeActInput(input, {
      ...(stableRef !== undefined ? { stableRef } : {}),
      ...(phoneRef !== undefined ? { phoneRef } : {}),
    });
    const baseState = this.getState();
    const baseRevision = this.revision;
    const baseSeq = baseState.seq;
    const startedAt = this.now();

    let actionResult: BridgeActionResult;
    try {
      actionResult = await execute(bridgeInput);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordAction({
        action: input.action,
        summary,
        ok: false,
        error: message,
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        at: this.now(),
      });
      throw error;
    }
    const actionDoneAt = this.now();
    this.recordAction({
      action: input.action,
      summary,
      ok: true,
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      at: actionDoneAt,
    });

    const deadline = actionDoneAt + settleTimeoutMs;
    const meaningful = (): boolean => this.lastDiff !== null && this.lastDiff.changed;
    let observed = this.revision > baseRevision && meaningful();
    if (!observed) {
      const remaining = deadline - this.now();
      if (remaining > 0) {
        observed = await this.waitForRevision(baseRevision, remaining, meaningful);
      }
    }
    let quiescent = false;
    if (observed && !this.closed) {
      let lastSeenRevision = this.revision;
      let lastChangeAt = this.lastRevisionAt ?? this.now();
      for (;;) {
        if (this.closed) break;
        const currentNow = this.now();
        if (currentNow >= deadline) break;
        const quietStart = Math.max(lastChangeAt, actionDoneAt);
        const quietRemaining = quietStart + quietMs - currentNow;
        if (quietRemaining <= 0) {
          quiescent = true;
          break;
        }
        const waitMs = Math.min(quietRemaining, deadline - currentNow);
        const changed = await this.waitForRevision(lastSeenRevision, waitMs, meaningful);
        if (changed) {
          lastSeenRevision = this.revision;
          lastChangeAt = this.lastRevisionAt ?? this.now();
          continue;
        }
        // The waiter can miss a revision that landed between the timeout and this check.
        if (this.revision > lastSeenRevision && meaningful()) {
          lastSeenRevision = this.revision;
          lastChangeAt = this.lastRevisionAt ?? this.now();
          continue;
        }
        const checkNow = this.now();
        if (checkNow >= Math.max(lastChangeAt, actionDoneAt) + quietMs) {
          quiescent = true;
          break;
        }
        if (checkNow >= deadline) break;
      }
    }
    const finalState = this.getState();
    const finishedAt = this.now();
    const settled = observed && quiescent;
    const timedOut = !settled;
    let diff: EyeStateDiff | null = null;
    if (observed) {
      const events = this.recentEvents
        .filter((entry) => entry.revision > baseRevision)
        .map((entry) => entry.event);
      diff = diffEyeStates(baseState, finalState, {
        events,
        baseRevision,
        baseSeq,
      });
    }
    return {
      action: actionResult,
      settled,
      timedOut,
      changed: observed && diff !== null && diff.changed,
      baseSeq,
      baseRevision,
      seq: finalState.seq,
      revision: finalState.revision,
      elapsedMs: Math.max(0, finishedAt - startedAt),
      actionElapsedMs: actionResult.elapsedMs,
      settleMs: Math.max(0, finishedAt - actionDoneAt),
      quietMs,
      settleTimeoutMs,
      diff,
      state: finalState,
    };
  }

  clip(options: EyeClipOptions = {}): EyeClipResult {
    this.ensureOpen();
    const state = this.getState();
    const seconds = validateInteger("seconds", options.seconds ?? EYE_CLIP_DEFAULT_SECONDS, EYE_CLIP_MIN_SECONDS, EYE_CLIP_MAX_SECONDS);
    const maxKeyframes = validateInteger(
      "maxKeyframes",
      options.maxKeyframes ?? EYE_CLIP_DEFAULT_MAX_KEYFRAMES,
      1,
      EYE_CLIP_MAX_KEYFRAMES,
    );
    if (options.includeFrames !== undefined && typeof options.includeFrames !== "boolean") {
      throw new BridgeError("invalid_argument", "includeFrames must be a boolean");
    }
    const includeFrames = options.includeFrames ?? true;
    const now = this.now();
    const from = now - seconds * 1000;
    this.frameRing.prune(now);
    const frames = this.frameRing.framesInWindow(now, seconds);
    const ringStats = this.frameRing.stats(now);
    if (ringStats.frames === 0) this.frameRing.prune(now);

    const runs: EyeFrame[] = [];
    for (const frame of frames) {
      if (runs.length > 0 && runs[runs.length - 1].hash === frame.hash) runs[runs.length - 1] = frame;
      else runs.push(frame);
    }
    const selected = selectEvenly(runs, maxKeyframes);
    let keyframesTruncated = runs.length > selected.length;
    let framesTruncated = false;
    let keyframeBytes = 0;
    const keyframes: EyeKeyframe[] = selected.map((frame) => {
      const keyframe: EyeKeyframe = {
        seq: frame.seq,
        timestamp: frame.timestamp,
        receivedAt: frame.receivedAt,
        width: frame.width,
        height: frame.height,
        bytes: frame.bytes,
        hash: frame.hash,
        ocrText: frame.ocrRegions.map((region) => region.text),
      };
      if (includeFrames) {
        if (keyframeBytes + frame.bytes <= EYE_CLIP_MAX_KEYFRAME_BYTES) {
          keyframe.dataBase64 = frame.data.toString("base64");
          keyframeBytes += frame.bytes;
        } else {
          framesTruncated = true;
        }
      }
      return keyframe;
    });
    if (keyframesTruncated) framesTruncated = true;

    const ocr: EyeOcrRegion[] = [];
    const seenOcr = new Set<string>();
    let ocrTruncated = false;
    for (const frame of frames) {
      for (const region of frame.ocrRegions) {
        const key = `${region.frameSeq ?? ""}|${region.regionHash}|${region.bounds.join(",")}|${region.text}`;
        if (seenOcr.has(key)) continue;
        seenOcr.add(key);
        if (ocr.length >= 100) {
          ocrTruncated = true;
          continue;
        }
        ocr.push({ ...region, bounds: [...region.bounds] as EyeBounds });
      }
    }
    if (ocr.length === 0 && state.ocrRegions.length > 0) {
      for (const region of state.ocrRegions.slice(0, 100)) {
        ocr.push({ ...region, bounds: [...region.bounds] as EyeBounds });
      }
    }
    const ocrText: string[] = [];
    const seenOcrText = new Set<string>();
    for (const region of ocr) {
      const value = region.text.trim();
      if (value.length === 0 || seenOcrText.has(value)) continue;
      seenOcrText.add(value);
      ocrText.push(value);
    }
    if (ocrText.length === 0 && state.ocrText.length > 0) {
      for (const value of state.ocrText) {
        if (!seenOcrText.has(value)) {
          seenOcrText.add(value);
          ocrText.push(value);
        }
      }
    }

    const logSlice = this.eventLog.between(from, now, now);
    const frameEntries: EyeTimelineEntry[] = keyframes.map((keyframe) => ({
      at: keyframe.receivedAt,
      revision: null,
      seq: keyframe.seq,
      kind: "frame",
      summary: capSummary(
        `keyframe seq ${keyframe.seq} ${keyframe.width}x${keyframe.height} ${keyframe.bytes} bytes${keyframe.ocrText.length > 0 ? ` OCR "${clipText(keyframe.ocrText.join(" | "), 120)}"` : ""}`,
      ),
    }));
    const timelineAll = [...logSlice.entries, ...frameEntries].sort((a, b) => a.at - b.at);
    let timelineTruncated = logSlice.truncated;
    let timeline = timelineAll;
    if (timeline.length > EYE_TIMELINE_MAX_ENTRIES) {
      timeline = timelineAll.slice(timelineAll.length - EYE_TIMELINE_MAX_ENTRIES);
      timelineTruncated = true;
    }
    const transcript = timeline.map((entry) => {
      const offset = Math.max(0, (entry.at - from) / 1000);
      return `[+${offset.toFixed(1)}s] ${entry.kind}: ${entry.summary}`;
    });
    const availableFrames = this.frameRing.all(now).length;
    return {
      window: { seconds, from, to: now },
      keyframes,
      framesInWindow: frames.length,
      totalFramesInRing: availableFrames,
      ocr,
      ocrText,
      transcript,
      timeline,
      state,
      truncated: keyframesTruncated || framesTruncated || ocrTruncated || timelineTruncated,
    };
  }

  async exportVideo(options: EyeVideoOptions = {}): Promise<EyeVideoResult> {
    this.ensureOpen();
    this.getState();
    const seconds = validateInteger(
      "seconds",
      options.seconds ?? EYE_CLIP_DEFAULT_SECONDS,
      EYE_CLIP_MIN_SECONDS,
      EYE_VIDEO_MAX_SECONDS,
    );
    const fps = validateInteger(
      "fps",
      options.fps ?? EYE_VIDEO_DEFAULT_FPS,
      EYE_VIDEO_MIN_FPS,
      EYE_VIDEO_MAX_FPS,
    );
    if (seconds * fps > EYE_VIDEO_MAX_FRAMES) {
      throw new BridgeError(
        "invalid_argument",
        `seconds * fps must be <= ${EYE_VIDEO_MAX_FRAMES} (got ${seconds * fps})`,
        { hint: `Use fewer seconds or a lower fps (1-${EYE_VIDEO_MAX_FPS}).` },
      );
    }
    if (options.includeData !== undefined && typeof options.includeData !== "boolean") {
      throw new BridgeError("invalid_argument", "includeData must be a boolean");
    }
    const includeData = options.includeData ?? true;
    const now = this.now();
    this.frameRing.prune(now);
    const frames = this.frameRing.framesInWindow(now, seconds);
    if (frames.length === 0) {
      throw new BridgeError("no_frames", `no encoded frames are available in the last ${seconds} second(s)`, {
        reason: "no_frames",
        hint: "Call eye_start to stream screenshots with includeScreenshots, wait for frames, then retry eye_video or use eye_clip.",
        details: { seconds },
      });
    }
    return this.videoExporter.export({
      frames,
      seconds,
      fps,
      windowEnd: now,
      deviceId: this.deviceId,
      framesInWindow: frames.length,
      truncated: false,
      includeData,
    });
  }

  async ask(question: string, options: EyeAskOptions = {}): Promise<EyeAskResult> {
    this.ensureOpen();
    if (typeof question !== "string" || question.trim().length === 0) {
      throw new BridgeError("invalid_argument", "question must be a non-empty string");
    }
    const trimmed = question.trim();
    if (trimmed.length > EYE_ASK_MAX_QUESTION_CHARS) {
      throw new BridgeError(
        "invalid_argument",
        `question must be at most ${EYE_ASK_MAX_QUESTION_CHARS} characters`,
      );
    }
    const timeoutMs = validateInteger(
      "timeoutMs",
      options.timeoutMs ?? EYE_ASK_DEFAULT_TIMEOUT_MS,
      EYE_ASK_MIN_TIMEOUT_MS,
      EYE_ASK_MAX_TIMEOUT_MS,
    );
    const state = this.getState();
    const startedAt = this.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, rejectPromise) => {
      timer = setTimeout(() => {
        controller.abort();
        rejectPromise(
          new BridgeError("timeout", `local model did not answer within ${timeoutMs} ms`, {
            reason: "ask_timeout",
            hint: "Use a faster local model, a simpler question, or increase timeoutMs.",
          }),
        );
      }, timeoutMs);
    });
    try {
      const rawAnswer = await Promise.race([
        Promise.resolve().then(() =>
          this.askProvider.ask({ question: trimmed, state, timeoutMs, signal: controller.signal }),
        ),
        timeoutPromise,
      ]);
      const answer = typeof rawAnswer === "string" ? rawAnswer.trim() : "";
      if (answer.length === 0) {
        throw new BridgeError("model_unavailable", "local ask provider returned an empty answer", {
          reason: "empty_answer",
          hint: "Try a more specific question or check the local ask provider.",
        });
      }
      const finishedAt = this.now();
      return {
        question: trimmed,
        answer: answer.length > EYE_ASK_MAX_ANSWER_CHARS ? answer.slice(0, EYE_ASK_MAX_ANSWER_CHARS) : answer,
        provider: this.askProvider.name,
        model: this.askProvider.model ?? this.askProvider.name,
        elapsedMs: Math.max(0, finishedAt - startedAt),
        seq: state.seq,
        revision: state.revision,
      };
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (controller.signal.aborted) {
        throw new BridgeError("timeout", `local model did not answer within ${timeoutMs} ms`, {
          reason: "ask_timeout",
          hint: "Use a faster local model, a simpler question, or increase timeoutMs.",
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new BridgeError("model_unavailable", `local ask provider failed: ${message.slice(0, 300)}`, {
        reason: "provider_error",
        hint: "Check the configured local ask provider and retry eye_ask.",
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  status(): EyeDaemonStatus {
    const now = this.now();
    const eventStats = this.eventLog.stats(now);
    const ringStats = this.frameRing.stats(now);
    return {
      running: !this.closed,
      deviceId: this.deviceId,
      startedAt: this.startedAt,
      uptimeMs: Math.max(0, now - this.startedAt),
      hasState: this.currentState !== null,
      seq: this.currentState?.seq ?? 0,
      revision: this.revision,
      timestamp: this.currentState?.timestamp ?? null,
      settledAt: this.currentState?.materializedAt ?? null,
      eventLog: {
        entries: eventStats.entries,
        windowMs: eventStats.windowMs,
        maxEntries: eventStats.maxEntries,
        evicted: eventStats.evicted,
        oldestAt: eventStats.oldestAt,
        newestAt: eventStats.newestAt,
      },
      frameRing: {
        frames: ringStats.frames,
        bytes: ringStats.bytes,
        windowMs: ringStats.windowMs,
        maxFrames: ringStats.maxFrames,
        maxBytes: ringStats.maxBytes,
        evicted: ringStats.evicted,
        oldestAt: ringStats.oldestAt,
        newestAt: ringStats.newestAt,
      },
      ocr: {
        provider: this.ocrProvider.name,
        configured: this.ocrProvider.name !== "none",
        pending: this.ocrRunning || this.ocrPendingFrame !== null,
        completed: this.ocrCompleted,
        failed: this.ocrFailed,
        droppedFrames: this.ocrDroppedFrames,
        lastError: this.lastOcrError,
        cache: this.ocrCache.stats(),
      },

      stableRefs: this.materializer.stableRefCounts,
      ask: {
        provider: this.askProvider.name,
        model: this.askProvider.model ?? this.askProvider.name,
      },
      video: {
        encoder: this.videoExporter.encoder.name,
        outputDir: this.videoExporter.directory,
      },
    };
  }

  close(error?: BridgeError): void {
    if (this.closed) return;
    this.closed = true;
    this.closedError =
      error ??
      new BridgeError("eye_not_started", "Eye daemon was stopped", {
        hint: "Call eye_start to start the Eye daemon again.",
      });
    this.rejectWaiters(this.closedError);
    this.ocrPendingFrame = null;
    this.pendingOcrRegions = [];
    this.resolveOcrIdle();
    this.recentEvents.length = 0;
    this.eventLog.clear();
    this.frameRing.clear();
    this.ocrCache.clear();
    this.currentState = null;
    this.lastDiff = null;
  }
}

function cloneEyeStateDiff(diff: EyeStateDiff): EyeStateDiff {
  const copy: EyeStateDiff = {
    baseSeq: diff.baseSeq,
    seq: diff.seq,
    baseRevision: diff.baseRevision,
    revision: diff.revision,
    timestamp: diff.timestamp,
    changed: diff.changed,
    appChanged: diff.appChanged,
    app: { package: diff.app.package, title: diff.app.title },
    screenChanged: diff.screenChanged,
    screen: { width: diff.screen.width, height: diff.screen.height },
    focus: diff.focus !== null ? { from: diff.focus.from, to: diff.focus.to } : null,
    added: diff.added.map((node) => ({
      ...node,
      bounds: [...node.bounds] as EyeBounds,
      flags: [...node.flags],
      ...(node.parentRef !== undefined ? { parentRef: node.parentRef } : {}),
    })),
    removed: diff.removed.map((node) => ({
      ...node,
      bounds: [...node.bounds] as EyeBounds,
      flags: [...node.flags],
      ...(node.parentRef !== undefined ? { parentRef: node.parentRef } : {}),
    })),
    updated: diff.updated.map((item) => ({
      ref: item.ref,
      phoneRef: item.phoneRef,
      changes: [...item.changes],
      node: {
        ...item.node,
        bounds: [...item.node.bounds] as EyeBounds,
        flags: [...item.node.flags],
        ...(item.node.parentRef !== undefined ? { parentRef: item.node.parentRef } : {}),
      },
    })),
    visibleText: { added: [...diff.visibleText.added], removed: [...diff.visibleText.removed] },
    ocrText: { added: [...diff.ocrText.added], removed: [...diff.ocrText.removed] },
    events: diff.events.map((event) => ({ ...event })),
  };
  return copy;
}
