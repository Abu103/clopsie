import { describe, expect, it } from "vitest";
import { pcm16FromBase64, pcm16ToBytesLE, pcm16ToBase64 } from "../src/audio.js";
import { VisionError } from "../src/errors.js";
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
    expect(ingest.counts()).toEqual({ frames: 0, audioChunks: 0, audioMs: 0, a11y: 0, transcript: 0 });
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
