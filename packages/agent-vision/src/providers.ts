import { VisionError } from "./errors.js";
import { audioChunkEndMs } from "./types.js";
import type { AudioChunk, TranscriptSegment, TranscriptWord, VisualFrame } from "./types.js";
import { collapseWhitespace, formatClock, isPlainObject, truncateText } from "./text.js";
import { MAX_CAPTION_CHARS } from "./limits.js";

export type MaybePromise<T> = T | Promise<T>;

export interface OcrBlock {
  text: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  confidence?: number;
}

export interface OcrResult {
  text: string;
  blocks?: OcrBlock[];
  confidence?: number;
  engine: string;
}

export interface OcrProvider {
  readonly name: string;
  recognize(frame: VisualFrame): MaybePromise<OcrResult>;
}

export function normalizeOcrResult(result: OcrResult | string, fallbackEngine: string): OcrResult {
  const raw = typeof result === "string" ? { text: result, engine: fallbackEngine } : result;
  if (!isPlainObject(raw)) throw new VisionError("provider_error", "OCR provider returned an invalid result");
  if (typeof raw.text !== "string") throw new VisionError("provider_error", "OCR result text must be a string");
  const normalized: OcrResult = {
    text: collapseWhitespace(raw.text).slice(0, 4_000),
    engine: typeof raw.engine === "string" && raw.engine.length > 0 ? raw.engine.slice(0, 64) : fallbackEngine,
  };
  if (Array.isArray(raw.blocks)) {
    const blocks: OcrBlock[] = [];
    for (const block of raw.blocks.slice(0, 200)) {
      if (!isPlainObject(block) || typeof block.text !== "string") continue;
      const parsed: OcrBlock = { text: collapseWhitespace(block.text).slice(0, 500) };
      if (typeof block.x === "number" && Number.isFinite(block.x)) parsed.x = block.x;
      if (typeof block.y === "number" && Number.isFinite(block.y)) parsed.y = block.y;
      if (typeof block.width === "number" && Number.isFinite(block.width)) parsed.width = block.width;
      if (typeof block.height === "number" && Number.isFinite(block.height)) parsed.height = block.height;
      if (typeof block.confidence === "number" && Number.isFinite(block.confidence)) {
        parsed.confidence = block.confidence;
      }
      blocks.push(parsed);
    }
    if (blocks.length > 0) normalized.blocks = blocks;
  }
  if (typeof raw.confidence === "number" && Number.isFinite(raw.confidence)) {
    normalized.confidence = Math.max(0, Math.min(1, raw.confidence));
  }
  return normalized;
}

export class NoopOcrProvider implements OcrProvider {
  readonly name = "local:none";

  recognize(): OcrResult {
    return { text: "", blocks: [], engine: "local:none" };
  }
}

export type LocalOcrRecognizer = (frame: VisualFrame) => MaybePromise<string | OcrResult>;

/** Local OCR wrapper. Without an injected recognizer it is the honest no-engine default. */
export class LocalOcrProvider implements OcrProvider {
  readonly name: string;
  private readonly recognizeFn?: LocalOcrRecognizer;

  constructor(recognizeFn?: LocalOcrRecognizer, name = "local:ocr") {
    this.recognizeFn = recognizeFn;
    this.name = recognizeFn === undefined ? "local:none" : name;
  }

  async recognize(frame: VisualFrame): Promise<OcrResult> {
    if (this.recognizeFn === undefined) return { text: "", blocks: [], engine: "local:none" };
    let result: string | OcrResult;
    try {
      result = await this.recognizeFn(frame);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new VisionError("provider_error", `Local OCR failed: ${message}`);
    }
    return normalizeOcrResult(result, this.name);
  }
}

export class FakeOcrProvider implements OcrProvider {
  readonly name: string;
  readonly calls: string[] = [];
  private readonly script: Record<string, string> | ((frame: VisualFrame) => MaybePromise<string | OcrResult>);

