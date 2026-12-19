import { describe, expect, it } from "vitest";
import type { EnrichedKeyframe } from "../src/enrichment.js";
import { segmentEpisodes, type VisionEvent } from "../src/episodes.js";
import { buildEventGraph } from "../src/graph.js";

function keyframe(
  id: string,
  tMs: number,
  caption: string,
  options: { ocrText?: string; packageName?: string } = {},
): EnrichedKeyframe {
  return {
    id,
    frameId: `frame_${id}`,
    tMs,
    width: 16,
    height: 9,
    reasons: ["visual_change"],
    fingerprint: { dHash: "0000000000000000", histogram: new Array<number>(32).fill(1 / 32) },
    ocr: { text: options.ocrText ?? "", engine: "test" },
    ocrText: options.ocrText ?? "",
    caption,
    captionEngine: "test",
    ...(options.packageName === undefined ? {} : { packageName: options.packageName }),
  };
}

function event(
  id: string,
  startMs: number,
  endMs: number,
  overrides: Partial<VisionEvent> = {},
): VisionEvent {
  const speech = overrides.speech ?? [];
  const a11y = overrides.a11y ?? [];
  const captions = overrides.captions ?? [];
  const text = overrides.text ?? [overrides.ocrText ?? "", ...captions, ...speech.map((s) => s.text)].join(" ").trim();
  return {
    id,
    startMs,
    endMs,
    kind: overrides.kind ?? "visual",
    keyframeIds: overrides.keyframeIds ?? [],
    captions,
    caption: overrides.caption ?? captions[0] ?? "",
    speech,
    a11y,
    ocrText: overrides.ocrText ?? "",
    text,
    ...(overrides.packageName === undefined ? {} : { packageName: overrides.packageName }),
  };
}

describe("episode segmentation", () => {
  it("merges nearby keyframes, speech, and accessibility events and splits on package changes", () => {
    const events = segmentEpisodes(
      {
        keyframes: [
          keyframe("kf_0001", 1000, "Settings", { packageName: "com.a" }),
          keyframe("kf_0002", 1200, "Network", { packageName: "com.b" }),
          keyframe("kf_0003", 9000, "Camera", { packageName: "com.a" }),
        ],
        speech: [
          { startMs: 800, endMs: 1600, text: "Open settings", source: "transcript" },
          { startMs: 8800, endMs: 9200, text: "Take a photo", source: "asr" },
        ],
        a11y: [{ tMs: 1050, kind: "click", detail: { x: 12, y: 34 } }],
      },
      { mergeGapMs: 500 },
    );
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      id: "ev_001",
      startMs: 800,
      endMs: 1600,
      kind: "mixed",
      caption: "Settings",
      keyframeIds: ["kf_0001"],
    });
    expect(events[0].speech.map((segment) => segment.text)).toEqual(["Open settings"]);
    expect(events[0].a11y).toHaveLength(1);
    expect(events[1]).toMatchObject({ id: "ev_002", kind: "visual", caption: "Network", keyframeIds: ["kf_0002"] });
    expect(events[2]).toMatchObject({ id: "ev_003", kind: "mixed", caption: "Camera", keyframeIds: ["kf_0003"] });
    expect(events[2].startMs).toBe(8800);
    expect(events[2].endMs).toBe(9200);
  });

  it("builds action and speech events with deterministic captions and ids", () => {
    const events = segmentEpisodes(
      {
        keyframes: [keyframe("kf_0001", 1000, "Settings")],
        speech: [],
        a11y: [{ tMs: 1000, kind: "click", detail: { x: 296, y: 493, button: 1 } }],
      },
      { mergeGapMs: 1500 },
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: "ev_001", kind: "visual", caption: "Settings" });

    const clickOnly = segmentEpisodes(
      { keyframes: [], speech: [], a11y: [{ tMs: 500, kind: "click", detail: { x: 296, y: 493 } }] },
      {},
    );
    expect(clickOnly[0]).toMatchObject({ kind: "action", caption: "Click at (296, 493)", startMs: 500, endMs: 500 });

    const speechOnly = segmentEpisodes(
      { keyframes: [], speech: [{ startMs: 100, endMs: 600, text: "hello there", source: "asr" }], a11y: [] },
      {},
    );
    expect(speechOnly[0]).toMatchObject({ kind: "speech", caption: "hello there", startMs: 100, endMs: 600 });
  });

  it("splits and merges speech across the gap threshold", () => {
    const merged = segmentEpisodes(
      {
        keyframes: [],
        speech: [
          { startMs: 1000, endMs: 1400, text: "one", source: "asr" },
          { startMs: 1500, endMs: 2000, text: "two", source: "asr" },
        ],
        a11y: [],
      },
      { mergeGapMs: 1500 },
    );
    expect(merged).toHaveLength(1);
    expect(merged[0].kind).toBe("speech");
    expect(merged[0].endMs).toBe(2000);
    expect(merged[0].caption).toBe("one / two");

    const split = segmentEpisodes(
      {
        keyframes: [],
        speech: [
          { startMs: 1000, endMs: 1400, text: "one", source: "asr" },
          { startMs: 2500, endMs: 3000, text: "two", source: "asr" },
        ],
        a11y: [],
      },
      { mergeGapMs: 500 },
    );
    expect(split).toHaveLength(2);
    expect(split.map((item) => item.id)).toEqual(["ev_001", "ev_002"]);
  });
});

