import jpeg from "jpeg-js";
import { VisionError } from "./errors.js";
import { MAX_FRAME_BYTES, MAX_FRAME_DIMENSION, MAX_FRAME_PIXELS } from "./limits.js";
import type { RgbaImage } from "./types.js";

export interface FrameFingerprint {
  /** 64-bit difference hash as 16 lowercase hex characters. */
  dHash: string;
  /** Normalized 32-bin luminance histogram (sums to ~1). */
  histogram: number[];
}

export interface DecodeJpegOptions {
  maxBytes?: number;
  maxDimension?: number;
  maxPixels?: number;
}

function checkDimensions(width: number, height: number, maxDimension: number, maxPixels: number): void {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new VisionError("invalid_image", "Image has invalid dimensions", {
      details: { width, height },
    });
  }
  if (width > maxDimension || height > maxDimension) {
    throw new VisionError(
      "file_too_large",
      `Image ${width}x${height} exceeds the ${maxDimension}px dimension limit`,
    );
  }
  if (width * height > maxPixels) {
    throw new VisionError(
      "file_too_large",
      `Image ${width}x${height} exceeds the ${maxPixels} pixel limit`,
    );
  }
}

export function decodeJpeg(bytes: Uint8Array, options: DecodeJpegOptions = {}): RgbaImage {
  const maxBytes = options.maxBytes ?? MAX_FRAME_BYTES;
  const maxDimension = options.maxDimension ?? MAX_FRAME_DIMENSION;
  const maxPixels = options.maxPixels ?? MAX_FRAME_PIXELS;
  if (bytes.byteLength === 0) {
    throw new VisionError("invalid_image", "JPEG payload is empty");
  }
  if (bytes.byteLength > maxBytes) {
    throw new VisionError("file_too_large", `JPEG is ${bytes.byteLength} bytes; limit is ${maxBytes}`);
  }
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new VisionError("invalid_image", "Payload is not a JPEG (missing SOI marker)");
  }
  let decoded: { width: number; height: number; data: Uint8Array };
  try {
    decoded = jpeg.decode(bytes, {
      useTArray: true,
      formatAsRGBA: true,
      tolerantDecoding: true,
      maxResolutionInMP: Math.max(1, Math.floor(maxPixels / 1_000_000)),
      maxMemoryUsageInMB: 128,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new VisionError("invalid_image", `JPEG decode failed: ${message}`);
  }
  checkDimensions(decoded.width, decoded.height, maxDimension, maxPixels);
  const expected = decoded.width * decoded.height * 4;
  if (decoded.data.byteLength < expected) {
    throw new VisionError("invalid_image", "JPEG decoder returned truncated pixel data");
  }
  const rgba = new Uint8Array(expected);
  rgba.set(decoded.data.subarray(0, expected));
  return { width: decoded.width, height: decoded.height, data: rgba };
}

export function encodeJpeg(image: RgbaImage, quality = 80, maxBytes = MAX_FRAME_BYTES): Uint8Array {
  if (!Number.isFinite(quality) || quality < 1 || quality > 100) {
    throw new VisionError("invalid_argument", "JPEG quality must be between 1 and 100");
  }
  const expected = image.width * image.height * 4;
  if (image.data.byteLength !== expected) {
    throw new VisionError("invalid_argument", "RGBA buffer length does not match image dimensions");
  }
  let encoded: { data: Uint8Array };
  try {
    encoded = jpeg.encode({ data: image.data, width: image.width, height: image.height }, Math.round(quality));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new VisionError("invalid_image", `JPEG encode failed: ${message}`);
  }
  if (encoded.data.byteLength > maxBytes) {
    throw new VisionError("file_too_large", `Encoded JPEG is ${encoded.data.byteLength} bytes; limit is ${maxBytes}`);
  }
  const out = new Uint8Array(encoded.data.byteLength);
  out.set(encoded.data);
  return out;
}

export function createSolidImage(
  width: number,
  height: number,
  red: number,
  green: number,
  blue: number,
  alpha = 255,
): RgbaImage {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new VisionError("invalid_argument", "Image dimensions must be positive integers");
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = red;
    data[i + 1] = green;
    data[i + 2] = blue;
    data[i + 3] = alpha;
  }
  return { width, height, data };
}

function clampByte(value: number): number {
  if (value < 0) return 0;
  if (value > 255) return 255;
  return Math.round(value);
}

function resampleBilinear(source: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  if (targetWidth === source.width && targetHeight === source.height) {
    return { width: source.width, height: source.height, data: new Uint8Array(source.data) };
  }
  const out = new Uint8Array(targetWidth * targetHeight * 4);
  const sw = source.width;
  const sh = source.height;
  const src = source.data;
  for (let dy = 0; dy < targetHeight; dy += 1) {
    const sy = ((dy + 0.5) * sh) / targetHeight - 0.5;
    const y0 = Math.max(0, Math.min(sh - 1, Math.floor(sy)));
    const y1 = Math.min(sh - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let dx = 0; dx < targetWidth; dx += 1) {
      const sx = ((dx + 0.5) * sw) / targetWidth - 0.5;
      const x0 = Math.max(0, Math.min(sw - 1, Math.floor(sx)));
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const outIndex = (dy * targetWidth + dx) * 4;
      for (let c = 0; c < 4; c += 1) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bottom = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        out[outIndex + c] = clampByte(top * (1 - fy) + bottom * fy);
      }
    }
  }
  return { width: targetWidth, height: targetHeight, data: out };
}

