import { describe, expect, it } from "vitest";
import type { EnrichedKeyframe } from "../src/enrichment.js";
import type { VisionEvent } from "../src/episodes.js";
import { decodeJpeg } from "../src/image.js";
import { packBudget } from "../src/packer.js";
import type { VisualFrame } from "../src/types.js";
import { solidFrame } from "./helpers.js";

function makeKeyframe(id: string, frameId: string, tMs: number, caption: string, ocrText = caption): EnrichedKeyframe {
  return {
    id,
    frameId,
    tMs,
    width: 320,
    height: 180,
    reasons: ["visual_change"],
    fingerprint: { dHash: "0000000000000000", histogram: new Array<number>(32).fill(0) },
    ocr: { text: ocrText, engine: "test" },
    ocrText,
    caption,
    captionEngine: "test",
  };
}

function makeEvent(id: string, tMs: number, keyframeIds: string[], caption: string): VisionEvent {
  return {
    id,
    startMs: tMs,
    endMs: tMs,
    kind: "visual",
    keyframeIds,
    captions: [caption],
    caption,
    speech: [],
    a11y: [],
    ocrText: caption,
    text: caption,
  };
}

function fixture(): {
  keyframes: EnrichedKeyframe[];
  framesById: Map<string, VisualFrame>;
  nodes: VisionEvent[];
} {
  const frames = [
    solidFrame("frame_1", 0, [0, 0, 0], 320, 180),
    solidFrame("frame_2", 1000, [0, 0, 0], 320, 180),
    solidFrame("frame_3", 2000, [255, 255, 255], 320, 180),
    solidFrame("frame_4", 3000, [255, 0, 0], 320, 180),
  ];
  const framesById = new Map(frames.map((frame) => [frame.id, frame]));
  const keyframes = [
    makeKeyframe("kf_0001", "frame_1", 0, "Home"),
    makeKeyframe("kf_0002", "frame_2", 1000, "Home"),
    makeKeyframe("kf_0003", "frame_3", 2000, "Wi-Fi"),
    makeKeyframe("kf_0004", "frame_4", 3000, "About"),
  ];
  const nodes = [
    makeEvent("ev_001", 0, ["kf_0001"], "Home"),
    makeEvent("ev_002", 1000, ["kf_0002"], "Home"),
    makeEvent("ev_003", 2000, ["kf_0003"], "Wi-Fi"),
    makeEvent("ev_004", 3000, ["kf_0004"], "About"),
  ];
  return { keyframes, framesById, nodes };
}

