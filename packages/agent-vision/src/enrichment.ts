import {
  EnergyVadProvider,
  type SpeechSegment,
  type VadProvider,
} from "./audio.js";
import { VisionError } from "./errors.js";
import type { FrameFingerprint } from "./image.js";
import { MAX_CAPTION_CHARS, MAX_TEXT_CHARS, MAX_TRANSCRIPT_SEGMENTS, PCM_SAMPLE_RATE } from "./limits.js";
import {
  LocalCaptionProvider,
  LocalOcrProvider,
  NoopAsrProvider,
  normalizeOcrResult,
  type AsrPartial,
  type AsrProvider,
  type CaptionInput,
  type CaptionProvider,
  type OcrProvider,
  type OcrResult,
} from "./providers.js";
import { collapseWhitespace, isPlainObject, truncateText } from "./text.js";
import type { Keyframe, KeyframeReason } from "./gate.js";
import type { A11yEvent, AudioChunk, TranscriptSegment, VisualFrame } from "./types.js";

export interface EnrichedKeyframe {
  id: string;
  frameId: string;
  tMs: number;
  width: number;
  height: number;
  reasons: KeyframeReason[];
  fingerprint: FrameFingerprint;
  ocr: OcrResult;
  ocrText: string;
  caption: string;
  captionEngine: string;
  a11yText?: string;
  packageName?: string;
  appLabel?: string;
  momentCaption?: string;
  momentSource?: string;
}

export interface EnrichKeyframesOptions {
  ocrProvider?: OcrProvider;
  captionProvider?: CaptionProvider;
  ocrCache?: Map<string, OcrResult>;
  a11yEvents?: readonly A11yEvent[];
  a11yCaptionWindowMs?: number;
}

