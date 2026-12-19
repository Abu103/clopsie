import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeArecBundle } from "../../src/pipeline.js";
import { FakeOcrProvider } from "../../src/providers.js";
import { jpegBytes } from "../helpers.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

interface SyntheticGolden {
  keyframeTimesMs: number[];
  droppedFrameTimesMs: number[];
  eventIds: string[];
  eventKinds: string[];
  eventCaptions: string[];
  edges: Array<{ kind: string; from: string; to: string }>;
  selection: string;
  thumbnailKeyframes: string[];
  thumbnailTimesMs: number[];
  thumbnailDimensions: Array<{ width: number; height: number }>;
  detailBudget: { totalUnits: number; reservedUnits: number; spendableUnits: number; thumbnailUnits: number };
}

async function loadGolden(): Promise<SyntheticGolden> {
  const raw = await readFile(new URL("../fixtures/golden/synthetic-arec.json", import.meta.url), "utf8");
  return JSON.parse(raw) as SyntheticGolden;
}

async function buildBundle(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clopsie-vision-golden-"));
  tempDirs.push(dir);
  await mkdir(join(dir, "frames"), { recursive: true });
  const moments = [
    { t: 0, caption: "Home screen", color: [0, 0, 0] as const },
    { t: 800, caption: "Home screen", color: [0, 0, 0] as const },
    { t: 4600, caption: "Settings", color: [255, 0, 0] as const },
    { t: 5600, caption: "Wi-Fi", color: [255, 255, 255] as const },
    { t: 8000, caption: "Wi-Fi list", color: [128, 128, 128] as const },
    { t: 12000, caption: "Notifications", color: [0, 0, 255] as const },
  ];
  const keyMoments = [];
  for (const moment of moments) {
    const fileName = `frames/${String(moment.t).padStart(12, "0")}.jpg`;
    await writeFile(
      join(dir, "frames", `${String(moment.t).padStart(12, "0")}.jpg`),
      jpegBytes(320, 180, moment.color[0], moment.color[1], moment.color[2], 85),
    );
    keyMoments.push({
      t_ms: moment.t,
      frame_at_ms: moment.t,
      caption: moment.caption,
      frame_url: fileName,
      x: 0.5,
      y: 0.5,
      source: "click",
    });
  }
  await writeFile(
    join(dir, "transcript.json"),
    JSON.stringify({
      through_ms: 14000,
      engine: "golden-test",
      segments: [
        { start_ms: 2600, end_ms: 3800, text: "this button is broken" },
        { start_ms: 6000, end_ms: 7000, text: "this button is broken" },
      ],
      gaps: [],
    }),
  );
  await writeFile(
    join(dir, "recording.cursor.json"),
    JSON.stringify({
      version: 1,
      capture: { x: 0, y: 0, width: 1280, height: 720, output_width: 1280, output_height: 720 },
      events: [],
    }),
  );
  await writeFile(
    join(dir, "metadata.json"),
    JSON.stringify({
      recording_id: "synth-001",
      duration_ms: 14000,
      capture: { width: 1280, height: 720 },
      title: "Synthetic session",
    }),
  );
  const arec = [
    "<!-- arec",
    "spec_version: 1.4",
    "profile: recording",
    "-->",
    "",
    "# Synthetic session",
    "",
    "## Metadata",
    "- Status: Complete",
    "- Recording id: synth-001",
    "- Created: 2026-12-19T00:00:00.000Z",
    "- Duration: 14000 ms (00:00:14.000)",
    "- Source: screen capture",
    "- Transcript: full segments in [transcript.json](transcript.json)",
    "- Interaction sidecar: [recording.cursor.json](recording.cursor.json)",
    "- Recording metadata: [metadata.json](metadata.json)",
    "- Compiler: test 1.0",
    "",
    "## Capture gaps",
    "- No audio track.",
    "",
    "## Key moments",
    "```json",
    JSON.stringify(keyMoments, null, 2),
    "```",
    "",
    "## Interactions",
    "```json",
    JSON.stringify([
      { time_ms: 1500, x: 100, y: 100, button: 1 },
      { time_ms: 4200, x: 200, y: 200, button: 1 },
    ]),
    "```",
    "",
    "## Transcript",
    "Full segments in transcript.json.",
    "",
  ].join("\n");
  await writeFile(join(dir, "recording.arec"), arec);
  return join(dir, "recording.arec");
}

describe("golden: synthetic AREC bundle", () => {
  it("runs the full offline pipeline and matches the checked-in golden summary", async () => {
    const golden = await loadGolden();
    const arecPath = await buildBundle();
    const ocr = new FakeOcrProvider({
      arec_frame_0001: "Home",
      arec_frame_0002: "Home",
      arec_frame_0003: "Settings",
      arec_frame_0004: "Wi-Fi",
      arec_frame_0005: "Wi-Fi list",
      arec_frame_0006: "Notifications",
    });
    const result = await analyzeArecBundle(arecPath, {
      pipeline: {
        ocrProvider: ocr,
        forceKeyMoments: false,
        gate: { minKeyframeIntervalMs: 500, periodicAnchorMs: 4000, ocrSimilarityThreshold: 0.85 },
        episodeGapMs: 300,
        graph: { causedByWindowMs: 1000 },
        packer: { selection: "mmr", minThumbnails: 3, maxThumbnails: 6 },
      },
    });
    const keptFrameIds = new Set(result.keyframes.map((keyframe) => keyframe.frameId));
    const summary = {
      keyframeTimesMs: result.keyframes.map((keyframe) => keyframe.tMs),
      droppedFrameTimesMs: result.frames
        .filter((frame) => !keptFrameIds.has(frame.id))
        .map((frame) => frame.tMs),
      eventIds: result.graph.nodes.map((event) => event.id),
      eventKinds: result.graph.nodes.map((event) => event.kind),
      eventCaptions: result.graph.nodes.map((event) => event.caption),
      edges: result.graph.edges.map((edge) => ({ kind: edge.kind, from: edge.from, to: edge.to })),
      selection: result.pack.selection,
      thumbnailKeyframes: result.pack.thumbnails.map((thumbnail) => thumbnail.keyframeId),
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
    const key = (edge: { kind: string; from: string; to: string }): string => `${edge.kind}:${edge.from}->${edge.to}`;
    const normalized = { ...summary, edges: summary.edges.map(key).sort() };
    const expected = { ...golden, edges: golden.edges.map(key).sort() };
    expect(normalized).toEqual(expected);

    expect(result.metadata.recordingId).toBe("synth-001");
    expect(result.speech.transcriptSource).toBe("transcript");
    expect(result.speech.transcript).toHaveLength(2);
    expect(result.enriched.map((keyframe) => keyframe.caption)).toEqual([
      "Home",
      "Settings",
      "Wi-Fi",
      "Wi-Fi list",
      "Notifications",
    ]);
    expect(ocr.calls).toEqual([
      "arec_frame_0001",
      "arec_frame_0002",
      "arec_frame_0003",
      "arec_frame_0004",
      "arec_frame_0005",
      "arec_frame_0006",
    ]);
    expect(result.pack.timeline).toHaveLength(9);
    expect(result.pack.omittedEvents).toBe(0);
    expect(result.pack.detailBudget.usedUnits).toBe(
      result.pack.detailBudget.timelineUnits + result.pack.detailBudget.thumbnailUnits,
    );
    expect(result.pack.detailBudget.usedUnits).toBeLessThanOrEqual(6000);
    expect(result.pack.thumbnails.every((thumbnail) => thumbnail.bytes > 0)).toBe(true);
  });
});