  constructor(
    script: Record<string, string> | ((frame: VisualFrame) => MaybePromise<string | OcrResult>),
    name = "fake:ocr",
  ) {
    this.script = script;
    this.name = name;
  }

  async recognize(frame: VisualFrame): Promise<OcrResult> {
    this.calls.push(frame.id);
    let result: string | OcrResult;
    if (typeof this.script === "function") {
      result = await this.script(frame);
    } else {
      result = this.script[frame.id] ?? this.script["*"] ?? "";
    }
    return normalizeOcrResult(result, this.name);
  }
}

export interface CaptionInput {
  keyframeId: string;
  frameId: string;
  tMs: number;
  ocrText: string;
  a11yText?: string;
  packageName?: string;
  appLabel?: string;
  momentCaption?: string;
  momentSource?: string;
  previousCaption?: string;
}

export interface CaptionProvider {
  readonly name: string;
  caption(input: CaptionInput): MaybePromise<string>;
}

export interface LocalCaptionOptions {
  maxChars?: number;
  name?: string;
}

/**
 * Deterministic local captioner. Prefers visible OCR text, then nearby
 * accessibility text, then AREC moment captions, then the app or timestamp.
 */
export class LocalCaptionProvider implements CaptionProvider {
  readonly name: string;
  private readonly maxChars: number;

  constructor(options: LocalCaptionOptions = {}) {
    this.name = options.name ?? "local:caption";
    const maxChars = options.maxChars ?? MAX_CAPTION_CHARS;
    if (!Number.isInteger(maxChars) || maxChars < 8 || maxChars > 1_000) {
      throw new VisionError("invalid_argument", "caption maxChars must be an integer between 8 and 1000");
    }
    this.maxChars = maxChars;
  }

  caption(input: CaptionInput): string {
    const candidates = [
      input.ocrText,
      input.a11yText ?? "",
      input.momentCaption ?? "",
      input.appLabel ?? "",
      input.packageName === undefined || input.packageName.length === 0 ? "" : `Screen of ${input.packageName}`,
    ];
    for (const candidate of candidates) {
      const cleaned = collapseWhitespace(candidate);
      if (cleaned.length > 0) return truncateText(cleaned, this.maxChars);
    }
    return truncateText(`Screen update at ${formatClock(input.tMs)}`, this.maxChars);
  }
}

export class FakeCaptionProvider implements CaptionProvider {
  readonly name: string;
  readonly calls: string[] = [];
  private readonly script: Record<string, string> | ((input: CaptionInput) => MaybePromise<string>);

  constructor(
    script: Record<string, string> | ((input: CaptionInput) => MaybePromise<string>),
    name = "fake:caption",
  ) {
    this.script = script;
    this.name = name;
  }

  async caption(input: CaptionInput): Promise<string> {
    this.calls.push(input.keyframeId);
    let value: string;
    if (typeof this.script === "function") {
      value = await this.script(input);
    } else {
      value = this.script[input.keyframeId] ?? this.script[input.frameId] ?? this.script["*"] ?? "";
    }
    return truncateText(value, MAX_CAPTION_CHARS);
  }
}

export interface AsrPartial {
  tMs: number;
  text: string;
  startMs?: number;
  endMs?: number;
  final?: boolean;
}

export interface AsrStream {
  push(chunk: AudioChunk): MaybePromise<AsrPartial[] | void>;
  finish(): MaybePromise<TranscriptSegment[]>;
}

export interface AsrProvider {
  readonly name: string;
  createStream(options?: { language?: string }): AsrStream;
}

export class NoopAsrProvider implements AsrProvider {
  readonly name = "local:none";

  createStream(): AsrStream {
    return {
      push: () => undefined,
      finish: () => [],
    };
  }
}

export interface FakeAsrOptions {
  segments: Array<Omit<TranscriptSegment, "source"> & { source?: "asr" | "transcript" }>;
  name?: string;
  emitPartials?: boolean;
}