function wrapProviderError(provider: string, error: unknown): VisionError {
  if (error instanceof VisionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new VisionError("provider_error", `${provider} provider failed: ${message}`);
}

function latestA11yText(
  events: readonly A11yEvent[],
  tMs: number,
  windowMs: number,
): string | undefined {
  let best: { tMs: number; text: string } | undefined;
  for (const event of events) {
    if (event.text === undefined) continue;
    const text = collapseWhitespace(event.text);
    if (text.length === 0) continue;
    if (event.tMs > tMs + 250 || event.tMs < tMs - windowMs) continue;
    if (best === undefined || event.tMs >= best.tMs) best = { tMs: event.tMs, text };
  }
  return best === undefined ? undefined : best.text.slice(0, 2_000);
}

export async function enrichKeyframes(
  keyframes: readonly Keyframe[],
  framesById: ReadonlyMap<string, VisualFrame>,
  options: EnrichKeyframesOptions = {},
): Promise<EnrichedKeyframe[]> {
  const ocrProvider = options.ocrProvider ?? new LocalOcrProvider();
  const captionProvider = options.captionProvider ?? new LocalCaptionProvider();
  const a11yEvents = [...(options.a11yEvents ?? [])].sort((a, b) => a.tMs - b.tMs);
  const captionWindowMs = options.a11yCaptionWindowMs ?? 3_000;
  if (!Number.isFinite(captionWindowMs) || captionWindowMs < 0) {
    throw new VisionError("invalid_argument", "a11yCaptionWindowMs must be a non-negative number");
  }
  const enriched: EnrichedKeyframe[] = [];
  let previousCaption: string | undefined;
  for (const keyframe of keyframes) {
    const frame = framesById.get(keyframe.frameId);
    if (frame === undefined) {
      throw new VisionError("invalid_argument", `Keyframe ${keyframe.id} references missing frame ${keyframe.frameId}`);
    }
    let ocr: OcrResult | undefined = options.ocrCache?.get(frame.id);
    if (ocr === undefined) {
      try {
        const raw = await ocrProvider.recognize(frame);
        ocr = normalizeOcrResult(raw, ocrProvider.name);
      } catch (error) {
        throw wrapProviderError("OCR", error);
      }
      options.ocrCache?.set(frame.id, ocr);
    }
    const ocrText = ocr.text.length > 0 ? ocr.text : (keyframe.ocrText ?? "");
    const resolvedOcr: OcrResult = ocrText === ocr.text ? ocr : { ...ocr, text: ocrText };
    const a11yText = latestA11yText(a11yEvents, keyframe.tMs, captionWindowMs);
    const input: CaptionInput = {
      keyframeId: keyframe.id,
      frameId: frame.id,
      tMs: keyframe.tMs,
      ocrText,
    };
    if (a11yText !== undefined) input.a11yText = a11yText;
    if (frame.packageName !== undefined) input.packageName = frame.packageName;
    if (frame.appLabel !== undefined) input.appLabel = frame.appLabel;
    if (frame.momentCaption !== undefined) input.momentCaption = frame.momentCaption;
    if (frame.momentSource !== undefined) input.momentSource = frame.momentSource;
    if (previousCaption !== undefined) input.previousCaption = previousCaption;
    let caption: string;
    try {
      caption = await captionProvider.caption(input);
    } catch (error) {
      throw wrapProviderError("Caption", error);
    }
    if (typeof caption !== "string") {
      throw new VisionError("provider_error", "Caption provider must return a string");
    }
    caption = truncateText(caption, 240);
    if (caption.length === 0) caption = `Screen at ${(keyframe.tMs / 1000).toFixed(1)}s`;
    previousCaption = caption;
    const item: EnrichedKeyframe = {
      id: keyframe.id,
      frameId: keyframe.frameId,
      tMs: keyframe.tMs,
      width: keyframe.width,
      height: keyframe.height,
      reasons: [...keyframe.reasons],
      fingerprint: keyframe.fingerprint,
      ocr: resolvedOcr,
      ocrText,
      caption,
      captionEngine: captionProvider.name,
    };
    if (a11yText !== undefined) item.a11yText = a11yText;
    if (frame.packageName !== undefined) item.packageName = frame.packageName;
    if (frame.appLabel !== undefined) item.appLabel = frame.appLabel;
    if (frame.momentCaption !== undefined) item.momentCaption = frame.momentCaption;
    if (frame.momentSource !== undefined) item.momentSource = frame.momentSource;
    enriched.push(item);
  }
  return enriched;
}

export interface RunAsrOptions {
  language?: string;
}

export async function runAsrStream(
  provider: AsrProvider,
  chunks: readonly AudioChunk[],
  options: RunAsrOptions = {},
): Promise<{ segments: TranscriptSegment[]; partials: AsrPartial[] }> {
  const ordered = [...chunks].sort((a, b) => a.tMs - b.tMs);
  let stream;
  try {
    const streamOptions: { sampleRate: 16000; channels: 1; language?: string } = {
      sampleRate: PCM_SAMPLE_RATE,
      channels: 1,
    };
    if (options.language !== undefined) streamOptions.language = options.language;
    stream = provider.createStream(streamOptions);
  } catch (error) {
    throw wrapProviderError("ASR", error);
  }
  if (
    stream === null ||
    typeof stream !== "object" ||
    typeof stream.push !== "function" ||
    typeof stream.finish !== "function"
  ) {
    throw new VisionError("provider_error", "ASR provider returned an invalid stream");
  }
  const partials: AsrPartial[] = [];
  try {
    for (const chunk of ordered) {
      const update = await stream.push(chunk);
      if (Array.isArray(update)) {
        for (const raw of update) {
          if (!isPlainObject(raw)) continue;
          if (typeof raw.text !== "string" || typeof raw.tMs !== "number" || !Number.isFinite(raw.tMs)) continue;
          const partial: AsrPartial = {
            tMs: Math.max(0, Math.round(raw.tMs)),
            text: collapseWhitespace(raw.text).slice(0, MAX_TEXT_CHARS),
          };
          if (typeof raw.final === "boolean") partial.final = raw.final;
          if (typeof raw.startMs === "number" && Number.isFinite(raw.startMs)) partial.startMs = Math.max(0, Math.round(raw.startMs));
          if (typeof raw.endMs === "number" && Number.isFinite(raw.endMs)) partial.endMs = Math.max(0, Math.round(raw.endMs));
          if (partial.text.length > 0 && partials.length < 10_000) partials.push(partial);
        }
      }
    }
  } catch (error) {
    throw wrapProviderError("ASR", error);
  }
  let rawSegments: unknown;
  try {
    rawSegments = await stream.finish();
  } catch (error) {
    throw wrapProviderError("ASR", error);
  }
  if (!Array.isArray(rawSegments)) {
    throw new VisionError("provider_error", "ASR provider finish() must return an array of segments");
  }
  if (rawSegments.length > MAX_TRANSCRIPT_SEGMENTS) {
    throw new VisionError("too_many_items", `ASR returned more than ${MAX_TRANSCRIPT_SEGMENTS} segments`);
  }
  const segments: TranscriptSegment[] = [];
  for (let index = 0; index < rawSegments.length; index += 1) {
    const raw = rawSegments[index];
    if (!isPlainObject(raw)) {
      throw new VisionError("provider_error", `ASR segment ${index} must be an object`);
    }
    if (typeof raw.text !== "string") {
      throw new VisionError("provider_error", `ASR segment ${index} is missing text`);
    }
    const text = collapseWhitespace(raw.text).slice(0, MAX_TEXT_CHARS);
    if (text.length === 0) continue;
    const start = raw.startMs;
    const end = raw.endMs;
    if (
      typeof start !== "number" ||
      !Number.isFinite(start) ||
      start < 0 ||
      typeof end !== "number" ||
      !Number.isFinite(end) ||
      end < start
    ) {
      throw new VisionError("provider_error", `ASR segment ${index} has invalid timestamps`);
    }
    const segment: TranscriptSegment = {
      startMs: Math.round(start),
      endMs: Math.round(end),
      text,
      source: "asr",
    };
    if (typeof raw.confidence === "number" && Number.isFinite(raw.confidence)) {
      segment.confidence = Math.max(0, Math.min(1, raw.confidence));
    }
    segments.push(segment);
  }
  segments.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { segments, partials };
}

export interface EnrichAudioOptions {
  vadProvider?: VadProvider;
  asrProvider?: AsrProvider;
  existingTranscript?: readonly TranscriptSegment[];
  asrLanguage?: string;
}

export interface SpeechEnrichment {
  vadProvider: string;
  vadSegments: SpeechSegment[];
  asrProvider: string;
  transcript: TranscriptSegment[];
  asrPartials: AsrPartial[];
  transcriptSource: "asr" | "transcript" | "none";
}

function normalizeExistingTranscript(segments: readonly TranscriptSegment[]): TranscriptSegment[] {
  if (segments.length > MAX_TRANSCRIPT_SEGMENTS) {
    throw new VisionError("too_many_items", `Transcript exceeds ${MAX_TRANSCRIPT_SEGMENTS} segments`);
  }
  const out: TranscriptSegment[] = [];
  for (const segment of segments) {
    if (!Number.isFinite(segment.startMs) || segment.startMs < 0 || !Number.isFinite(segment.endMs) || segment.endMs < segment.startMs) {
      throw new VisionError("invalid_argument", "Transcript segment has invalid timestamps");
    }
    const text = collapseWhitespace(segment.text).slice(0, MAX_TEXT_CHARS);
    if (text.length === 0) continue;
    const copy: TranscriptSegment = {
      startMs: Math.round(segment.startMs),
      endMs: Math.round(segment.endMs),
      text,
      source: "transcript",
    };
    if (segment.confidence !== undefined) copy.confidence = segment.confidence;
    if (segment.words !== undefined) copy.words = segment.words.map((word) => ({ ...word }));
    out.push(copy);
  }
  out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return out;
}

function validateVadSegments(raw: unknown): SpeechSegment[] {
  if (!Array.isArray(raw)) throw new VisionError("provider_error", "VAD detect() must return an array");
  if (raw.length > 10_000) throw new VisionError("too_many_items", "VAD returned more than 10000 segments");
  const segments: SpeechSegment[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) throw new VisionError("provider_error", "VAD segment must be an object");
    const start = item.startMs;
    const end = item.endMs;
    if (
      typeof start !== "number" ||
      !Number.isFinite(start) ||
      start < 0 ||
      typeof end !== "number" ||
      !Number.isFinite(end) ||
      end < start
    ) {
      throw new VisionError("provider_error", "VAD segment has invalid timestamps");
    }
    segments.push({ startMs: Math.round(start), endMs: Math.round(end) });
  }
  segments.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return segments;
}

