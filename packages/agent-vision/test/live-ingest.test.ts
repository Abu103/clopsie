import { describe, expect, it } from "vitest";
import { buildAdapterContext } from "../src/adapters.js";
import { pcm16FromBase64, pcm16ToBytesLE, pcm16ToBase64 } from "../src/audio.js";
import { VisionError } from "../src/errors.js";
import {
  DEFAULT_RETAINED_BYTES,
  MAX_ADAPTER_FRAMES,
  MAX_FRAMES,
  MAX_RETAINED_BYTES,
  MAX_TOTAL_FRAME_BYTES,
} from "../src/limits.js";
import { LiveIngest } from "../src/live-ingest.js";
import { LiveVisionSession } from "../src/pipeline.js";
import { FakeAsrProvider, FakeOcrProvider } from "../src/providers.js";
import { jpegBytes, toneChunk, tonePcm } from "./helpers.js";

function jpegBase64(color: [number, number, number], width = 16, height = 16): string {
  return Buffer.from(jpegBytes(width, height, color[0], color[1], color[2])).toString("base64");
}

function screenshot(seq: number, timestamp: number, data: string, width = 16, height = 16): Record<string, unknown> {
  return { type: "screenshot", seq, timestamp, format: "jpeg", width, height, data };
}

function snapshot(seq: number, timestamp: number, nodes: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "snapshot",
    seq,
    timestamp,
    package: "com.demo",
    screen: { width: 1080, height: 2400 },
    nodes,
    ...extra,
  };
}

const NODE_SETTINGS = {
  ref: "n1",
  role: "text",
  flags: [],
  bounds: [0, 0, 500, 100],
  text: "Settings",
};

