import { encodeJpeg, createSolidImage } from "../src/image.js";
import type { RgbaImage } from "../src/types.js";
import type { VisualFrame, AudioChunk } from "../src/types.js";
import { makeAudioChunk, PCM_SAMPLE_RATE } from "../src/audio.js";
import type { BudgetThumbnail, TimelineEntry } from "../src/packer.js";

export function solidImage(width: number, height: number, r: number, g: number, b: number): RgbaImage {
  const image = createSolidImage(width, height, r, g, b);
  return { width, height, data: image.data };
}

export function solidFrame(
  id: string,
  tMs: number,
  color: [number, number, number],
  width = 64,
  height = 48,
  extra: Partial<VisualFrame> = {},
): VisualFrame {
  const image = createSolidImage(width, height, color[0], color[1], color[2]);
  const frame: VisualFrame = {
    id,
    tMs,
    width,
    height,
    rgba: image.data,
    source: "live",
  };
  if (extra.packageName !== undefined) frame.packageName = extra.packageName;
  if (extra.appLabel !== undefined) frame.appLabel = extra.appLabel;
  if (extra.momentCaption !== undefined) frame.momentCaption = extra.momentCaption;
  if (extra.momentSource !== undefined) frame.momentSource = extra.momentSource;
  if (extra.pointer !== undefined) frame.pointer = extra.pointer;
  return frame;
}

export function descendingGradientImage(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = Math.round(255 - (x * 255) / Math.max(1, width - 1));
      const index = (y * width + x) * 4;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

export function ascendingGradientImage(width: number, height: number): RgbaImage {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = Math.round((x * 255) / Math.max(1, width - 1));
      const index = (y * width + x) * 4;
      data[index] = value;
      data[index + 1] = value;
      data[index + 2] = value;
      data[index + 3] = 255;
    }
  }
  return { width, height, data };
}

export function gradientFrame(id: string, tMs: number, descending: boolean, width = 64, height = 48): VisualFrame {
  const image = descending ? descendingGradientImage(width, height) : ascendingGradientImage(width, height);
  return { id, tMs, width, height, rgba: image.data, source: "live" };
}

export function jpegBytes(width: number, height: number, r: number, g: number, b: number, quality = 85): Uint8Array {
  return encodeJpeg(createSolidImage(width, height, r, g, b), quality);
}

export function tonePcm(durationMs: number, amplitude = 8000, frequencyHz = 440): Int16Array {
  const samples = Math.round((PCM_SAMPLE_RATE * durationMs) / 1000);
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    pcm[i] = Math.round(amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / PCM_SAMPLE_RATE));
  }
  return pcm;
}

export function silencePcm(durationMs: number): Int16Array {
  return new Int16Array(Math.round((PCM_SAMPLE_RATE * durationMs) / 1000));
}

export function toneChunk(tMs: number, durationMs: number, amplitude = 8000): AudioChunk {
  return makeAudioChunk(tMs, tonePcm(durationMs, amplitude));
}

export function silenceChunk(tMs: number, durationMs: number): AudioChunk {
  return makeAudioChunk(tMs, silencePcm(durationMs));
}

export function thumbnail(
  keyframeId: string,
  tMs: number,
  width = 64,
  height = 48,
  color: [number, number, number] = [16, 32, 64],
): BudgetThumbnail {
  const data = jpegBytes(width, height, color[0], color[1], color[2]);
  return {
    keyframeId,
    tMs,
    width,
    height,
    mimeType: "image/jpeg",
    data,
    bytes: data.byteLength,
    sha256: "0".repeat(64),
    relevance: 0.5,
    selectionScore: 0.5,
    selectionRank: 0,
  };
}

export function timelineEntry(id: string, startMs: number, caption: string, keyframeIds: string[] = []): TimelineEntry {
  return {
    id,
    index: 0,
    startMs,
    endMs: startMs,
    kind: "visual",
    caption,
    speechText: "",
    ocrSummary: "",
    keyframeIds,
    incoming: [],
    outgoing: [],
    thumbnailKeyframeIds: [],
  };
}
