export type VisionSource = "arec" | "bridge" | "live";

export interface PointerPosition {
  x: number;
  y: number;
}

/** A decoded RGBA frame plus the metadata Clopsie keeps around it. */
export interface VisualFrame {
  id: string;
  tMs: number;
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel, row-major. */
  rgba: Uint8Array;
  source: VisionSource;
  encodedJpeg?: Uint8Array;
  packageName?: string;
  appLabel?: string;
  /** Bundle-relative path for AREC frames. Never an absolute host path. */
  path?: string;
  momentCaption?: string;
  momentSource?: string;
  /** Pointer position in 0..1 capture space when the recording provides one. */
  pointer?: PointerPosition;
}

/** 16 kHz mono signed 16-bit little-endian PCM. */
export interface AudioChunk {
  tMs: number;
  sampleRate: 16000;
  channels: 1;
  pcm: Int16Array;
}

export function audioChunkEndMs(chunk: AudioChunk): number {
  return chunk.tMs + Math.ceil((chunk.pcm.length * 1000) / chunk.sampleRate);
}

export interface A11yEvent {
  tMs: number;
  seq?: number;
  kind: string;
  packageName?: string;
  appLabel?: string;
  text?: string;
  detail?: Record<string, unknown>;
}

export interface TranscriptWord {
  text: string;
  startMs: number;
  endMs: number;
  confidence?: number;
}

export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
  words?: TranscriptWord[];
  confidence?: number;
  source?: "transcript" | "asr";
}

export interface TranscriptGap {
  startMs: number;
  endMs: number;
  reason?: string;
}

export interface IngestMetadata {
  source: VisionSource;
  title?: string;
  recordingId?: string;
  status?: string;
  durationMs?: number;
  captureWidth?: number;
  captureHeight?: number;
  specVersion?: string;
  profile?: string;
  compiler?: string;
  createdAt?: string;
  captureGaps: string[];
  audioAvailable: boolean;
  transcriptEngine?: string;
  /** Live ingest only: frames evicted by rolling retention before this snapshot (count- plus byte-driven). */
  evictedFrames?: number;
  /** Live ingest only: subset of `evictedFrames` evicted by the retained-bytes budget rather than the frame-count cap. */
  evictedFramesByBytes?: number;
}

export interface IngestData {
  metadata: IngestMetadata;
  frames: VisualFrame[];
  audio: AudioChunk[];
  a11y: A11yEvent[];
  transcript: TranscriptSegment[];
  transcriptGaps: TranscriptGap[];
}

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export function cloneFrame(frame: VisualFrame): VisualFrame {
  const copy: VisualFrame = {
    id: frame.id,
    tMs: frame.tMs,
    width: frame.width,
    height: frame.height,
    rgba: frame.rgba,
    source: frame.source,
  };
  if (frame.encodedJpeg !== undefined) copy.encodedJpeg = frame.encodedJpeg;
  if (frame.packageName !== undefined) copy.packageName = frame.packageName;
  if (frame.appLabel !== undefined) copy.appLabel = frame.appLabel;
  if (frame.path !== undefined) copy.path = frame.path;
  if (frame.momentCaption !== undefined) copy.momentCaption = frame.momentCaption;
  if (frame.momentSource !== undefined) copy.momentSource = frame.momentSource;
  if (frame.pointer !== undefined) copy.pointer = { x: frame.pointer.x, y: frame.pointer.y };
  return copy;
}
