import {
  pcm16FromBytesLE,
  makeAudioChunk,
} from "./audio.js";
import { VisionError } from "./errors.js";
import { decodeJpeg } from "./image.js";
import {
  DEFAULT_RETAINED_BYTES,
  MAX_A11Y_EVENTS,
  MAX_AUDIO_CHUNK_BYTES,
  MAX_AUDIO_TOTAL_MS,
  MAX_FRAME_BYTES,
  MAX_FRAME_DIMENSION,
  MAX_FRAME_PIXELS,
  MAX_FRAMES,
  MAX_RETAINED_BYTES,
  MAX_TEXT_CHARS,
  MAX_TRANSCRIPT_SEGMENTS,
  PCM_SAMPLE_RATE,
} from "./limits.js";
import { collapseWhitespace, isPlainObject } from "./text.js";
import {
  audioChunkEndMs,
  cloneFrame,
  type A11yEvent,
  type AudioChunk,
  type IngestData,
  type TranscriptSegment,
  type TranscriptWord,
  type VisualFrame,
} from "./types.js";

export type LiveSource = "live" | "bridge";

/**
 * Frame buffer policy when `maxFrames` is reached:
 * - `rolling` (default): evict the oldest frame and keep ingesting.
 * - `strict`: throw `too_many_items`, for deterministic replay.
 */
export type FrameRetentionMode = "rolling" | "strict";

export interface LiveIngestOptions {
  source?: LiveSource;
  originTimestampMs?: number;
  maxScreenshotBytes?: number;
  maxSnapshotNodes?: number;
  maxAudioChunkBytes?: number;
  maxTotalAudioMs?: number;
  maxFrames?: number;
  /** Frame buffer policy at `maxFrames`. Default `rolling`. */
  frameRetention?: FrameRetentionMode;
  /**
   * Byte budget for retained frames (decoded RGBA plus retained encoded bytes).
   * Rolling mode evicts the oldest frames until the incoming frame fits; strict
   * mode throws instead of evicting. Must be an integer in [1, 8 GiB].
   * Default `DEFAULT_RETAINED_BYTES` (512 MiB).
   */
  maxRetainedBytes?: number;
  maxA11yEvents?: number;
  maxTranscriptSegments?: number;
}

export interface BridgePushResult {
  kind: "snapshot" | "event" | "screenshot" | "ignored";
  tMs?: number;
  seq?: number;
  frameId?: string;
  textChanged?: boolean;
}

interface SnapshotNode {
  ref: string;
  role: string;
  label?: string;
  text?: string;
  bounds: [number, number, number, number];
}

const REF_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const IGNORED_TYPES = new Set([
  "hello",
  "subscribe",
  "capture",
  "action",
  "action.result",
  "ping",
  "pong",
  "error",
]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function invalid(message: string): VisionError {
  return new VisionError("invalid_argument", message);
}

/**
 * Bytes a retained frame contributes to the budget: decoded RGBA plus the
 * encoded JPEG kept alongside it (bridge screenshots only). Both buffers are
 * distinct, so this never double-counts a pixel.
 */
function retainedFrameBytes(frame: VisualFrame): number {
  return frame.rgba.byteLength + (frame.encodedJpeg?.byteLength ?? 0);
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw invalid(`${name} must be an object`);
  return value;
}

function requireSeq(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalid("seq must be a non-negative integer");
  }
  return value;
}

function requireTimestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid("timestamp must be a non-negative finite number");
  }
  return value;
}

function requireBoundedString(value: unknown, name: string, maxChars: number, allowEmpty = true): string {
  if (typeof value !== "string") throw invalid(`${name} must be a string`);
  if (!allowEmpty && value.length === 0) throw invalid(`${name} must not be empty`);
  if (value.length > maxChars) throw new VisionError("too_many_items", `${name} exceeds ${maxChars} characters`);
  return value;
}

