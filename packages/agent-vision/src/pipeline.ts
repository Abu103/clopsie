import {
  EnrichAudioOptions,
  enrichAudio,
  enrichKeyframes,
  type SpeechEnrichment,
} from "./enrichment.js";
import { VisionError, isVisionError } from "./errors.js";
import { segmentEpisodes, type VisionEvent } from "./episodes.js";
import { runKeyframeGate, type GateStats, type Keyframe, type KeyframeGateOptions } from "./gate.js";
import { buildEventGraph, type EventGraph, type EventGraphOptions } from "./graph.js";
import { ingestArecBundle, type IngestArecOptions } from "./arec.js";
import { EnergyVadProvider, type VadProvider } from "./audio.js";
import { packBudget, type BudgetPack, type BudgetPackOptions } from "./packer.js";
import {
  LocalCaptionProvider,
  LocalOcrProvider,
  normalizeOcrResult,
  type AsrProvider,
  type CaptionProvider,
  type OcrProvider,
  type OcrResult,
} from "./providers.js";
import type { EnrichedKeyframe } from "./enrichment.js";
import {
  LiveIngest,
  type BridgePushResult,
  type LiveIngestOptions,
} from "./live-ingest.js";
import {
  audioChunkEndMs,
  cloneFrame,
  type A11yEvent,
  type AudioChunk,
  type IngestData,
  type IngestMetadata,
  type TranscriptSegment,
  type VisualFrame,
} from "./types.js";

export interface PipelineOptions {
  gate?: KeyframeGateOptions;
  ocrProvider?: OcrProvider;
  captionProvider?: CaptionProvider;
  vadProvider?: VadProvider;
  asrProvider?: AsrProvider;
  asrLanguage?: string;
  /** Run OCR on every frame for gate OCR diff and reuse it for keyframes. Default true. */
  ocrEveryFrame?: boolean;
  episodeGapMs?: number;
  graph?: EventGraphOptions;
  packer?: BudgetPackOptions;
  /** Keep AREC key moment frames as keyframes even if visually similar. Default true. */
  forceKeyMoments?: boolean;
}

export interface IngestSummary {
  frameCount: number;
  /** Frames evicted by rolling retention before analysis (count- plus byte-driven). */
  evictedFrames: number;
  /** Subset of `evictedFrames` evicted by the retained-bytes budget rather than the frame-count cap. */
  evictedFramesByBytes: number;
  audioChunkCount: number;
  audioMs: number;
  a11yCount: number;
  transcriptCount: number;
  captureGapCount: number;
}

export interface VisionPipelineResult {
  metadata: IngestMetadata;
  ingest: IngestSummary;
  gate: GateStats;
  keyframes: Keyframe[];
  enriched: EnrichedKeyframe[];
  speech: SpeechEnrichment;
  events: VisionEvent[];
  graph: EventGraph;
  pack: BudgetPack;
  audio: AudioChunk[];
  frames: VisualFrame[];
}

function sortIngest(ingest: IngestData): {
  frames: VisualFrame[];
  audio: AudioChunk[];
  a11y: A11yEvent[];
  transcript: TranscriptSegment[];
  metadata: IngestMetadata;
} {
  if (ingest === null || typeof ingest !== "object") {
    throw new VisionError("invalid_argument", "ingest data must be an object");
  }
  if (!Array.isArray(ingest.frames) || !Array.isArray(ingest.audio) || !Array.isArray(ingest.a11y) || !Array.isArray(ingest.transcript)) {
    throw new VisionError("invalid_argument", "ingest data needs frames, audio, a11y, and transcript arrays");
  }
  const frames = [...ingest.frames]
    .sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id))
    .map((frame) => cloneFrame(frame));
  const audio = [...ingest.audio].sort((a, b) => a.tMs - b.tMs);
  const a11y = [...ingest.a11y].sort((a, b) => a.tMs - b.tMs || (a.seq ?? 0) - (b.seq ?? 0));
  const transcript = [...ingest.transcript].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { frames, audio, a11y, transcript, metadata: ingest.metadata };
}

/**
 * Run the full offline/live vision pipeline:
 * ingest -> keyframe gate -> OCR/caption/speech enrichment -> episode segmentation ->
 * event graph -> budget packer.
 */