describe("live ingest from Agent Bridge messages", () => {
  it("normalizes snapshot text, diffs, events, screenshot frames, audio, and transcript", () => {
    const ingest = new LiveIngest({ originTimestampMs: 1_000 });
    const first = ingest.pushBridgeMessage(snapshot(1, 1_000, [NODE_SETTINGS]));
    expect(first).toMatchObject({ kind: "snapshot", tMs: 0, seq: 1, textChanged: true });

    const duplicate = ingest.pushBridgeMessage(
      snapshot(2, 1_500, [NODE_SETTINGS]),
    );
    expect(duplicate).toMatchObject({ kind: "snapshot", tMs: 500, seq: 2, textChanged: false });

    const diff = ingest.pushBridgeMessage(
      snapshot(3, 2_000, [{ ref: "n2", role: "button", flags: ["clickable"], bounds: [0, 100, 200, 200], text: "Done" }], {
        diff: { baseSeq: 2, removed: ["n1"] },
      }),
    );
    expect(diff).toMatchObject({ kind: "snapshot", tMs: 1_000, seq: 3, textChanged: true });

    const eventPush = ingest.pushBridgeMessage({
      type: "event",
      seq: 4,
      timestamp: 2_500,
      event: "window",
      package: "com.demo",
      detail: { text: "Opened dialog" },
    });
    expect(eventPush).toEqual({ kind: "event", tMs: 1_500, seq: 4 });

    const shot = ingest.pushBridgeMessage(screenshot(5, 3_000, jpegBase64([255, 0, 0])));
    expect(shot).toMatchObject({ kind: "screenshot", tMs: 2_000, seq: 5, frameId: "live_0001" });

    const pcm = tonePcm(100, 6000);
    ingest.pushAudio(pcm, { tMs: 250 });
    ingest.pushAudio(pcm16ToBytesLE(tonePcm(50, 6000)), { tMs: 500 });
    ingest.pushTranscriptSegment({ startMs: 100, endMs: 400, text: "hello there" });

    const data = ingest.toIngestData();
    expect(data.metadata.source).toBe("live");
    expect(data.metadata.captureWidth).toBe(1080);
    expect(data.metadata.captureHeight).toBe(2400);
    expect(data.metadata.audioAvailable).toBe(true);
    expect(data.a11y).toHaveLength(3);
    expect(data.a11y[0]).toMatchObject({ tMs: 0, kind: "snapshot", packageName: "com.demo", text: "Settings" });
    expect(data.a11y[1]).toMatchObject({ tMs: 1_000, kind: "snapshot.diff", text: "Done" });
    expect(data.a11y[2]).toMatchObject({ tMs: 1_500, kind: "window", text: "Opened dialog" });
    expect(data.frames).toHaveLength(1);
    expect(data.frames[0]).toMatchObject({
      id: "live_0001",
      tMs: 2_000,
      width: 16,
      height: 16,
      source: "bridge",
      packageName: "com.demo",
    });
    expect(data.frames[0].rgba.byteLength).toBe(16 * 16 * 4);
    expect(data.frames[0].encodedJpeg?.byteLength).toBeGreaterThan(20);
    expect(data.audio).toHaveLength(2);
    expect(data.audio[0].tMs).toBe(250);
    expect(data.audio[0].pcm.length).toBe(1600);
    expect(data.audio[0].sampleRate).toBe(16000);
    expect(data.audio[1].tMs).toBe(500);
    expect(data.transcript).toEqual([
      { startMs: 100, endMs: 400, text: "hello there", source: "transcript" },
    ]);
    expect(data.metadata.durationMs).toBeGreaterThanOrEqual(2_000);
    expect(ingest.counts()).toMatchObject({ frames: 1, audioChunks: 2, a11y: 3, transcript: 1 });

    ingest.reset();
    expect(ingest.counts()).toEqual({
      frames: 0,
      evictedFrames: 0,
      evictedFramesByBytes: 0,
      retainedBytes: 0,
      audioChunks: 0,
      audioMs: 0,
      a11y: 0,
      transcript: 0,
    });
  });

  it("validates bridge messages, snapshots, screenshots, and audio", () => {
    const ingest = new LiveIngest({ maxSnapshotNodes: 2, maxScreenshotBytes: 5000 });
    expect(ingest.pushBridgeMessage({ type: "ping", nonce: "x" })).toEqual({ kind: "ignored" });
    expect(() => ingest.pushBridgeMessage({ type: "bogus" })).toThrow(VisionError);
    expect(() => ingest.pushBridgeMessage({ type: "snapshot", seq: -1, timestamp: 0, package: "p", screen: { width: 1, height: 1 }, nodes: [] })).toThrow(VisionError);
    expect(() =>
      ingest.pushBridgeMessage(snapshot(1, 0, [NODE_SETTINGS, { ...NODE_SETTINGS, ref: "n2" }, { ...NODE_SETTINGS, ref: "n3" }])),
    ).toThrowError(/nodes/);
    expect(() => ingest.pushBridgeMessage(snapshot(1, 0, [NODE_SETTINGS], { diff: { baseSeq: 0, removed: [] } }))).toThrowError(/base snapshot/);
    ingest.pushBridgeMessage(snapshot(1, 0, [NODE_SETTINGS]));
    expect(() => ingest.pushBridgeMessage(snapshot(2, 100, [NODE_SETTINGS], { diff: { baseSeq: 9, removed: [] } }))).toThrowError(/baseSeq/);

    expect(() => ingest.pushBridgeMessage(screenshot(3, 100, "not-base64!!"))).toThrowError(/base64/);
    expect(() => ingest.pushBridgeMessage(screenshot(3, 100, jpegBase64([0, 0, 0]), 8, 8))).toThrowError(/dimensions/);
    expect(() => new LiveIngest({ maxScreenshotBytes: 500 }).pushBridgeMessage(screenshot(3, 100, Buffer.alloc(800).toString("base64")))).toThrowError(/specified|exceeds|limit/);
    expect(() => ingest.pushAudio(tonePcm(10), { sampleRate: 8000 })).toThrowError(/16 kHz/);
    expect(() => ingest.pushAudio(new Uint8Array([1]), { tMs: 0 })).toThrowError(/even/);
    expect(() => ingest.pushTranscriptSegment({ startMs: 10, endMs: 5, text: "bad" })).toThrowError(/timestamps/);
  });

  it("accepts decoded frames and orders output deterministically", () => {
    const ingest = new LiveIngest();
    const rgba = new Uint8Array(8 * 8 * 4).fill(120);
    const frame = ingest.pushDecodedFrame({ tMs: 500, width: 8, height: 8, rgba, packageName: "com.x" });
    expect(frame).toMatchObject({ id: "live_0001", tMs: 500, source: "live", packageName: "com.x" });
    expect(() => ingest.pushDecodedFrame({ tMs: 100, width: 8, height: 8, rgba: new Uint8Array(4) })).toThrowError(/RGBA/);
    expect(() => ingest.pushDecodedFrame({ tMs: -5, width: 8, height: 8, rgba })).toThrowError(/tMs/);
  });

  it("flushes a live session through the full pipeline with audio ASR", async () => {
    const session = new LiveVisionSession({
      ingest: { originTimestampMs: 10_000 },
      pipeline: {
        ocrProvider: new FakeOcrProvider({ live_0001: "Settings", live_0002: "Wi-Fi" }),
        asrProvider: new FakeAsrProvider({
          segments: [{ startMs: 200, endMs: 900, text: "turn on this toggle" }],
        }),
        gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
        packer: { selection: "mmc" as "mmr" },
      },
    });
    const bad = new LiveVisionSession();
    expect(() => bad.pushBridgeMessage({ type: "event", seq: 1, timestamp: 0, event: "x", package: "p", detail: "x".repeat(10_000) })).toThrow(VisionError);

    session.pushBridgeMessage(snapshot(1, 10_000, [NODE_SETTINGS]));
    session.pushBridgeMessage(screenshot(2, 10_000, jpegBase64([0, 0, 0])));
    session.pushBridgeMessage({
      type: "event",
      seq: 3,
      timestamp: 10_700,
      event: "click",
      package: "com.demo",
      detail: { text: "Open Wi-Fi" },
    });
    session.pushBridgeMessage(screenshot(4, 11_000, jpegBase64([255, 255, 255])));
    session.pushAudio(tonePcm(1000, 8000), { tMs: 0 });
    expect(session.counts()).toMatchObject({ frames: 2, audioChunks: 1 });

    await expect(session.flush()).rejects.toThrowError(VisionError);
    session.reset();
    expect(session.counts().frames).toBe(0);

    const ok = new LiveVisionSession({
      ingest: { originTimestampMs: 10_000 },
      pipeline: {
        ocrProvider: new FakeOcrProvider({ live_0001: "Settings", live_0002: "Wi-Fi" }),
        asrProvider: new FakeAsrProvider({
          segments: [{ startMs: 200, endMs: 900, text: "turn on this toggle" }],
        }),
        gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
        packer: { selection: "mmr", minThumbnails: 1, maxThumbnails: 3 },
      },
    });
    ok.pushBridgeMessage(snapshot(1, 10_000, [NODE_SETTINGS]));
    ok.pushBridgeMessage(screenshot(2, 10_000, jpegBase64([0, 0, 0])));
    ok.pushBridgeMessage({
      type: "event",
      seq: 3,
      timestamp: 10_700,
      event: "click",
      package: "com.demo",
      detail: { text: "Open Wi-Fi" },
    });
    ok.pushBridgeMessage(screenshot(4, 11_000, jpegBase64([255, 255, 255])));
    ok.pushAudio(tonePcm(1000, 8000), { tMs: 0 });
    const result = await ok.flush();
    expect(result.ingest.frameCount).toBe(2);
    expect(result.keyframes).toHaveLength(2);
    expect(result.speech.transcriptSource).toBe("asr");
    expect(result.speech.transcript[0]).toMatchObject({ startMs: 200, endMs: 900, text: "turn on this toggle", source: "asr" });
    expect(result.speech.vadSegments.length).toBeGreaterThan(0);
    expect(result.graph.nodes.some((event) => event.kind === "mixed" || event.kind === "speech")).toBe(true);
    expect(result.pack.thumbnails).toHaveLength(2);
    expect(result.pack.detailBudget.reservedUnits).toBe(2000);
  });
});