export async function enrichAudio(
  chunks: readonly AudioChunk[],
  options: EnrichAudioOptions = {},
): Promise<SpeechEnrichment> {
  const ordered = [...chunks].sort((a, b) => a.tMs - b.tMs);
  const existing = normalizeExistingTranscript(options.existingTranscript ?? []);
  const vadProvider = options.vadProvider ?? new EnergyVadProvider();
  const asrProvider = options.asrProvider ?? new NoopAsrProvider();
  let vadSegments: SpeechSegment[] = [];
  if (ordered.length > 0) {
    try {
      vadSegments = validateVadSegments(await vadProvider.detect(ordered));
    } catch (error) {
      throw wrapProviderError("VAD", error);
    }
  }
  let asrSegments: TranscriptSegment[] = [];
  let partials: AsrPartial[] = [];
  if (ordered.length > 0) {
    const asrOptions = options.asrLanguage === undefined ? {} : { language: options.asrLanguage };
    const result = await runAsrStream(asrProvider, ordered, asrOptions);
    asrSegments = result.segments;
    partials = result.partials;
  }
  let transcript: TranscriptSegment[];
  let transcriptSource: SpeechEnrichment["transcriptSource"];
  if (asrSegments.length > 0) {
    transcript = asrSegments;
    transcriptSource = "asr";
  } else if (existing.length > 0) {
    transcript = existing;
    transcriptSource = "transcript";
  } else {
    transcript = [];
    transcriptSource = "none";
  }
  return {
    vadProvider: vadProvider.name,
    vadSegments,
    asrProvider: ordered.length > 0 ? asrProvider.name : "none",
    transcript,
    asrPartials: partials,
    transcriptSource,
  };
}
