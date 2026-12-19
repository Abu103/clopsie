import { describe, expect, it } from "vitest";
import {
  ascendingGradientImage,
  descendingGradientImage,
  jpegBytes,
  solidImage,
} from "./helpers.js";
import {
  computeDHash,
  computeFingerprint,
  computeHistogram,
  createSolidImage,
  decodeJpeg,
  encodeJpeg,
  hammingDistanceHex,
  histogramDistance,
  resizeImageContainSquare,
  resizeImageMaxSide,
} from "../src/image.js";
import { VisionError } from "../src/errors.js";

function expectVisionError(fn: () => unknown, code: string): VisionError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(VisionError);
    expect((error as VisionError).code).toBe(code);
    return error as VisionError;
  }
  throw new Error("expected VisionError");
}

describe("image pipeline helpers", () => {
  it("computes dHash for solid and gradient images and Hamming distance", () => {
    const solid = solidImage(9, 8, 40, 40, 40);
    expect(computeDHash(solid)).toBe("0000000000000000");

    const descending = descendingGradientImage(9, 8);
    expect(computeDHash(descending)).toBe("ffffffffffffffff");

    const ascending = ascendingGradientImage(9, 8);
    expect(computeDHash(ascending)).toBe("0000000000000000");

    expect(hammingDistanceHex("0000000000000000", "ffffffffffffffff")).toBe(64);
    expect(hammingDistanceHex("ffffffffffffffff", "ffffffffffffffff")).toBe(0);
    expect(hammingDistanceHex("0000000000000000", "00000000000000ff")).toBe(8);
  });

  it("computes normalized histograms and L1 distances", () => {
    const black = computeHistogram(solidImage(8, 8, 0, 0, 0));
    const white = computeHistogram(solidImage(8, 8, 255, 255, 255));
    expect(black.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 9);
    expect(white.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 9);
    expect(histogramDistance(black, black)).toBe(0);
    expect(histogramDistance(black, white)).toBeCloseTo(1, 9);

    const fingerprint = computeFingerprint(solidImage(9, 8, 10, 20, 30));
    expect(fingerprint.dHash).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint.histogram).toHaveLength(32);
  });

  it("round-trips JPEG encode/decode and enforces limits", () => {
    const image = createSolidImage(32, 24, 220, 20, 20);
    const encoded = encodeJpeg(image, 90);
    expect(encoded[0]).toBe(0xff);
    expect(encoded[1]).toBe(0xd8);

    const decoded = decodeJpeg(encoded);
    expect(decoded.width).toBe(32);
    expect(decoded.height).toBe(24);
    const [r, g, b] = decoded.data;
    expect(r).toBeGreaterThan(200);
    expect(g).toBeLessThan(50);
    expect(b).toBeLessThan(50);
    expect(decoded.data[3]).toBe(255);

    expectVisionError(() => decodeJpeg(new Uint8Array([1, 2, 3, 4])), "invalid_image");
    expectVisionError(() => decodeJpeg(new Uint8Array(0)), "invalid_image");
    expectVisionError(() => decodeJpeg(encoded.subarray(0, 2)), "invalid_image");
    expectVisionError(() => decodeJpeg(encoded, { maxBytes: 10 }), "file_too_large");
    expectVisionError(() => decodeJpeg(encoded, { maxPixels: 100 }), "file_too_large");
    expectVisionError(() => encodeJpeg(image, 0), "invalid_argument");
  });

  it("resizes to a max side and letterboxes into a square", () => {
    const wide = createSolidImage(64, 36, 200, 100, 50);
    const shrunk = resizeImageMaxSide(wide, 32);
    expect(shrunk.width).toBe(32);
    expect(shrunk.height).toBe(18);
    expect(shrunk.data.length).toBe(32 * 18 * 4);

    const square = resizeImageContainSquare(wide, 32);
    expect(square.width).toBe(32);
    expect(square.height).toBe(32);
    const corner = square.data.subarray(0, 4);
    expect([...corner]).toEqual([0, 0, 0, 255]);
    const centerIndex = (16 * 32 + 16) * 4;
    expect(square.data[centerIndex]).toBeGreaterThan(150);
    expect(square.data[centerIndex + 1]).toBeGreaterThan(70);

    expect(resizeImageMaxSide(wide, 100).width).toBe(64);
    expectVisionError(() => resizeImageMaxSide(wide, 0), "invalid_argument");
    expectVisionError(() => createSolidImage(0, 4, 0, 0, 0), "invalid_argument");
    expect(jpegBytes(8, 8, 1, 2, 3).byteLength).toBeGreaterThan(20);
  });
});