function solidRgba(width: number, height: number, value: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = value;
    rgba[i + 1] = value;
    rgba[i + 2] = value;
    rgba[i + 3] = 255;
  }
  return rgba;
}

describe("live frame retention", () => {
  it("never throws under sustained overflow in rolling mode and counts evictions", () => {
    const ingest = new LiveIngest({ maxFrames: 3 });
    const rgba = solidRgba(8, 8, 7);
    for (let i = 0; i < 120; i += 1) {
      expect(() => ingest.pushDecodedFrame({ tMs: i, width: 8, height: 8, rgba })).not.toThrow();
    }
    expect(ingest.counts()).toMatchObject({ frames: 3, evictedFrames: 117 });
    const data = ingest.toIngestData();
    expect(data.frames.map((frame) => frame.id)).toEqual(["live_0118", "live_0119", "live_0120"]);
    expect(data.metadata.evictedFrames).toBe(117);

    ingest.reset();
    expect(ingest.counts()).toEqual({
      frames: 0,
      evictedFrames: 0,
      evictedFramesByBytes: 0,
      retainedBytes: 0,
      audioChunks: 0,
      audioMs: 0,
      a11y: 0,
      transcript: 0,
    });
  });

  it("counts evictions for bridge screenshots in rolling mode", () => {
    const ingest = new LiveIngest({ maxFrames: 2 });
    ingest.pushBridgeMessage(screenshot(1, 0, jpegBase64([0, 0, 0])));
    ingest.pushBridgeMessage(screenshot(2, 1, jpegBase64([255, 255, 255])));
    const third = ingest.pushBridgeMessage(screenshot(3, 2, jpegBase64([128, 128, 128])));
    expect(third).toMatchObject({ kind: "screenshot", frameId: "live_0003" });
    expect(ingest.counts()).toMatchObject({ frames: 2, evictedFrames: 1 });
    expect(ingest.toIngestData().frames.map((frame) => frame.id)).toEqual(["live_0002", "live_0003"]);
  });

  it("keeps the hard cap in strict mode for both push paths", () => {
    const ingest = new LiveIngest({ maxFrames: 2, frameRetention: "strict" });
    const rgba = solidRgba(4, 4, 9);
    ingest.pushDecodedFrame({ tMs: 1, width: 4, height: 4, rgba });
    ingest.pushDecodedFrame({ tMs: 2, width: 4, height: 4, rgba });
    expect(() => ingest.pushDecodedFrame({ tMs: 3, width: 4, height: 4, rgba })).toThrowError(/exceeds 2 frames/);
    expect(ingest.counts()).toMatchObject({ frames: 2, evictedFrames: 0 });

    const bridge = new LiveIngest({ maxFrames: 1, frameRetention: "strict" });
    bridge.pushBridgeMessage(screenshot(1, 0, jpegBase64([0, 0, 0])));
    expect(() => bridge.pushBridgeMessage(screenshot(2, 1, jpegBase64([255, 255, 255])))).toThrowError(
      /exceeds 1 frames/,
    );
    expect(bridge.counts()).toMatchObject({ frames: 1, evictedFrames: 0 });
  });

  it("rejects an unknown retention mode", () => {
    expect(() => new LiveIngest({ frameRetention: "bogus" as never })).toThrowError(/frameRetention/);
  });

  it("leaves no episode or event reference pointing at an evicted frame", async () => {
    const session = new LiveVisionSession({
      ingest: { maxFrames: 4, originTimestampMs: 0 },
      pipeline: {
        gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
        packer: { minThumbnails: 1, maxThumbnails: 3 },
      },
    });
    session.pushBridgeMessage(snapshot(1, 0, [NODE_SETTINGS]));
    for (let i = 0; i < 8; i += 1) {
      session.pushDecodedFrame({
        tMs: 100 + i * 100,
        width: 8,
        height: 8,
        rgba: solidRgba(8, 8, 20 + i * 20),
        packageName: "com.demo",
      });
    }
    session.pushBridgeMessage({
      type: "event",
      seq: 9,
      timestamp: 900,
      event: "window",
      package: "com.demo",
      detail: { text: "Opened settings" },
    });

    const result = await session.flush();
    expect(result.ingest.evictedFrames).toBe(4);
    expect(result.metadata.evictedFrames).toBe(4);
    expect(result.frames.map((frame) => frame.id)).toEqual(["live_0005", "live_0006", "live_0007", "live_0008"]);

    const frameIds = new Set(result.frames.map((frame) => frame.id));
    for (const keyframe of result.keyframes) expect(frameIds.has(keyframe.frameId)).toBe(true);
    for (const keyframe of result.enriched) expect(frameIds.has(keyframe.frameId)).toBe(true);
    const keyframeIds = new Set(result.keyframes.map((keyframe) => keyframe.id));
    for (const event of result.events) {
      for (const id of event.keyframeIds) expect(keyframeIds.has(id)).toBe(true);
    }
    for (const node of result.graph.nodes) {
      for (const id of node.keyframeIds) expect(keyframeIds.has(id)).toBe(true);
    }
    const nodeIds = new Set(result.graph.nodes.map((node) => node.id));
    for (const edge of result.graph.edges) {
      expect(nodeIds.has(edge.from)).toBe(true);
      expect(nodeIds.has(edge.to)).toBe(true);
    }
    for (const entry of result.pack.timeline) {
      for (const id of entry.keyframeIds) expect(keyframeIds.has(id)).toBe(true);
      for (const id of entry.thumbnailKeyframeIds) expect(keyframeIds.has(id)).toBe(true);
    }
    for (const thumbnail of result.pack.thumbnails) expect(keyframeIds.has(thumbnail.keyframeId)).toBe(true);
    expect(result.pack.notes.some((note) => note.includes("4 early frames evicted"))).toBe(true);
    expect(buildAdapterContext(result).keyframes).toHaveLength(result.enriched.length);
  });

  it("evicts oldest frames by the byte budget while each frame is individually valid", () => {
    // 8x8 RGBA = 256 bytes per frame. The budget fits exactly 3 frames (768
    // bytes), while maxFrames stays far above the count, so only the byte
    // budget can evict. Every frame is individually valid; together they are
    // over budget, which is the memory-exhaustion case this budget exists for.
    const ingest = new LiveIngest({ maxFrames: 100, maxRetainedBytes: 768 });
    const rgba = solidRgba(8, 8, 40);
    for (let i = 0; i < 10; i += 1) {
      expect(() => ingest.pushDecodedFrame({ tMs: i, width: 8, height: 8, rgba })).not.toThrow();
    }
    const counts = ingest.counts();
    expect(counts.frames).toBe(3);
    expect(counts.retainedBytes).toBe(768);
    expect(counts.evictedFrames).toBe(7);
    expect(counts.evictedFramesByBytes).toBe(7);
    expect(ingest.toIngestData().frames.map((frame) => frame.id)).toEqual([
      "live_0008",
      "live_0009",
      "live_0010",
    ]);
    expect(ingest.toIngestData().metadata.evictedFramesByBytes).toBe(7);
  });

  it("evicts by frame count when the byte budget has headroom", () => {
    const ingest = new LiveIngest({ maxFrames: 3, maxRetainedBytes: 1024 * 1024 });
    const rgba = solidRgba(8, 8, 40);
    for (let i = 0; i < 5; i += 1) {
      ingest.pushDecodedFrame({ tMs: i, width: 8, height: 8, rgba });
    }
    const counts = ingest.counts();
    expect(counts.frames).toBe(3);
    expect(counts.evictedFrames).toBe(2);
    expect(counts.evictedFramesByBytes).toBe(0);
    expect(counts.retainedBytes).toBe(768);
  });

  it("accounts decoded RGBA plus retained encoded JPEG bytes exactly once", () => {
    const ingest = new LiveIngest({ maxFrames: 100 });
    ingest.pushBridgeMessage(screenshot(1, 0, jpegBase64([0, 0, 0])));
    ingest.pushBridgeMessage(screenshot(2, 1, jpegBase64([255, 255, 255])));
    const data = ingest.toIngestData();
    const expected = data.frames.reduce(
      (sum, frame) => sum + frame.rgba.byteLength + (frame.encodedJpeg?.byteLength ?? 0),
      0,
    );
    expect(ingest.counts().retainedBytes).toBe(expected);
    for (const frame of data.frames) {
      expect(frame.rgba.byteLength).toBe(16 * 16 * 4);
      expect(frame.encodedJpeg?.byteLength).toBeGreaterThan(0);
    }
    expect(ingest.counts().retainedBytes).toBeGreaterThan(2 * 16 * 16 * 4);
  });

  it("evicts bridge screenshots by the byte budget over decoded plus encoded bytes", () => {
    const probe = new LiveIngest({ maxFrames: 100 });
    probe.pushBridgeMessage(screenshot(1, 0, jpegBase64([10, 20, 30])));
    const oneFrameBytes = probe.counts().retainedBytes;
    expect(oneFrameBytes).toBeGreaterThan(16 * 16 * 4);

    const ingest = new LiveIngest({ maxFrames: 100, maxRetainedBytes: oneFrameBytes });
    ingest.pushBridgeMessage(screenshot(1, 0, jpegBase64([10, 20, 30])));
    expect(ingest.counts()).toMatchObject({
      frames: 1,
      retainedBytes: oneFrameBytes,
      evictedFramesByBytes: 0,
    });
    ingest.pushBridgeMessage(screenshot(2, 1, jpegBase64([10, 20, 30])));
    expect(ingest.counts()).toMatchObject({
      frames: 1,
      retainedBytes: oneFrameBytes,
      evictedFrames: 1,
      evictedFramesByBytes: 1,
    });
    expect(ingest.toIngestData().frames.map((frame) => frame.id)).toEqual(["live_0002"]);
  });

  it("rejects invalid retained-bytes budgets", () => {
    expect(() => new LiveIngest({ maxRetainedBytes: 0 })).toThrowError(/maxRetainedBytes/);
    expect(() => new LiveIngest({ maxRetainedBytes: -1 })).toThrowError(/maxRetainedBytes/);
    expect(() => new LiveIngest({ maxRetainedBytes: 1.5 })).toThrowError(/maxRetainedBytes/);
    expect(() => new LiveIngest({ maxRetainedBytes: Number.NaN })).toThrowError(/maxRetainedBytes/);
    expect(() => new LiveIngest({ maxRetainedBytes: Number.POSITIVE_INFINITY })).toThrowError(/maxRetainedBytes/);
    expect(() => new LiveIngest({ maxRetainedBytes: MAX_RETAINED_BYTES + 1 })).toThrowError(/maxRetainedBytes/);
    expect(() => new LiveIngest({ maxRetainedBytes: 1 })).not.toThrow();
    expect(() => new LiveIngest({ maxRetainedBytes: MAX_RETAINED_BYTES })).not.toThrow();
    expect(DEFAULT_RETAINED_BYTES).toBe(512 * 1024 * 1024);
    expect(MAX_RETAINED_BYTES).toBe(8 * 1024 * 1024 * 1024);
  });

  it("frees byte accounting on eviction and returns it to zero on reset", () => {
    const ingest = new LiveIngest({ maxFrames: 100, maxRetainedBytes: 768 });
    const rgba = solidRgba(8, 8, 40);
    for (let i = 0; i < 6; i += 1) {
      ingest.pushDecodedFrame({ tMs: i, width: 8, height: 8, rgba });
    }
    expect(ingest.counts().retainedBytes).toBe(768);
    expect(ingest.counts().evictedFramesByBytes).toBe(3);
    ingest.reset();
    expect(ingest.counts()).toEqual({
      frames: 0,
      evictedFrames: 0,
      evictedFramesByBytes: 0,
      retainedBytes: 0,
      audioChunks: 0,
      audioMs: 0,
      a11y: 0,
      transcript: 0,
    });
    for (let i = 0; i < 6; i += 1) {
      ingest.pushDecodedFrame({ tMs: i, width: 8, height: 8, rgba });
    }
    expect(ingest.counts()).toMatchObject({
      frames: 3,
      evictedFrames: 3,
      evictedFramesByBytes: 3,
      retainedBytes: 768,
    });
  });

  it("throws in strict mode when a frame would exceed the retained-bytes budget", () => {
    const ingest = new LiveIngest({ maxFrames: 100, maxRetainedBytes: 768, frameRetention: "strict" });
    const rgba = solidRgba(8, 8, 40);
    ingest.pushDecodedFrame({ tMs: 1, width: 8, height: 8, rgba });
    ingest.pushDecodedFrame({ tMs: 2, width: 8, height: 8, rgba });
    ingest.pushDecodedFrame({ tMs: 3, width: 8, height: 8, rgba });
    expect(() => ingest.pushDecodedFrame({ tMs: 4, width: 8, height: 8, rgba })).toThrowError(
      /retained-bytes budget/,
    );
    expect(ingest.counts()).toMatchObject({ frames: 3, evictedFrames: 0, evictedFramesByBytes: 0 });
  });

  it("leaves no dangling frame reference after byte-budget eviction", async () => {
    const session = new LiveVisionSession({
      ingest: { maxFrames: 100, maxRetainedBytes: 1024, originTimestampMs: 0 },
      pipeline: {
        gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
        packer: { minThumbnails: 1, maxThumbnails: 3 },
      },
    });
    session.pushBridgeMessage(snapshot(1, 0, [NODE_SETTINGS]));
    for (let i = 0; i < 8; i += 1) {
      session.pushDecodedFrame({
        tMs: 100 + i * 100,
        width: 8,
        height: 8,
        rgba: solidRgba(8, 8, 20 + i * 20),
        packageName: "com.demo",
      });
    }
    session.pushBridgeMessage({
      type: "event",
      seq: 9,
      timestamp: 900,
      event: "window",
      package: "com.demo",
      detail: { text: "Opened settings" },
    });

    const result = await session.flush();
    expect(result.ingest.evictedFrames).toBe(4);
    expect(result.ingest.evictedFramesByBytes).toBe(4);
    expect(result.metadata.evictedFramesByBytes).toBe(4);
    expect(result.frames.map((frame) => frame.id)).toEqual(["live_0005", "live_0006", "live_0007", "live_0008"]);

    const frameIds = new Set(result.frames.map((frame) => frame.id));
    for (const keyframe of result.keyframes) expect(frameIds.has(keyframe.frameId)).toBe(true);
    for (const keyframe of result.enriched) expect(frameIds.has(keyframe.frameId)).toBe(true);
    const keyframeIds = new Set(result.keyframes.map((keyframe) => keyframe.id));
    for (const event of result.events) {
      for (const id of event.keyframeIds) expect(keyframeIds.has(id)).toBe(true);
    }
    for (const node of result.graph.nodes) {
      for (const id of node.keyframeIds) expect(keyframeIds.has(id)).toBe(true);
    }
    for (const entry of result.pack.timeline) {
      for (const id of entry.keyframeIds) expect(keyframeIds.has(id)).toBe(true);
      for (const id of entry.thumbnailKeyframeIds) expect(keyframeIds.has(id)).toBe(true);
    }
    for (const thumbnail of result.pack.thumbnails) expect(keyframeIds.has(thumbnail.keyframeId)).toBe(true);
    expect(result.pack.notes.some((note) => note.includes("4 early frames evicted by the retained-bytes budget"))).toBe(true);
    expect(buildAdapterContext(result).keyframes).toHaveLength(result.enriched.length);
  });

  it("leaves the shared AREC and adapter limits unchanged", () => {
    expect(MAX_FRAMES).toBe(500);
    expect(MAX_TOTAL_FRAME_BYTES).toBe(48 * 1024 * 1024);
    expect(MAX_ADAPTER_FRAMES).toBe(60);
  });
});