/** Deterministic streaming ASR fake: consumes 16 kHz chunks and returns timestamped segments. */
export class FakeAsrProvider implements AsrProvider {
  readonly name: string;
  readonly pushedChunks: AudioChunk[] = [];
  readonly finishedCalls: number[] = [];
  private readonly segments: TranscriptSegment[];
  private readonly emitPartials: boolean;

  constructor(options: FakeAsrOptions) {
    this.name = options.name ?? "fake:asr";
    this.emitPartials = options.emitPartials ?? false;
    this.segments = options.segments
      .map((segment) => ({
        startMs: segment.startMs,
        endMs: segment.endMs,
        text: collapseWhitespace(segment.text),
        ...(segment.confidence === undefined ? {} : { confidence: segment.confidence }),
        ...(segment.words === undefined ? {} : { words: segment.words.map((word) => ({ ...word })) }),
        source: "asr" as const,
      }))
      .filter((segment) => segment.text.length > 0)
      .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  }

  createStream(): AsrStream {
    const emitted = new Set<number>();
    const pushed = this.pushedChunks;
    return {
      push: (chunk) => {
        pushed.push(chunk);
        if (!this.emitPartials) return undefined;
        const elapsed = audioChunkEndMs(chunk);
        const partials: AsrPartial[] = [];
        for (let i = 0; i < this.segments.length; i += 1) {
          const segment = this.segments[i];
          if (emitted.has(i) || elapsed < segment.startMs) continue;
          emitted.add(i);
          partials.push({
            tMs: elapsed,
            text: segment.text,
            startMs: segment.startMs,
            endMs: segment.endMs,
            final: elapsed >= segment.endMs,
          });
        }
        return partials;
      },
      finish: () => {
        this.finishedCalls.push(pushed.length);
        return this.segments.map((segment) => ({
          ...segment,
          ...(segment.words === undefined ? {} : { words: segment.words.map((word) => ({ ...word })) }),
        }));
      },
    };
  }
}

export function normalizeSpeechSegment(
  raw: unknown,
  options: { source: "asr" | "transcript"; maxChars: number },
): TranscriptSegment {
  if (!isPlainObject(raw)) throw new VisionError("provider_error", "ASR segment must be an object");
  if (typeof raw.text !== "string" || raw.text.trim().length === 0) {
    throw new VisionError("provider_error", "ASR segment text must be a non-empty string");
  }
  const start = raw.startMs ?? raw.start_ms;
  const end = raw.endMs ?? raw.end_ms;
  if (
    typeof start !== "number" ||
    !Number.isFinite(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isFinite(end) ||
    end < start
  ) {
    throw new VisionError("provider_error", "ASR segment has invalid timestamps");
  }
  const segment: TranscriptSegment = {
    startMs: Math.round(start),
    endMs: Math.round(end),
    text: truncateText(raw.text, options.maxChars),
    source: options.source,
  };
  if (typeof raw.confidence === "number" && Number.isFinite(raw.confidence)) {
    segment.confidence = Math.max(0, Math.min(1, raw.confidence));
  }
  if (Array.isArray(raw.words)) {
    const words: TranscriptWord[] = [];
    for (const rawWord of raw.words.slice(0, 5_000)) {
      if (!isPlainObject(rawWord) || typeof rawWord.text !== "string") continue;
      const wStart = rawWord.startMs ?? rawWord.start_ms;
      const wEnd = rawWord.endMs ?? rawWord.end_ms;
      if (
        typeof wStart !== "number" ||
        !Number.isFinite(wStart) ||
        wStart < 0 ||
        typeof wEnd !== "number" ||
        !Number.isFinite(wEnd) ||
        wEnd < wStart
      ) {
        continue;
      }
      const word: TranscriptWord = {
        text: rawWord.text.slice(0, 200),
        startMs: Math.round(wStart),
        endMs: Math.round(wEnd),
      };
      if (typeof rawWord.confidence === "number" && Number.isFinite(rawWord.confidence)) {
        word.confidence = Math.max(0, Math.min(1, rawWord.confidence));
      }
      words.push(word);
    }
    if (words.length > 0) segment.words = words;
  }
  return segment;
}