/** Scale an image down to fit maxSide as its longest side, preserving aspect ratio. */
export function resizeImageMaxSide(image: RgbaImage, maxSide: number): RgbaImage {
  if (!Number.isInteger(maxSide) || maxSide <= 0) {
    throw new VisionError("invalid_argument", "maxSide must be a positive integer");
  }
  const longest = Math.max(image.width, image.height);
  if (longest <= maxSide) return resampleBilinear(image, image.width, image.height);
  const scale = maxSide / longest;
  const targetWidth = Math.max(1, Math.round(image.width * scale));
  const targetHeight = Math.max(1, Math.round(image.height * scale));
  return resampleBilinear(image, targetWidth, targetHeight);
}

/**
 * Scale an image to fit inside a square of `size` px and center it on a solid
 * background (letterboxed). Always returns exactly size x size pixels.
 */
export function resizeImageContainSquare(
  image: RgbaImage,
  size: number,
  background: readonly [number, number, number, number] = [0, 0, 0, 255],
): RgbaImage {
  if (!Number.isInteger(size) || size <= 0) {
    throw new VisionError("invalid_argument", "Square size must be a positive integer");
  }
  const scale = Math.min(size / image.width, size / image.height);
  const scaledWidth = Math.max(1, Math.min(size, Math.round(image.width * scale)));
  const scaledHeight = Math.max(1, Math.min(size, Math.round(image.height * scale)));
  const scaled = resampleBilinear(image, scaledWidth, scaledHeight);
  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = background[0];
    out[i + 1] = background[1];
    out[i + 2] = background[2];
    out[i + 3] = background[3];
  }
  const offsetX = Math.floor((size - scaledWidth) / 2);
  const offsetY = Math.floor((size - scaledHeight) / 2);
  for (let y = 0; y < scaledHeight; y += 1) {
    const srcStart = y * scaledWidth * 4;
    const dstStart = ((offsetY + y) * size + offsetX) * 4;
    out.set(scaled.data.subarray(srcStart, srcStart + scaledWidth * 4), dstStart);
  }
  return { width: size, height: size, data: out };
}

function grayscaleValue(rgba: Uint8Array, index: number): number {
  return 0.299 * rgba[index] + 0.587 * rgba[index + 1] + 0.114 * rgba[index + 2];
}

/**
 * Difference hash (dHash): 9x8 box-averaged luminance, one bit per horizontal
 * neighbour pair. Robust to scaling and tiny JPEG artifacts.
 */
export function computeDHash(image: RgbaImage): string {
  const cells = new Float64Array(9 * 8);
  const w = image.width;
  const h = image.height;
  const rgba = image.data;
  for (let cy = 0; cy < 8; cy += 1) {
    const sy0 = Math.floor((cy * h) / 8);
    const sy1 = Math.max(sy0 + 1, Math.min(h, Math.floor(((cy + 1) * h) / 8)));
    for (let cx = 0; cx < 9; cx += 1) {
      const sx0 = Math.floor((cx * w) / 9);
      const sx1 = Math.max(sx0 + 1, Math.min(w, Math.floor(((cx + 1) * w) / 9)));
      let sum = 0;
      let count = 0;
      for (let y = sy0; y < sy1; y += 1) {
        for (let x = sx0; x < sx1; x += 1) {
          sum += grayscaleValue(rgba, (y * w + x) * 4);
          count += 1;
        }
      }
      cells[cy * 9 + cx] = count > 0 ? sum / count : 0;
    }
  }
  let bits = 0n;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const left = cells[y * 9 + x];
      const right = cells[y * 9 + x + 1];
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

/** Normalized 32-bin luminance histogram. */
export function computeHistogram(image: RgbaImage): number[] {
  const bins = new Float64Array(32);
  const rgba = image.data;
  const total = image.width * image.height;
  for (let i = 0; i < rgba.length; i += 4) {
    const lum = grayscaleValue(rgba, i);
    const bin = Math.min(31, Math.max(0, Math.floor(lum / 8)));
    bins[bin] += 1;
  }
  const out: number[] = [];
  for (let i = 0; i < bins.length; i += 1) {
    out.push(total > 0 ? bins[i] / total : 0);
  }
  return out;
}

export function computeFingerprint(image: RgbaImage): FrameFingerprint {
  return { dHash: computeDHash(image), histogram: computeHistogram(image) };
}

export function hammingDistanceHex(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (x > 0n) {
    x &= x - 1n;
    count += 1;
  }
  return count;
}

/** L1 histogram distance normalized to 0..1. */
export function histogramDistance(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  return Math.max(0, Math.min(1, sum / 2));
}

export function rgbaImagesEqual(a: RgbaImage, b: RgbaImage): boolean {
  if (a.width !== b.width || a.height !== b.height) return false;
  const x = a.data;
  const y = b.data;
  if (x.byteLength !== y.byteLength) return false;
  for (let i = 0; i < x.length; i += 1) {
    if (x[i] !== y[i]) return false;
  }
  return true;
}