describe("budget packer", () => {
  it("selects 3 diverse thumbnails with MMR and DPP at the configured size", () => {
    for (const selection of ["mmr", "dpp"] as const) {
      const input = fixture();
      const pack = packBudget(
        { graph: { nodes: input.nodes, edges: [] }, keyframes: input.keyframes, framesById: input.framesById },
        {
          selection,
          thumbnailCount: 3,
          thumbnailMaxPx: 160,
          thumbnailQuality: 80,
          mmrLambda: 0.2,
        },
      );
      expect(pack.selection).toBe(selection);
      expect(pack.thumbnails).toHaveLength(3);
      expect(pack.thumbnails.map((thumbnail) => thumbnail.keyframeId)).toEqual(["kf_0001", "kf_0003", "kf_0004"]);
      expect(pack.keyframesTotal).toBe(4);
      for (const thumbnail of pack.thumbnails) {
        expect(thumbnail.width).toBe(160);
        expect(thumbnail.height).toBe(90);
        expect(thumbnail.mimeType).toBe("image/jpeg");
        expect(thumbnail.bytes).toBeGreaterThan(100);
        expect(thumbnail.sha256).toMatch(/^[0-9a-f]{64}$/);
        const decoded = decodeJpeg(thumbnail.data);
        expect(decoded.width).toBe(160);
        expect(decoded.height).toBe(90);
      }
      expect(pack.thumbnails.map((thumbnail) => thumbnail.selectionRank)).toEqual([2, 0, 1]);
    }
  });

  it("encodes default thumbnails at 768 px and fills the timeline with budget accounting", () => {
    const frame = solidFrame("frame_big", 0, [30, 120, 200], 1280, 720);
    const keyframe: EnrichedKeyframe = {
      id: "kf_0001",
      frameId: "frame_big",
      tMs: 0,
      width: 1280,
      height: 720,
      reasons: ["first"],
      fingerprint: { dHash: "0000000000000000", histogram: new Array<number>(32).fill(0) },
      ocr: { text: "Home screen", engine: "test" },
      ocrText: "Home screen",
      caption: "Home screen",
      captionEngine: "test",
    };
    const node = makeEvent("ev_001", 0, ["kf_0001"], "Home screen");
    const pack = packBudget({
      graph: { nodes: [node], edges: [] },
      keyframes: [keyframe],
      framesById: new Map([["frame_big", frame]]),
    });
    expect(pack.thumbnails).toHaveLength(1);
    expect(pack.thumbnails[0]).toMatchObject({ keyframeId: "kf_0001", eventId: "ev_001", width: 768, height: 432 });
    const decoded = decodeJpeg(pack.thumbnails[0].data);
    expect(decoded.width).toBe(768);
    expect(decoded.height).toBe(432);

    expect(pack.timeline).toHaveLength(1);
    expect(pack.timeline[0]).toMatchObject({
      id: "ev_001",
      caption: "Home screen",
      keyframeIds: ["kf_0001"],
      thumbnailKeyframeIds: ["kf_0001"],
    });
    expect(pack.detailBudget).toMatchObject({
      totalUnits: 8000,
      reservedUnits: 2000,
      spendableUnits: 6000,
      thumbnailUnits: 250,
    });
    expect(pack.detailBudget.timelineUnits).toBeGreaterThan(0);
    expect(pack.detailBudget.usedUnits).toBe(pack.detailBudget.timelineUnits + 250);
    expect(pack.detailBudget.remainingSpendableUnits).toBe(6000 - pack.detailBudget.usedUnits);
    expect(pack.detailBudget.remainingSpendableUnits).toBeGreaterThanOrEqual(0);
    expect(pack.notes.some((note) => note.includes("Only 1 keyframes"))).toBe(true);
    expect(pack.omittedEvents).toBe(0);
  });

  it("reduces the thumbnail count to fit the budget and rejects a budget too small for the minimum", () => {
    const input = fixture();
    const graph = { nodes: input.nodes, edges: [] };
    const reduced = packBudget(
      { graph, keyframes: input.keyframes, framesById: input.framesById },
      { totalUnits: 1600, detailReserveRatio: 0.25, thumbnailMaxPx: 80 },
    );
    expect(reduced.thumbnails).toHaveLength(3);
    expect(reduced.detailBudget).toMatchObject({
      totalUnits: 1600,
      reservedUnits: 400,
      spendableUnits: 1200,
      thumbnailUnits: 750,
    });
    expect(reduced.notes.some((note) => note.includes("reduced from 4 to 3"))).toBe(true);
    expect(reduced.detailBudget.usedUnits).toBeLessThanOrEqual(1200);

    expect(() =>
      packBudget(
        { graph, keyframes: input.keyframes, framesById: input.framesById },
        { totalUnits: 500, detailReserveRatio: 0.25 },
      ),
    ).toThrowError(/cannot fit/);
  });

  it("limits timeline entries and reports omitted events", () => {
    const input = fixture();
    const pack = packBudget(
      { graph: { nodes: input.nodes, edges: [] }, keyframes: input.keyframes, framesById: input.framesById },
      { maxTimelineEntries: 2, thumbnailCount: 3, thumbnailMaxPx: 80 },
    );
    expect(pack.timeline).toHaveLength(2);
    expect(pack.omittedEvents).toBe(2);
    expect(pack.eventsTotal).toBe(4);
    expect(pack.notes.some((note) => note.includes("omitted 2 events"))).toBe(true);
  });

  it("names the eviction limit honestly in the pack note", () => {
    const input = fixture();
    const base = { graph: { nodes: input.nodes, edges: [] }, keyframes: input.keyframes, framesById: input.framesById };
    const opts = { thumbnailCount: 3, thumbnailMaxPx: 80 };

    const countOnly = packBudget({ ...base, evictedFrames: 4, evictedFramesByBytes: 0 }, opts);
    expect(countOnly.notes.some((note) => note.includes("4 early frames evicted by frame count"))).toBe(true);

    const byteOnly = packBudget({ ...base, evictedFrames: 3, evictedFramesByBytes: 3 }, opts);
    expect(byteOnly.notes.some((note) => note.includes("3 early frames evicted by the retained-bytes budget"))).toBe(true);

    const mixed = packBudget({ ...base, evictedFrames: 5, evictedFramesByBytes: 2 }, opts);
    expect(
      mixed.notes.some((note) => note.includes("5 early frames evicted (2 by the retained-bytes budget, 3 by frame count)")),
    ).toBe(true);

    const none = packBudget(base, opts);
    expect(none.notes.some((note) => note.includes("evicted"))).toBe(false);
  });

  it("validates options and missing frames", () => {
    const input = fixture();
    const base = { graph: { nodes: input.nodes, edges: [] }, keyframes: input.keyframes, framesById: input.framesById };
    expect(() => packBudget(base, { selection: "bad" as "mmr" })).toThrowError(/mmr/);
    expect(() => packBudget(base, { minThumbnails: 5, maxThumbnails: 3 })).toThrowError(/minThumbnails/);
    expect(() => packBudget(base, { thumbnailCount: 2 })).toThrowError(/thumbnailCount/);
    expect(() => packBudget(base, { dppSigma: 0 })).toThrowError(/dppSigma/);
    expect(() =>
      packBudget(
        { graph: { nodes: input.nodes, edges: [] }, keyframes: input.keyframes, framesById: new Map() },
        {},
      ),
    ).toThrowError(/missing frame/);
  });
});
