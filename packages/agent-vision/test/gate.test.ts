import { describe, expect, it } from "vitest";
import { VisionError } from "../src/errors.js";
import { KeyframeGate, runKeyframeGate } from "../src/gate.js";
import { gradientFrame, solidFrame } from "./helpers.js";

describe("keyframe gate", () => {
  it("keeps the first frame, drops duplicates, and keeps visual change peaks via histogram or dHash", () => {
    const frames = [
      solidFrame("f1", 0, [0, 0, 0]),
      solidFrame("f2", 500, [0, 0, 0]),
      solidFrame("f3", 1000, [255, 255, 255]),
      solidFrame("f4", 1500, [255, 255, 255]),
      gradientFrame("f5", 2500, false),
      gradientFrame("f6", 3500, true),
    ];
    const result = runKeyframeGate(frames, {
      minKeyframeIntervalMs: 0,
      periodicAnchorMs: 0,
    });
    expect(result.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f3", "f5", "f6"]);
    expect(result.keyframes[0].reasons).toEqual(["first"]);
    expect(result.keyframes[1].reasons).toEqual(["visual_change"]);
    expect(result.keyframes[2].reasons).toEqual(["visual_change"]);
    expect(result.keyframes[3].reasons).toEqual(["visual_change"]);
    // f5 and f6 have the same histogram but opposite dHash, so dHash alone keeps f6.
    expect(result.keyframes[3].fingerprint.dHash).toBe("ffffffffffffffff");
    expect(result.stats).toMatchObject({ considered: 6, keyframes: 4, droppedDuplicates: 2 });
    expect(result.decisions.map((d) => [d.frameId, d.kept, d.dropReason ?? null])).toEqual([
      ["f1", true, null],
      ["f2", false, "duplicate"],
      ["f3", true, null],
      ["f4", false, "duplicate"],
      ["f5", true, null],
      ["f6", true, null],
    ]);
    expect(result.keyframes.map((kf) => kf.id)).toEqual(["kf_0001", "kf_0002", "kf_0003", "kf_0004"]);
  });

  it("keeps an OCR text change even when pixels are identical", () => {
    const frames = [solidFrame("f1", 0, [10, 10, 10]), solidFrame("f2", 1000, [10, 10, 10])];
    const result = runKeyframeGate(frames, {
      minKeyframeIntervalMs: 0,
      periodicAnchorMs: 0,
      ocrTextByFrameId: { f1: "Open settings", f2: "Wi-Fi settings" },
    });
    expect(result.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f2"]);
    expect(result.keyframes[1].reasons).toEqual(["ocr_diff"]);
    expect(result.keyframes[0].ocrText).toBe("Open settings");
    expect(result.keyframes[1].ocrText).toBe("Wi-Fi settings");
  });

  it("keeps accessibility event frames and consumes each event once", () => {
    const frames = [
      solidFrame("f1", 0, [0, 0, 0]),
      solidFrame("f2", 1000, [0, 0, 0]),
      solidFrame("f3", 2000, [0, 0, 0]),
    ];
    const result = runKeyframeGate(frames, {
      minKeyframeIntervalMs: 0,
      periodicAnchorMs: 0,
      a11yEvents: [{ tMs: 1000, kind: "click" }],
    });
    expect(result.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f2"]);
    expect(result.keyframes[1].reasons).toEqual(["a11y_event"]);
    expect(result.decisions[2].kept).toBe(false);
  });

  it("keeps periodic anchors, forced key moments, and disabled anchors", () => {
    const frames = [solidFrame("f1", 0, [0, 0, 0]), solidFrame("f2", 6000, [0, 0, 0])];
    const anchored = runKeyframeGate(frames, { minKeyframeIntervalMs: 0, periodicAnchorMs: 5000 });
    expect(anchored.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f2"]);
    expect(anchored.keyframes[1].reasons).toContain("periodic_anchor");

    const disabled = runKeyframeGate(frames, { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 });
    expect(disabled.keyframes.map((kf) => kf.frameId)).toEqual(["f1"]);

    const forced = runKeyframeGate(
      [solidFrame("f1", 0, [0, 0, 0]), solidFrame("f2", 1000, [0, 0, 0])],
      { minKeyframeIntervalMs: 0, periodicAnchorMs: 0, forceFrameIds: ["f2"] },
    );
    expect(forced.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f2"]);
    expect(forced.keyframes[1].reasons).toContain("key_moment");
  });

  it("coalesces rapid changes to the latest peak and flushes a pending candidate at finish", () => {
    const frames = [
      solidFrame("f1", 0, [0, 0, 0]),
      solidFrame("f2", 100, [255, 255, 255]),
      solidFrame("f3", 200, [255, 0, 0]),
      solidFrame("f4", 600, [0, 0, 255]),
    ];
    const result = runKeyframeGate(frames, { minKeyframeIntervalMs: 500, periodicAnchorMs: 0 });
    expect(result.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f4"]);
    expect(result.keyframes[1].reasons).toEqual(["visual_change"]);
    expect(result.decisions.map((d) => d.dropReason ?? "kept")).toEqual(["kept", "coalesced", "coalesced", "kept"]);
    expect(result.stats).toMatchObject({ considered: 4, keyframes: 2, coalesced: 2, droppedDuplicates: 0 });

    const flushed = runKeyframeGate(
      [solidFrame("f1", 0, [0, 0, 0]), solidFrame("f2", 100, [255, 255, 255])],
      { minKeyframeIntervalMs: 500, periodicAnchorMs: 0 },
    );
    expect(flushed.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f2"]);
    expect(flushed.decisions[1].kept).toBe(true);
  });

  it("enforces maxKeyframes with backpressure accounting and validates input", () => {
    const frames = [
      solidFrame("f1", 0, [0, 0, 0]),
      solidFrame("f2", 1000, [255, 255, 255]),
      solidFrame("f3", 2000, [255, 0, 0]),
      solidFrame("f4", 3000, [0, 0, 255]),
    ];
    const result = runKeyframeGate(frames, { minKeyframeIntervalMs: 0, periodicAnchorMs: 0, maxKeyframes: 2 });
    expect(result.keyframes).toHaveLength(2);
    expect(result.stats.droppedBackpressure).toBe(2);
    expect(result.decisions[2]).toMatchObject({ kept: false, dropReason: "backpressure" });

    const gate = new KeyframeGate();
    gate.push(solidFrame("a", 0, [0, 0, 0]));
    expect(() => gate.push(solidFrame("a", 100, [1, 1, 1]))).toThrow(VisionError);
    expect(() => gate.push(solidFrame("b", -1, [1, 1, 1]))).toThrow(VisionError);
    const finished = gate.finish();
    expect(finished.keyframes).toHaveLength(1);
    expect(() => gate.push(solidFrame("c", 200, [1, 1, 1]))).toThrow(VisionError);
    expect(gate.finish()).toBe(finished);

    expect(() => new KeyframeGate({ dHashThreshold: 100 })).toThrow(VisionError);
  });
});