function parseNode(raw: unknown, index: number): SnapshotNode {
  const node = requireRecord(raw, `nodes[${index}]`);
  const ref = requireBoundedString(node.ref, `nodes[${index}].ref`, 64, false);
  if (!REF_PATTERN.test(ref)) throw invalid(`nodes[${index}].ref has invalid characters`);
  const role = requireBoundedString(node.role, `nodes[${index}].role`, 128);
  const boundsRaw = node.bounds;
  if (!Array.isArray(boundsRaw) || boundsRaw.length !== 4) {
    throw invalid(`nodes[${index}].bounds must be [left, top, right, bottom]`);
  }
  const boundsValues = boundsRaw.map((value) => {
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 10_000_000) {
      throw invalid(`nodes[${index}].bounds must contain finite numbers`);
    }
    return value;
  });
  if (boundsValues[2] < boundsValues[0] || boundsValues[3] < boundsValues[1]) {
    throw invalid(`nodes[${index}].bounds has right < left or bottom < top`);
  }
  if (node.flags !== undefined) {
    if (!Array.isArray(node.flags) || node.flags.length > 32) {
      throw invalid(`nodes[${index}].flags must be an array of at most 32 strings`);
    }
    for (const flag of node.flags) {
      if (typeof flag !== "string" || flag.length > 64) {
        throw invalid(`nodes[${index}].flags contains an invalid flag`);
      }
    }
  }
  const parsed: SnapshotNode = {
    ref,
    role,
    bounds: [boundsValues[0], boundsValues[1], boundsValues[2], boundsValues[3]],
  };
  if (node.label !== undefined) parsed.label = requireBoundedString(node.label, `nodes[${index}].label`, 4_096);
  if (node.text !== undefined) parsed.text = requireBoundedString(node.text, `nodes[${index}].text`, 16_384);
  if (node.parent !== undefined && node.parent !== null) {
    const parent = requireBoundedString(node.parent, `nodes[${index}].parent`, 64);
    if (!REF_PATTERN.test(parent)) throw invalid(`nodes[${index}].parent has invalid characters`);
  }
  return parsed;
}

function extractDetailText(detail: unknown): string | undefined {
  if (typeof detail === "string") return collapseWhitespace(detail).slice(0, MAX_TEXT_CHARS);
  if (!isPlainObject(detail)) return undefined;
  for (const key of ["text", "label", "contentDescription", "description", "value"]) {
    const value = detail[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return collapseWhitespace(value).slice(0, MAX_TEXT_CHARS);
    }
  }
  return undefined;
}

