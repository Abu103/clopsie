import { VisionError } from "./errors.js";
import { MAX_AUDIO_CHUNK_BYTES, PCM_SAMPLE_RATE } from "./limits.js";
import { audioChunkEndMs, type AudioChunk } from "./types.js";

export { PCM_SAMPLE_RATE };

export interface SpeechSegment {
  startMs: number;
  endMs: number;
}

export interface VadProvider {
  readonly name: string;
  detect(chunks: readonly AudioChunk[]): SpeechSegment[] | Promise<SpeechSegment[]>;
}

export interface EnergyVadOptions {
  /** Speech threshold in dBFS. Default -40. */
  thresholdDbfs?: number;
  frameMs?: number;
  minSpeechMs?: number;
  minSilenceMs?: number;
  padMs?: number;
}

export function rmsDbfs(pcm: Int16Array, start = 0, end = pcm.length): number {
  const from = Math.max(0, start);
  const to = Math.min(pcm.length, end);
  if (to <= from) return Number.NEGATIVE_INFINITY;
  let sumSquares = 0;
  for (let i = from; i < to; i += 1) {
    const sample = pcm[i] / 32768;
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / (to - from));
  if (rms <= 0) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(rms);
}

export function pcm16FromBytesLE(bytes: Uint8Array): Int16Array {
  if (bytes.byteLength === 0) {
    throw new VisionError("invalid_audio", "Audio chunk is empty");
  }
  if (bytes.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    throw new VisionError(
      "file_too_large",
      `Audio chunk is ${bytes.byteLength} bytes; limit is ${MAX_AUDIO_CHUNK_BYTES}`,
    );
  }
  if (bytes.byteLength % 2 !== 0) {
    throw new VisionError("invalid_audio", "PCM16 audio must have an even byte length");
  }
  const out = new Int16Array(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

export function pcm16ToBytesLE(pcm: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < pcm.length; i += 1) {
    view.setInt16(i * 2, pcm[i], true);
  }
  return out;
}

export function pcm16ToBase64(pcm: Int16Array): string {
  return Buffer.from(pcm16ToBytesLE(pcm).buffer).toString("base64");
}

export function pcm16FromBase64(value: string, maxBytes = MAX_AUDIO_CHUNK_BYTES): Int16Array {
  if (typeof value !== "string" || value.length === 0) {
    throw new VisionError("invalid_audio", "PCM16 base64 payload is empty");
  }
  if (value.length > Math.ceil((maxBytes * 4) / 3) + 4) {
    throw new VisionError("file_too_large", "Base64 PCM16 payload exceeds the audio byte limit");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new VisionError("invalid_audio", "PCM16 payload is not valid base64");
  }
  const bytes = new Uint8Array(Buffer.from(value, "base64"));
  if (bytes.byteLength > maxBytes) {
    throw new VisionError("file_too_large", "PCM16 payload exceeds the audio byte limit");
  }
  return pcm16FromBytesLE(bytes);
}

export function makeAudioChunk(tMs: number, pcm: Int16Array): AudioChunk {
  if (!Number.isFinite(tMs) || tMs < 0) {
    throw new VisionError("invalid_audio", "Audio chunk timestamp must be a non-negative finite number");
  }
  if (pcm.length === 0) {
    throw new VisionError("invalid_audio", "Audio chunk has no samples");
  }
  const copy = new Int16Array(pcm.length);
  copy.set(pcm);
  return { tMs: Math.round(tMs), sampleRate: PCM_SAMPLE_RATE, channels: 1, pcm: copy };
}

interface RawSpeechRun {
  startMs: number;
  lastSpeechEndMs: number;
}

function mergeSpeechSegments(segments: SpeechSegment[], gapMs: number): SpeechSegment[] {
  if (segments.length <= 1) return segments;
  const sorted = [...segments].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const merged: SpeechSegment[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i];
    const previous = merged[merged.length - 1];
    if (current.startMs - previous.endMs <= gapMs) {
      previous.endMs = Math.max(previous.endMs, current.endMs);
    } else {
      merged.push(current);
    }
  }
  return merged;
}