export async function runVisionPipeline(
  ingest: IngestData,
  options: PipelineOptions = {},
): Promise<VisionPipelineResult> {
  const { frames, audio, a11y, transcript, metadata } = sortIngest(ingest);
  const ocrProvider = options.ocrProvider ?? new LocalOcrProvider();
  const captionProvider = options.captionProvider ?? new LocalCaptionProvider();
  const vadProvider: VadProvider = options.vadProvider ?? new EnergyVadProvider();
  const ocrCache = new Map<string, OcrResult>();
  const ocrTextByFrameId = new Map<string, string>();
  const ocrEveryFrame = options.ocrEveryFrame ?? true;
  if (ocrEveryFrame) {
    for (const frame of frames) {
      let raw: OcrResult;
      try {
        raw = await ocrProvider.recognize(frame);
      } catch (error) {
        if (isVisionError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new VisionError("provider_error", `OCR provider failed: ${message}`);
      }
      let normalized: OcrResult;
      try {
        normalized = normalizeOcrResult(raw, ocrProvider.name);
      } catch (error) {
        if (isVisionError(error)) throw error;
        const message = error instanceof Error ? error.message : String(error);
        throw new VisionError("provider_error", `OCR provider failed: ${message}`);
      }
      ocrCache.set(frame.id, normalized);
      ocrTextByFrameId.set(frame.id, normalized.text);
    }
  }
  const forceIds = new Set<string>(options.gate?.forceFrameIds ?? []);
  if (options.forceKeyMoments !== false) {
    for (const frame of frames) {
      if (frame.source === "arec") forceIds.add(frame.id);
    }
  }
  const gateOptions: KeyframeGateOptions = {
    ...(options.gate ?? {}),
    a11yEvents: a11y,
    forceFrameIds: [...forceIds],
  };
  const gateResult = runKeyframeGate(frames, {
    ...gateOptions,
    ...(ocrEveryFrame ? { ocrTextByFrameId } : {}),
  });

  const framesById = new Map<string, VisualFrame>();
  for (const frame of frames) framesById.set(frame.id, frame);
  const enriched = await enrichKeyframes(gateResult.keyframes, framesById, {
    ocrProvider,
    captionProvider,
    ocrCache,
    a11yEvents: a11y,
  });

  const audioOptions: EnrichAudioOptions = {
    vadProvider,
    existingTranscript: transcript,
  };
  if (options.asrProvider !== undefined) audioOptions.asrProvider = options.asrProvider;
  if (options.asrLanguage !== undefined) audioOptions.asrLanguage = options.asrLanguage;
  const speech = await enrichAudio(audio, audioOptions);

  const events = segmentEpisodes(
    { keyframes: enriched, speech: speech.transcript, a11y },
    options.episodeGapMs === undefined ? {} : { mergeGapMs: options.episodeGapMs },
  );
  const graph = buildEventGraph(events, options.graph ?? {});
  const evictedFrames = metadata.evictedFrames ?? 0;
  const evictedFramesByBytes = metadata.evictedFramesByBytes ?? 0;
  const pack = packBudget(
    { graph, keyframes: enriched, framesById, evictedFrames, evictedFramesByBytes },
    options.packer ?? {},
  );

  const audioMs = audio.reduce((sum, chunk) => sum + Math.ceil((chunk.pcm.length * 1000) / chunk.sampleRate), 0);
  const resultMetadata: IngestMetadata = { ...metadata, captureGaps: [...metadata.captureGaps] };
  if (resultMetadata.durationMs === undefined) {
    const maxEnd = Math.max(
      0,
      ...frames.map((frame) => frame.tMs),
      ...audio.map((chunk) => audioChunkEndMs(chunk)),
      ...a11y.map((event) => event.tMs),
      ...transcript.map((segment) => segment.endMs),
    );
    if (maxEnd > 0) resultMetadata.durationMs = maxEnd;
  }
  return {
    metadata: resultMetadata,
    ingest: {
      frameCount: frames.length,
      evictedFrames,
      evictedFramesByBytes,
      audioChunkCount: audio.length,
      audioMs,
      a11yCount: a11y.length,
      transcriptCount: transcript.length,
      captureGapCount: metadata.captureGaps.length,
    },
    gate: gateResult.stats,
    keyframes: gateResult.keyframes,
    enriched,
    speech,
    events,
    graph,
    pack,
    audio,
    frames,
  };
}

export interface AnalyzeArecOptions extends IngestArecOptions {
  pipeline?: PipelineOptions;
}

export async function analyzeArecBundle(
  arecPath: string,
  options: AnalyzeArecOptions = {},
): Promise<VisionPipelineResult> {
  const { pipeline: pipelineOptions, ...ingestOptions } = options;
  const ingest = await ingestArecBundle(arecPath, ingestOptions);
  return runVisionPipeline(ingest, pipelineOptions);
}

export interface LiveVisionSessionOptions {
  ingest?: LiveIngestOptions;
  pipeline?: PipelineOptions;
}

/** Stateful live wrapper: push bridge messages/frames/audio, then flush the pipeline. */
export class LiveVisionSession {
  readonly ingest: LiveIngest;
  private readonly pipelineOptions: PipelineOptions;

  constructor(options: LiveVisionSessionOptions = {}) {
    this.ingest = new LiveIngest(options.ingest ?? {});
    this.pipelineOptions = options.pipeline ?? {};
  }

  pushBridgeMessage(raw: unknown): BridgePushResult {
    return this.ingest.pushBridgeMessage(raw);
  }

  pushAudio(input: Int16Array | Uint8Array, options?: { sampleRate?: number; tMs?: number }): AudioChunk {
    return this.ingest.pushAudio(input, options);
  }

  pushDecodedFrame(input: {
    tMs: number;
    width: number;
    height: number;
    rgba: Uint8Array;
    packageName?: string;
    appLabel?: string;
  }): VisualFrame {
    return this.ingest.pushDecodedFrame(input);
  }

  pushTranscriptSegment(raw: unknown): TranscriptSegment {
    return this.ingest.pushTranscriptSegment(raw);
  }

  counts(): ReturnType<LiveIngest["counts"]> {
    return this.ingest.counts();
  }

  flush(): Promise<VisionPipelineResult> {
    return runVisionPipeline(this.ingest.toIngestData(), this.pipelineOptions);
  }

  reset(): void {
    this.ingest.reset();
  }
}