function cloneTranscriptSegment(raw: unknown): TranscriptSegment {
  const item = requireRecord(raw, "transcript segment");
  if (typeof item.text !== "string" || item.text.trim().length === 0) {
    throw invalid("transcript segment text must be a non-empty string");
  }
  const start = item.startMs ?? item.start_ms;
  const end = item.endMs ?? item.end_ms;
  if (
    typeof start !== "number" ||
    !Number.isFinite(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isFinite(end) ||
    end < start
  ) {
    throw invalid("transcript segment has invalid timestamps");
  }
  const text = collapseWhitespace(item.text);
  if (text.length > MAX_TEXT_CHARS) {
    throw new VisionError("too_many_items", `transcript segment text exceeds ${MAX_TEXT_CHARS} characters`);
  }
  const segment: TranscriptSegment = {
    startMs: Math.round(start),
    endMs: Math.round(end),
    text,
    source: item.source === "asr" ? "asr" : "transcript",
  };
  if (typeof item.confidence === "number" && Number.isFinite(item.confidence)) {
    segment.confidence = Math.max(0, Math.min(1, item.confidence));
  }
  if (Array.isArray(item.words)) {
    if (item.words.length > 5_000) {
      throw new VisionError("too_many_items", "transcript segment has too many words");
    }
    const words: TranscriptWord[] = [];
    for (const rawWord of item.words) {
      const word = requireRecord(rawWord, "transcript word");
      if (typeof word.text !== "string") throw invalid("transcript word text must be a string");
      const wStart = word.startMs ?? word.start_ms;
      const wEnd = word.endMs ?? word.end_ms;
      if (
        typeof wStart !== "number" ||
        !Number.isFinite(wStart) ||
        wStart < 0 ||
        typeof wEnd !== "number" ||
        !Number.isFinite(wEnd) ||
        wEnd < wStart
      ) {
        throw invalid("transcript word has invalid timestamps");
      }
      const parsed: TranscriptWord = {
        text: word.text.slice(0, 200),
        startMs: Math.round(wStart),
        endMs: Math.round(wEnd),
      };
      if (typeof word.confidence === "number" && Number.isFinite(word.confidence)) {
        parsed.confidence = Math.max(0, Math.min(1, word.confidence));
      }
      words.push(parsed);
    }
    if (words.length > 0) segment.words = words;
  }
  return segment;
}

/**
 * Accumulates live data from the Clopsie Agent Bridge (snapshot / event /
 * screenshot messages), decoded frames, audio chunks, and transcript segments.
 * Bridge timestamps are normalized to session-relative milliseconds.
 *
 * Frames use a rolling window by default: when `maxFrames` is reached the oldest
 * frame is evicted and counted (`counts().evictedFrames`) instead of throwing.
 * `frameRetention: "strict"` restores the hard cap for replay.
 *
 * Retained frames are also bounded by a byte budget (`maxRetainedBytes`,
 * default 512 MiB): each frame is accounted as decoded RGBA plus retained
 * encoded bytes, and rolling mode evicts the oldest frames until the incoming
 * frame fits. Byte-driven evictions are counted separately in
 * `counts().evictedFramesByBytes` so callers can tell a size-budget eviction
 * from a count-cap eviction. Strict mode enforces the byte budget by throwing
 * rather than evicting. The worst-case retained memory at the defaults is
 * documented in the package README.
 */
export class LiveIngest {
  private readonly source: LiveSource;
  private readonly options: Required<Omit<LiveIngestOptions, "originTimestampMs">>;
  private originTimestampMs: number | null;
  private readonly frames: VisualFrame[] = [];
  private readonly audio: AudioChunk[] = [];
  private readonly a11y: A11yEvent[] = [];
  private readonly transcript: TranscriptSegment[] = [];
  private snapshotNodes = new Map<string, SnapshotNode>();
  private snapshotSeq: number | null = null;
  private snapshotPackage: string | undefined;
  private snapshotWidth: number | undefined;
  private snapshotHeight: number | undefined;
  private lastSnapshotTextKey: string | undefined;
  private frameCounter = 0;
  private evictedFrames = 0;
  private evictedFramesByBytes = 0;
  private retainedBytes = 0;
  private audioClockMs = 0;
  private totalAudioMs = 0;

  constructor(options: LiveIngestOptions = {}) {
    this.source = options.source ?? "live";
    this.originTimestampMs = options.originTimestampMs ?? null;
    const frameRetention = options.frameRetention ?? "rolling";
    if (frameRetention !== "rolling" && frameRetention !== "strict") {
      throw invalid('frameRetention must be "rolling" or "strict"');
    }
    const maxRetainedBytes = options.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES;
    if (
      typeof maxRetainedBytes !== "number" ||
      !Number.isInteger(maxRetainedBytes) ||
      maxRetainedBytes < 1 ||
      maxRetainedBytes > MAX_RETAINED_BYTES
    ) {
      throw invalid(
        `maxRetainedBytes must be an integer between 1 and ${MAX_RETAINED_BYTES}`,
      );
    }
    this.options = {
      source: this.source,
      maxScreenshotBytes: options.maxScreenshotBytes ?? MAX_FRAME_BYTES,
      maxSnapshotNodes: options.maxSnapshotNodes ?? 10_000,
      maxAudioChunkBytes: options.maxAudioChunkBytes ?? MAX_AUDIO_CHUNK_BYTES,
      maxTotalAudioMs: options.maxTotalAudioMs ?? MAX_AUDIO_TOTAL_MS,
      maxFrames: options.maxFrames ?? MAX_FRAMES,
      frameRetention,
      maxRetainedBytes,
      maxA11yEvents: options.maxA11yEvents ?? MAX_A11Y_EVENTS,
      maxTranscriptSegments: options.maxTranscriptSegments ?? MAX_TRANSCRIPT_SEGMENTS,
    };
  }

  private normalizeTimestamp(timestamp: number): number {
    const value = requireTimestamp(timestamp);
    if (this.originTimestampMs === null) this.originTimestampMs = value;
    return Math.max(0, Math.round(value - this.originTimestampMs));
  }

  /**
   * Evict the oldest retained frame and free its accounting. `byBytes` marks
   * evictions driven by the byte budget rather than the frame-count cap, so
   * counters and the packer note can name the limit honestly.
   */
  private evictOldestFrame(byBytes: boolean): void {
    const frame = this.frames.shift();
    if (frame === undefined) return;
    this.retainedBytes -= retainedFrameBytes(frame);
    this.evictedFrames += 1;
    if (byBytes) this.evictedFramesByBytes += 1;
  }

  /**
   * Make room for one more frame worth `incomingBytes`. Two limits apply:
   *
   * - The frame-count cap `maxFrames`. Strict mode keeps the original hard
   *   throw; rolling mode (the default) evicts the oldest frame in arrival
   *   order and counts it as a count-driven eviction.
   * - The byte budget `maxRetainedBytes` over decoded RGBA plus retained
   *   encoded bytes. Rolling mode evicts oldest-first until the incoming frame
   *   fits and counts each as a byte-driven eviction; strict mode throws rather
   *   than evicting, preserving its no-eviction contract while still bounding
   *   memory. A single frame larger than the whole budget is retained anyway
   *   (rolling), since per-frame limits already bound it and dropping the only
   *   frame would lose data; the accounting stays exact.
   *
   * Frames are the only owner of frame ids in the ingest: keyframes, episodes
   * and graph nodes are derived at flush time from the frames still retained,
   * so eviction cannot leave a dangling reference behind.
   */
  private reserveFrameSlot(incomingBytes: number): void {
    const maxFrames = this.options.maxFrames;
    if (maxFrames < 1) {
      throw new VisionError("too_many_items", `session exceeds ${maxFrames} frames`);
    }
    const strict = this.options.frameRetention === "strict";
    if (this.frames.length >= maxFrames) {
      if (strict) {
        throw new VisionError("too_many_items", `session exceeds ${maxFrames} frames`);
      }
      this.evictOldestFrame(false);
    }
    const maxRetainedBytes = this.options.maxRetainedBytes;
    if (this.retainedBytes + incomingBytes > maxRetainedBytes) {
      if (strict) {
        throw new VisionError(
          "too_many_items",
          `session exceeds the retained-bytes budget of ${maxRetainedBytes}`,
        );
      }
      while (
        this.frames.length > 0 &&
        this.retainedBytes + incomingBytes > maxRetainedBytes
      ) {
        this.evictOldestFrame(true);
      }
    }
  }

  private currentSnapshotText(): string {
    const parts: string[] = [];
    let previous = "";
    for (const node of this.snapshotNodes.values()) {
      const raw = (node.text ?? node.label ?? "").trim();
      if (raw.length === 0) continue;
      const text = collapseWhitespace(raw);
      if (text.length === 0 || text === previous) continue;
      parts.push(text);
      previous = text;
      if (parts.join(" | ").length > 4_000) break;
    }
    return parts.join(" | ").slice(0, 4_000);
  }

  pushBridgeMessage(raw: unknown): BridgePushResult {
    const message = requireRecord(raw, "bridge message");
    if (typeof message.type !== "string") throw invalid("bridge message type must be a string");
    switch (message.type) {
      case "snapshot":
        return this.pushSnapshot(message);
      case "event":
        return this.pushEvent(message);
      case "screenshot":
        return this.pushScreenshot(message);
      default:
        if (IGNORED_TYPES.has(message.type)) return { kind: "ignored" };
        throw invalid(`Unsupported bridge message type "${message.type}"`);
    }
  }

  private pushSnapshot(message: Record<string, unknown>): BridgePushResult {
    const seq = requireSeq(message.seq);
    const timestamp = requireTimestamp(message.timestamp);
    const packageName = requireBoundedString(message.package, "package", 256);
    const screen = requireRecord(message.screen, "screen");
    const width = screen.width;
    const height = screen.height;
    if (
      typeof width !== "number" ||
      !Number.isInteger(width) ||
      width <= 0 ||
      width > 32_768 ||
      typeof height !== "number" ||
      !Number.isInteger(height) ||
      height <= 0 ||
      height > 32_768
    ) {
      throw invalid("screen width and height must be integers between 1 and 32768");
    }
    const rawNodes = message.nodes;
    if (!Array.isArray(rawNodes)) throw invalid("snapshot nodes must be an array");
    if (rawNodes.length > this.options.maxSnapshotNodes) {
      throw new VisionError(
        "too_many_items",
        `snapshot has ${rawNodes.length} nodes; limit is ${this.options.maxSnapshotNodes}`,
      );
    }
    let diffBase: number | undefined;
    let removed: string[] = [];
    if (message.diff !== undefined) {
      const diff = requireRecord(message.diff, "diff");
      if (typeof diff.baseSeq !== "number" || !Number.isSafeInteger(diff.baseSeq) || diff.baseSeq < 0) {
        throw invalid("diff.baseSeq must be a non-negative integer");
      }
      diffBase = diff.baseSeq;
      if (diff.removed !== undefined) {
        if (!Array.isArray(diff.removed) || diff.removed.length > this.options.maxSnapshotNodes) {
          throw invalid("diff.removed must be an array of refs within the node limit");
        }
        removed = diff.removed.map((ref, index) => {
          const value = requireBoundedString(ref, `diff.removed[${index}]`, 64, false);
          if (!REF_PATTERN.test(value)) throw invalid(`diff.removed[${index}] has invalid characters`);
          return value;
        });
      }
    }
    if (diffBase !== undefined) {
      if (this.snapshotSeq === null) throw invalid("snapshot diff arrived without a base snapshot");
      if (diffBase !== this.snapshotSeq) throw invalid("snapshot diff baseSeq does not match the latest snapshot");
      for (const ref of removed) this.snapshotNodes.delete(ref);
    } else {
      this.snapshotNodes = new Map();
    }
    for (let index = 0; index < rawNodes.length; index += 1) {
      const node = parseNode(rawNodes[index], index);
      this.snapshotNodes.set(node.ref, node);
    }
    this.snapshotSeq = seq;
    this.snapshotPackage = packageName;
    this.snapshotWidth = width;
    this.snapshotHeight = height;
    const tMs = this.normalizeTimestamp(timestamp);
    const text = this.currentSnapshotText();
    const textKey = `${packageName}\n${text}`;
    const textChanged = textKey !== this.lastSnapshotTextKey;
    if (textChanged) {
      if (this.a11y.length >= this.options.maxA11yEvents) {
        throw new VisionError("too_many_items", `session exceeds ${this.options.maxA11yEvents} accessibility events`);
      }
      const event: A11yEvent = {
        tMs,
        seq,
        kind: diffBase === undefined ? "snapshot" : "snapshot.diff",
        packageName,
        detail: { nodeCount: this.snapshotNodes.size, screen: { width, height } },
      };
      if (text.length > 0) event.text = text;
      this.a11y.push(event);
      this.lastSnapshotTextKey = textKey;
    }
    return { kind: "snapshot", tMs, seq, textChanged };
  }

  private pushEvent(message: Record<string, unknown>): BridgePushResult {
    const seq = requireSeq(message.seq);
    const timestamp = requireTimestamp(message.timestamp);
    const eventName = requireBoundedString(message.event, "event", 128, false);
    const packageName = requireBoundedString(message.package, "package", 256);
    let detail: Record<string, unknown> | undefined;
    if (message.detail !== undefined) {
      let serialized: string;
      try {
        serialized = JSON.stringify(message.detail);
      } catch {
        throw invalid("event detail is not JSON serializable");
      }
      if (serialized.length > 8_192) throw invalid("event detail exceeds 8192 bytes");
      if (isPlainObject(message.detail)) {
        detail = JSON.parse(serialized) as Record<string, unknown>;
      }
    }
    if (this.a11y.length >= this.options.maxA11yEvents) {
      throw new VisionError("too_many_items", `session exceeds ${this.options.maxA11yEvents} accessibility events`);
    }
    const tMs = this.normalizeTimestamp(timestamp);
    const event: A11yEvent = { tMs, seq, kind: eventName, packageName };
    const text = extractDetailText(message.detail);
    if (text !== undefined) event.text = text;
    if (detail !== undefined) event.detail = detail;
    this.a11y.push(event);
    return { kind: "event", tMs, seq };
  }

  private pushScreenshot(message: Record<string, unknown>): BridgePushResult {
    const seq = requireSeq(message.seq);
    const timestamp = requireTimestamp(message.timestamp);
    if (message.format !== "jpeg") throw invalid('screenshot format must be "jpeg"');
    const width = message.width;
    const height = message.height;
    if (
      typeof width !== "number" ||
      !Number.isInteger(width) ||
      width <= 0 ||
      width > MAX_FRAME_DIMENSION ||
      typeof height !== "number" ||
      !Number.isInteger(height) ||
      height <= 0 ||
      height > MAX_FRAME_DIMENSION
    ) {
      throw invalid(`screenshot dimensions must be integers between 1 and ${MAX_FRAME_DIMENSION}`);
    }
    if (typeof message.data !== "string" || message.data.length === 0) {
      throw invalid("screenshot data must be a non-empty base64 string");
    }
    const maxBytes = this.options.maxScreenshotBytes;
    if (message.data.length > Math.ceil((maxBytes * 4) / 3) + 4) {
      throw new VisionError("file_too_large", `screenshot exceeds ${maxBytes} bytes`);
    }
    if (!BASE64_PATTERN.test(message.data) || message.data.length % 4 !== 0) {
      throw invalid("screenshot data is not valid base64");
    }
    const bytes = new Uint8Array(Buffer.from(message.data, "base64"));
    if (bytes.byteLength > maxBytes) {
      throw new VisionError("file_too_large", `screenshot exceeds ${maxBytes} bytes`);
    }
    const image = decodeJpeg(bytes, { maxBytes, maxDimension: MAX_FRAME_DIMENSION, maxPixels: MAX_FRAME_PIXELS });
    if (image.width !== width || image.height !== height) {
      throw invalid(
        `screenshot dimensions ${width}x${height} do not match JPEG ${image.width}x${image.height}`,
      );
    }
    const incomingBytes = image.data.byteLength + bytes.byteLength;
    this.reserveFrameSlot(incomingBytes);
    const tMs = this.normalizeTimestamp(timestamp);
    this.frameCounter += 1;
    const frame: VisualFrame = {
      id: `live_${String(this.frameCounter).padStart(4, "0")}`,
      tMs,
      width: image.width,
      height: image.height,
      rgba: image.data,
      source: "bridge",
      encodedJpeg: bytes,
    };
    if (this.snapshotPackage !== undefined) frame.packageName = this.snapshotPackage;
    this.frames.push(frame);
    this.retainedBytes += incomingBytes;
    return { kind: "screenshot", tMs, seq, frameId: frame.id };
  }

  /** Push an already-decoded RGBA frame (for live frame sources other than Agent Bridge screenshots). */
  pushDecodedFrame(input: {
    tMs: number;
    width: number;
    height: number;
    rgba: Uint8Array;
    packageName?: string;
    appLabel?: string;
  }): VisualFrame {
    if (!Number.isFinite(input.tMs) || input.tMs < 0) throw invalid("frame tMs must be a non-negative finite number");
    if (
      !Number.isInteger(input.width) ||
      !Number.isInteger(input.height) ||
      input.width <= 0 ||
      input.height <= 0 ||
      input.width > MAX_FRAME_DIMENSION ||
      input.height > MAX_FRAME_DIMENSION ||
      input.width * input.height > MAX_FRAME_PIXELS
    ) {
      throw invalid("frame dimensions are invalid or exceed limits");
    }
    if (input.rgba.byteLength !== input.width * input.height * 4) {
      throw invalid("frame RGBA buffer length does not match its dimensions");
    }
    const incomingBytes = input.rgba.byteLength;
    this.reserveFrameSlot(incomingBytes);
    this.frameCounter += 1;
    const frame: VisualFrame = {
      id: `live_${String(this.frameCounter).padStart(4, "0")}`,
      tMs: Math.round(input.tMs),
      width: input.width,
      height: input.height,
      rgba: new Uint8Array(input.rgba),
      source: this.source,
    };
    if (input.packageName !== undefined) frame.packageName = input.packageName.slice(0, 256);
    if (input.appLabel !== undefined) frame.appLabel = input.appLabel.slice(0, 256);
    this.frames.push(frame);
    this.retainedBytes += incomingBytes;
    return frame;
  }

  /** Push 16 kHz mono signed 16-bit PCM audio. Bytes must be little-endian PCM16. */
  pushAudio(
    input: Int16Array | Uint8Array,
    options: { sampleRate?: number; tMs?: number } = {},
  ): AudioChunk {
    const sampleRate = options.sampleRate ?? PCM_SAMPLE_RATE;
    if (sampleRate !== PCM_SAMPLE_RATE) {
      throw new VisionError("invalid_audio", "Live ingest accepts only 16 kHz PCM audio");
    }
    let pcm: Int16Array;
    if (input instanceof Uint8Array) {
      if (input.byteLength > this.options.maxAudioChunkBytes) {
        throw new VisionError(
          "file_too_large",
          `Audio chunk is ${input.byteLength} bytes; limit is ${this.options.maxAudioChunkBytes}`,
        );
      }
      pcm = pcm16FromBytesLE(input);
    } else {
      if (input.length * 2 > this.options.maxAudioChunkBytes) {
        throw new VisionError("file_too_large", `Audio chunk exceeds ${this.options.maxAudioChunkBytes} bytes`);
      }
      pcm = new Int16Array(input);
    }
    if (pcm.length === 0) throw new VisionError("invalid_audio", "Audio chunk is empty");
    const tMs = options.tMs ?? this.audioClockMs;
    if (!Number.isFinite(tMs) || tMs < 0) throw invalid("audio tMs must be a non-negative finite number");
    const durationMs = Math.ceil((pcm.length * 1000) / PCM_SAMPLE_RATE);
    if (this.totalAudioMs + durationMs > this.options.maxTotalAudioMs) {
      throw new VisionError("file_too_large", `session audio exceeds ${this.options.maxTotalAudioMs} ms`);
    }
    const chunk = makeAudioChunk(Math.round(tMs), pcm);
    this.audio.push(chunk);
    this.audioClockMs = Math.max(this.audioClockMs, chunk.tMs + durationMs);
    this.totalAudioMs += durationMs;
    return chunk;
  }

  pushTranscriptSegment(raw: unknown): TranscriptSegment {
    if (this.transcript.length >= this.options.maxTranscriptSegments) {
      throw new VisionError(
        "too_many_items",
        `session exceeds ${this.options.maxTranscriptSegments} transcript segments`,
      );
    }
    const segment = cloneTranscriptSegment(raw);
    this.transcript.push(segment);
    return segment;
  }

  counts(): {
    frames: number;
    evictedFrames: number;
    evictedFramesByBytes: number;
    retainedBytes: number;
    audioChunks: number;
    audioMs: number;
    a11y: number;
    transcript: number;
  } {
    return {
      frames: this.frames.length,
      evictedFrames: this.evictedFrames,
      evictedFramesByBytes: this.evictedFramesByBytes,
      retainedBytes: this.retainedBytes,
      audioChunks: this.audio.length,
      audioMs: this.totalAudioMs,
      a11y: this.a11y.length,
      transcript: this.transcript.length,
    };
  }

  toIngestData(): IngestData {
    const frames = [...this.frames].sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id)).map(cloneFrame);
    const audio = [...this.audio].sort((a, b) => a.tMs - b.tMs);
    const a11y = [...this.a11y].sort((a, b) => a.tMs - b.tMs || (a.seq ?? 0) - (b.seq ?? 0));
    const transcript = [...this.transcript].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const durationMs = Math.max(
      0,
      ...frames.map((frame) => frame.tMs),
      ...audio.map((chunk) => audioChunkEndMs(chunk)),
      ...a11y.map((event) => event.tMs),
      ...transcript.map((segment) => segment.endMs),
    );
    const metadata: IngestData["metadata"] = {
      source: this.source,
      captureGaps: [],
      audioAvailable: audio.length > 0,
      durationMs,
      evictedFrames: this.evictedFrames,
      evictedFramesByBytes: this.evictedFramesByBytes,
    };
    if (this.snapshotWidth !== undefined && this.snapshotHeight !== undefined) {
      metadata.captureWidth = this.snapshotWidth;
      metadata.captureHeight = this.snapshotHeight;
    }
    return {
      metadata,
      frames,
      audio,
      a11y,
      transcript,
      transcriptGaps: [],
    };
  }

  reset(): void {
    this.frames.length = 0;
    this.audio.length = 0;
    this.a11y.length = 0;
    this.transcript.length = 0;
    this.snapshotNodes = new Map();
    this.snapshotSeq = null;
    this.snapshotPackage = undefined;
    this.snapshotWidth = undefined;
    this.snapshotHeight = undefined;
    this.lastSnapshotTextKey = undefined;
    this.frameCounter = 0;
    this.evictedFrames = 0;
    this.evictedFramesByBytes = 0;
    this.retainedBytes = 0;
    this.audioClockMs = 0;
    this.totalAudioMs = 0;
  }
}