describe("event graph", () => {
  it("creates next, sameApp, sameText, refersTo, and causedBy edges", () => {
    const events = [
      event("e1", 0, 500, {
        kind: "action",
        a11y: [{ tMs: 100, kind: "click" }],
        packageName: "com.app",
        caption: "Click",
        text: "",
      }),
      event("e2", 800, 900, {
        keyframeIds: ["kf_1"],
        packageName: "com.app",
        caption: "Open settings",
        text: "Open settings",
      }),
      event("e3", 2000, 3200, {
        kind: "speech",
        speech: [{ startMs: 2000, endMs: 3200, text: "Tap this button please", source: "asr" }],
        caption: "Tap this button please",
        text: "Tap this button please",
      }),
      event("e4", 4000, 4500, {
        keyframeIds: ["kf_2"],
        packageName: "com.app",
        caption: "Open settings",
        text: "Open settings",
      }),
      event("e5", 6000, 6500, {
        keyframeIds: ["kf_3"],
        packageName: "com.other",
        caption: "Camera",
        text: "Camera",
      }),
    ];
    const graph = buildEventGraph(events);
    expect(graph.nodes.map((node) => node.id)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
    const summary = graph.edges.map((edge) => `${edge.kind}:${edge.from}->${edge.to}`).sort();
    expect(summary).toEqual(
      [
        "causedBy:e2->e1",
        "next:e1->e2",
        "next:e2->e3",
        "next:e3->e4",
        "next:e4->e5",
        "refersTo:e3->e4",
        "sameApp:e1->e2",
        "sameApp:e2->e4",
        "sameText:e2->e4",
      ].sort(),
    );
    expect(graph.edges.every((edge) => edge.id.startsWith("edge_"))).toBe(true);
    expect(new Set(graph.edges.map((edge) => edge.id)).size).toBe(graph.edges.length);
    const sameText = graph.edges.find((edge) => edge.kind === "sameText");
    expect(sameText?.weight).toBe(1);
    expect(sameText?.reason).toContain("text similarity");
    expect(graph.edges.find((edge) => edge.kind === "causedBy")?.reason).toContain("click");
  });

  it("honors thresholds, windows, and the edge cap", () => {
    const events = [
      event("e1", 0, 100, { kind: "speech", caption: "Open settings", text: "Open settings" }),
      event("e2", 1000, 1100, { keyframeIds: ["kf_1"], caption: "Open settings now", text: "Open settings now" }),
    ];
    const loose = buildEventGraph(events, { sameTextThreshold: 0.6 });
    expect(loose.edges.some((edge) => edge.kind === "sameText")).toBe(true);
    const strict = buildEventGraph(events, { sameTextThreshold: 0.95 });
    expect(strict.edges.some((edge) => edge.kind === "sameText")).toBe(false);

    const farCaused = buildEventGraph(
      [
        event("a", 0, 100, { kind: "action", a11y: [{ tMs: 0, kind: "click" }] }),
        event("v", 5000, 5100, { keyframeIds: ["kf_1"] }),
      ],
      { causedByWindowMs: 1000 },
    );
    expect(farCaused.edges.some((edge) => edge.kind === "causedBy")).toBe(false);

    const sameTextEvents = [
      event("a", 0, 100, { keyframeIds: ["kf_1"], text: "Save dialog", caption: "Save dialog" }),
      event("b", 1000, 1100, { keyframeIds: ["kf_2"], text: "Save dialog", caption: "Save dialog" }),
    ];
    expect(() => buildEventGraph(sameTextEvents, { maxEdges: 1 })).toThrowError(/edges/);
    expect(buildEventGraph([])).toEqual({ nodes: [], edges: [] });
  });
});
