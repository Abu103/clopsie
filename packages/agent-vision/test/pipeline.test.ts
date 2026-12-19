import { describe, expect, it } from "vitest";
import { VisionError } from "../src/errors.js";
import { FakeAsrProvider, FakeOcrProvider } from "../src/providers.js";
import { analyzeArecBundle, runVisionPipeline } from "../src/pipeline.js";
import { fileURLToPath } from "node:url";
import type { IngestData } from "../src/types.js";
import { solidFrame, toneChunk } from "./helpers.js";

const sampleArec = fileURLToPath(new URL("../../../docs/examples/sample/recording.arec", import.meta.url));

function liveIngest(): IngestData {
  return {
    metadata: {
      source: "live",
      captureGaps: [],
      audioAvailable: true,
      durationMs: 5000,
      captureWidth: 64,
      captureHeight: 48,
    },
    frames: [
      solidFrame("f1", 0, [0, 0, 0]),
      solidFrame("f2", 1000, [0, 0, 0]),
      solidFrame("f3", 2000, [255, 255, 255]),
      solidFrame("f4", 3000, [255, 0, 0]),
      solidFrame("f5", 5000, [0, 0, 255]),
    ],
    audio: [toneChunk(0, 500), toneChunk(1000, 500)],
    a11y: [{ tMs: 2900, kind: "click", packageName: "com.demo", detail: { x: 10, y: 20 } }],
    transcript: [],
    transcriptGaps: [],
  };
}

describe("vision pipeline orchestration", () => {
  it("runs gate, enrichment, episodes, graph, and budget packing on live ingest data", async () => {
    const result = await runVisionPipeline(liveIngest(), {
      gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
      ocrProvider: new FakeOcrProvider({ f1: "Home", f2: "Home", f3: "Settings", f4: "Camera", f5: "Home" }),
      asrProvider: new FakeAsrProvider({
        segments: [
          { startMs: 2050, endMs: 2600, text: "Tap this button" },
          { startMs: 3100, endMs: 3400, text: "Tap this button" },
        ],
      }),
      packer: { selection: "dpp", thumbnailCount: 3, minThumbnails: 3, maxThumbnails: 6 },
    });
    expect(result.metadata.source).toBe("live");
    expect(result.ingest).toMatchObject({
      frameCount: 5,
      audioChunkCount: 2,
      audioMs: 1000,
      a11yCount: 1,
      transcriptCount: 0,
    });
    expect(result.gate).toMatchObject({ considered: 5, keyframes: 4, droppedDuplicates: 1 });
    expect(result.keyframes.map((kf) => kf.frameId)).toEqual(["f1", "f3", "f4", "f5"]);
    expect(result.enriched.map((kf) => kf.caption)).toEqual(["Home", "Settings", "Camera", "Home"]);
    expect(result.enriched.map((kf) => kf.ocrText)).toEqual(["Home", "Settings", "Camera", "Home"]);
    expect(result.speech.transcriptSource).toBe("asr");
    expect(result.speech.transcript).toHaveLength(2);
    expect(result.speech.vadSegments.length).toBeGreaterThan(0);
    expect(result.graph.nodes.map((node) => node.kind)).toEqual(["visual", "mixed", "mixed", "visual"]);
    expect(result.events).toEqual(result.graph.nodes);
    expect(result.graph.edges.some((edge) => edge.kind === "sameText")).toBe(true);
    expect(result.graph.edges.some((edge) => edge.kind === "refersTo")).toBe(true);
    expect(result.pack.selection).toBe("dpp");
    expect(result.pack.thumbnails).toHaveLength(3);
    expect(result.pack.timeline).toHaveLength(4);
    expect(result.pack.detailBudget).toMatchObject({
      totalUnits: 8000,
      reservedUnits: 2000,
      spendableUnits: 6000,
      thumbnailUnits: 750,
    });
    expect(result.pack.detailBudget.usedUnits).toBe(
      result.pack.detailBudget.timelineUnits + result.pack.detailBudget.thumbnailUnits,
    );
    expect(result.pack.detailBudget.usedUnits).toBeLessThanOrEqual(6000);
    expect(result.frames).toHaveLength(5);
    expect(result.audio).toHaveLength(2);
  });

  it("supports OCR only on keyframes and reports provider failures", async () => {
    const ocr = new FakeOcrProvider({ f3: "Settings", f4: "Camera", f5: "Home" });
    const result = await runVisionPipeline(liveIngest(), {
      gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
      ocrEveryFrame: false,
      ocrProvider: ocr,
      packer: { minThumbnails: 1, maxThumbnails: 3 },
    });
    expect(result.speech.transcriptSource).toBe("none");
    expect(ocr.calls).toEqual(["f1", "f3", "f4", "f5"]);
    expect(result.enriched.map((kf) => kf.ocrText)).toEqual(["", "Settings", "Camera", "Home"]);

    await expect(
      runVisionPipeline(liveIngest(), {
        gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
        ocrProvider: new FakeOcrProvider(() => {
          throw new Error("boom");
        }),
      }),
    ).rejects.toMatchObject({ code: "provider_error" });
    await expect(runVisionPipeline(null as unknown as IngestData)).rejects.toBeInstanceOf(VisionError);
  });

  it("analyzes an AREC bundle with the offline pipeline", async () => {
    const result = await analyzeArecBundle(sampleArec, {
      pipeline: { packer: { selection: "mmr" } },
    });
    expect(result.metadata.source).toBe("arec");
    expect(result.keyframes).toHaveLength(2);
    expect(result.enriched.map((kf) => kf.caption)).toEqual([
      "Clicks here (no narration at this moment)",
      "Clicks here (no narration at this moment)",
    ]);
    expect(result.speech.transcriptSource).toBe("none");
    expect(result.graph.nodes).toHaveLength(5);
    expect(result.pack.thumbnails).toHaveLength(2);
    expect(result.pack.thumbnails.every((thumbnail) => thumbnail.width === 768 && thumbnail.height === 432)).toBe(true);
    expect(result.pack.detailBudget).toMatchObject({ reservedUnits: 2000, spendableUnits: 6000, thumbnailUnits: 500 });
  });
});
