import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { decodeJpeg } from "../../src/image.js";
import { analyzeArecBundle } from "../../src/pipeline.js";

const SAMPLE_AREC = fileURLToPath(new URL("../../../../docs/examples/sample/recording.arec", import.meta.url));
const GOLDEN = fileURLToPath(new URL("../fixtures/golden/arec-sample.json", import.meta.url));

interface SampleGolden {
  specVersion: string;
  profile: string;
  status: string;
  durationMs: number;
  recordingId: string;
  title: string;
  captureWidth: number;
  captureHeight: number;
  captureGapCount: number;
  frameCount: number;
  frameTimesMs: number[];
  frameDimensions: Array<{ width: number; height: number }>;
  clickCount: number;
  clickTimesMs: number[];
  keyframeTimesMs: number[];
  keyframeCaptions: string[];
  eventCount: number;
  eventKinds: string[];
  eventCaptions: string[];
  sameTextEdges: string[][];
  selection: string;
  thumbnailTimesMs: number[];
  thumbnailDimensions: Array<{ width: number; height: number }>;
  detailBudget: { totalUnits: number; reservedUnits: number; spendableUnits: number; thumbnailUnits: number };
}

describe("golden: shipped AREC walkthrough sample", () => {
  it("matches the checked-in golden summary and budget invariants", async () => {
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as SampleGolden;
    const result = await analyzeArecBundle(SAMPLE_AREC);
    const clicks = result.graph.nodes.flatMap((event) => event.a11y).map((event) => event.tMs).sort((a, b) => a - b);
    const actual = {
      specVersion: result.metadata.specVersion,
      profile: result.metadata.profile,
      status: result.metadata.status,
      durationMs: result.metadata.durationMs,
      recordingId: result.metadata.recordingId,
      title: result.metadata.title,
      captureWidth: result.metadata.captureWidth,
      captureHeight: result.metadata.captureHeight,
      captureGapCount: result.metadata.captureGaps.length,
      frameCount: result.ingest.frameCount,
      frameTimesMs: result.frames.map((frame) => frame.tMs),
      frameDimensions: result.frames.map((frame) => ({ width: frame.width, height: frame.height })),
      clickCount: result.ingest.a11yCount,
      clickTimesMs: clicks,
      keyframeTimesMs: result.enriched.map((keyframe) => keyframe.tMs),
      keyframeCaptions: result.enriched.map((keyframe) => keyframe.caption),
      eventCount: result.graph.nodes.length,
      eventKinds: result.graph.nodes.map((event) => event.kind),
      eventCaptions: result.graph.nodes.map((event) => event.caption),
      sameTextEdges: result.graph.edges
        .filter((edge) => edge.kind === "sameText")
        .map((edge) => [edge.from, edge.to]),
      selection: result.pack.selection,
      thumbnailTimesMs: result.pack.thumbnails.map((thumbnail) => thumbnail.tMs),
      thumbnailDimensions: result.pack.thumbnails.map((thumbnail) => ({
        width: thumbnail.width,
        height: thumbnail.height,
      })),
      detailBudget: {
        totalUnits: result.pack.detailBudget.totalUnits,
        reservedUnits: result.pack.detailBudget.reservedUnits,
        spendableUnits: result.pack.detailBudget.spendableUnits,
        thumbnailUnits: result.pack.detailBudget.thumbnailUnits,
      },
    };
    expect(actual).toEqual(golden);

    const budget = result.pack.detailBudget;
    expect(budget.usedUnits).toBe(budget.timelineUnits + budget.thumbnailUnits);
    expect(budget.usedUnits).toBeLessThanOrEqual(budget.spendableUnits);
    expect(budget.remainingSpendableUnits).toBe(budget.spendableUnits - budget.usedUnits);
    expect(budget.reservedUnits).toBe(2000);
    for (const thumbnail of result.pack.thumbnails) {
      expect(thumbnail.mimeType).toBe("image/jpeg");
      expect(thumbnail.bytes).toBeGreaterThan(100);
      expect(thumbnail.sha256).toMatch(/^[0-9a-f]{64}$/);
      const decoded = decodeJpeg(thumbnail.data);
      expect(decoded.width).toBe(768);
      expect(decoded.height).toBe(432);
    }
  });
});