/**
 * Offline energy VAD over 16 kHz PCM chunks. Each chunk is split into 20 ms
 * frames; contiguous speech frames are merged across short silences.
 */
export function detectSpeechSegments(chunks: readonly AudioChunk[], options: EnergyVadOptions = {}): SpeechSegment[] {
  const threshold = options.thresholdDbfs ?? -40;
  const frameMs = options.frameMs ?? 20;
  const minSpeechMs = options.minSpeechMs ?? 100;
  const minSilenceMs = options.minSilenceMs ?? 250;
  const padMs = options.padMs ?? 100;
  if (!(threshold < 0) || !Number.isFinite(threshold)) {
    throw new VisionError("invalid_argument", "VAD thresholdDbfs must be a finite negative number");
  }
  if (!Number.isFinite(frameMs) || frameMs < 10 || frameMs > 100) {
    throw new VisionError("invalid_argument", "VAD frameMs must be between 10 and 100");
  }
  const frameSamples = Math.round((PCM_SAMPLE_RATE * frameMs) / 1000);
  const rawRuns: RawSpeechRun[] = [];
  let openRun: RawSpeechRun | null = null;
  let previousChunkEnd: number | null = null;

  for (const chunk of [...chunks].sort((a, b) => a.tMs - b.tMs)) {
    if (chunk.sampleRate !== PCM_SAMPLE_RATE || chunk.channels !== 1) {
      throw new VisionError("invalid_audio", "VAD requires 16 kHz mono PCM chunks");
    }
    const chunkStart = chunk.tMs;
    const chunkEnd = audioChunkEndMs(chunk);
    if (openRun !== null && previousChunkEnd !== null && chunkStart - previousChunkEnd > minSilenceMs) {
      rawRuns.push(openRun);
      openRun = null;
    }
    for (let offset = 0; offset < chunk.pcm.length; offset += frameSamples) {
      const end = Math.min(chunk.pcm.length, offset + frameSamples);
      if (end - offset < Math.max(1, Math.floor(frameSamples / 4))) break;
      const frameStart = chunkStart + (offset * 1000) / PCM_SAMPLE_RATE;
      const frameEnd = chunkStart + (end * 1000) / PCM_SAMPLE_RATE;
      const speech = rmsDbfs(chunk.pcm, offset, end) >= threshold;
      if (speech) {
        if (openRun === null) {
          openRun = { startMs: frameStart, lastSpeechEndMs: frameEnd };
        } else if (frameStart - openRun.lastSpeechEndMs > minSilenceMs) {
          rawRuns.push(openRun);
          openRun = { startMs: frameStart, lastSpeechEndMs: frameEnd };
        } else {
          openRun.lastSpeechEndMs = frameEnd;
        }
      }
    }
    previousChunkEnd = chunkEnd;
  }
  if (openRun !== null) rawRuns.push(openRun);

  const segments: SpeechSegment[] = [];
  for (const run of rawRuns) {
    if (run.lastSpeechEndMs - run.startMs < minSpeechMs) continue;
    const startMs = Math.max(0, Math.round(run.startMs - padMs));
    const endMs = Math.round(run.lastSpeechEndMs + padMs);
    segments.push({ startMs, endMs });
  }
  return mergeSpeechSegments(segments, 0);
}

export class EnergyVadProvider implements VadProvider {
  readonly name = "local:energy-vad";
  private readonly options: EnergyVadOptions;

  constructor(options: EnergyVadOptions = {}) {
    this.options = options;
  }

  detect(chunks: readonly AudioChunk[]): SpeechSegment[] {
    return detectSpeechSegments(chunks, this.options);
  }
}

export class FakeVadProvider implements VadProvider {
  readonly name = "fake:vad";
  readonly calls: Array<readonly AudioChunk[]> = [];
  private readonly segments: SpeechSegment[];

  constructor(segments: SpeechSegment[]) {
    this.segments = segments.map((segment) => ({ ...segment }));
  }

  detect(chunks: readonly AudioChunk[]): SpeechSegment[] {
    this.calls.push(chunks);
    return this.segments.map((segment) => ({ ...segment }));
  }
}
