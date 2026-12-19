import { writeFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import {
  LocalExtractiveAskProvider,
  OpenAiCompatibleEyeAskProvider,
  type EyeAskProvider,
} from "../src/eye-ask.js";
import { EyeDaemon } from "../src/eye-daemon.js";
import type { EyeOcrProvider } from "../src/eye-ocr.js";
import type { EyeVideoEncodeInput, EyeVideoEncoder } from "../src/eye-video.js";
import type { EyeBounds } from "../src/eye-types.js";
import type {
  BridgeActionResult,
  BridgeEventMessage,
  BridgeNode,
  BridgeResolvedSnapshot,
  BridgeScreenshotEntry,
} from "../src/protocol.js";
import type { BridgeActionInput } from "../src/session.js";
import { validateBridgeMessage } from "../src/validation.js";
import { makeTempDir, removeDir } from "./helpers.js";

function baseNodes(overrides: Partial<Record<string, BridgeNode>> = {}): BridgeNode[] {
  const base: BridgeNode[] = [
    { ref: "n1", role: "window", label: "Home", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
    {
      ref: "n2",
      role: "button",
      label: "Save",
      text: "Save",
      flags: ["clickable", "enabled"],
      bounds: [48, 1900, 672, 2010],
      parent: "n1",
    },
    {
      ref: "n3",
      role: "edit",
      label: "Search",
      flags: ["clickable", "editable", "enabled"],
      bounds: [48, 120, 1032, 220],
      parent: "n1",
    },
  ];
  return base.map((node) => overrides[node.ref] ?? node);
}

function snapshot(seq: number, nodes: BridgeNode[] = baseNodes()): BridgeResolvedSnapshot {
  const message = validateBridgeMessage({
    type: "snapshot",
    seq,
    timestamp: 1000 + seq,
    package: "com.clopsie.mock",
    screen: { width: 1080, height: 2400 },
    nodes,
  });
  if (message.type !== "snapshot") throw new Error("expected snapshot");
  return {
    seq: message.seq,
    timestamp: message.timestamp,
    package: message.package,
    screen: { ...message.screen },
    nodes: message.nodes,
  };
}

function event(seq: number, eventName = "content", detail?: unknown): BridgeEventMessage {
  const raw: Record<string, unknown> = {
    type: "event",
    seq,
    timestamp: 1000 + seq,
    event: eventName,
    package: "com.clopsie.mock",
  };
  if (detail !== undefined) raw.detail = detail;
  const message = validateBridgeMessage(raw);
  if (message.type !== "event") throw new Error("expected event");
  return message;
}

function labelNodes(label: string): BridgeNode[] {
  return baseNodes({
    n2: {
      ref: "n2",
      role: "button",
      label,
      text: label,
      flags: ["clickable", "enabled"],
      bounds: [48, 1900, 672, 2010],
      parent: "n1",
    },
  });
}

function jpegFrame(marker: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, marker, 0x00, 0x01, 0xff, 0xd9]);
}

function screenshot(seq: number, receivedAt: number, marker = 1): BridgeScreenshotEntry {
  return {
    seq,
    timestamp: receivedAt,
    format: "jpeg",
    width: 1080,
    height: 2400,
    data: jpegFrame(marker),
    receivedAt,
  };
}

function okResult(action: BridgeActionInput["action"], elapsedMs = 2): BridgeActionResult {
  return { ok: true, id: "action-1", action, elapsedMs };
}

interface TestEncoder extends EyeVideoEncoder {
  calls: EyeVideoEncodeInput[];
}

function fakeMp4Encoder(bytes?: Buffer): TestEncoder {
  const calls: EyeVideoEncodeInput[] = [];
  const payload =
    bytes ?? Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00]);
  return {
    name: "fake-mp4",
    calls,
    async encode(input) {
      calls.push(input);
      await writeFile(input.outputPath, payload);
    },
  };
}

describe("EyeDaemon action settle semantics", () => {
  it("settles after an action change and returns the cumulative diff from before the action", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 20, settleTimeoutMs: 300 });
    daemon.ingestSnapshot(snapshot(1));
    const before = daemon.getState();
    expect(before.revision).toBe(1);
    const save = before.interactive.find((node) => node.phoneRef === "n2");
    expect(save?.ref).toBe("e2");

    const result = await daemon.act({ action: "tap", ref: "e2" }, async (input) => {
      expect(input).toEqual({ action: "tap", ref: "n2" });
      daemon.ingestSnapshot(snapshot(2, labelNodes("Done")));
      return okResult("tap", 5);
    });
    expect(result.action).toMatchObject({ ok: true, action: "tap", id: "action-1" });
    expect(result.settled).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.changed).toBe(true);
    expect(result.baseSeq).toBe(1);
    expect(result.baseRevision).toBe(1);
    expect(result.seq).toBe(2);
    expect(result.revision).toBe(2);
    expect(result.actionElapsedMs).toBe(5);
    expect(result.quietMs).toBe(20);
    expect(result.settleTimeoutMs).toBe(300);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(10);
    expect(result.diff).not.toBeNull();
    expect(result.diff?.updated.find((item) => item.ref === "e2")?.changes).toEqual(
      expect.arrayContaining(["label", "text"]),
    );
    expect(result.diff?.baseRevision).toBe(1);
    expect(result.diff?.revision).toBe(2);
    expect(result.diff?.seq).toBe(2);
    expect(result.state.interactive.find((node) => node.ref === "e2")?.label).toBe("Done");
  });

  it("resets the quiet timer on additional changes and settles with the final cumulative state", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 50, settleTimeoutMs: 500 });
    daemon.ingestSnapshot(snapshot(1));
    const started = Date.now();
    const result = await daemon.act({ action: "tap", ref: "e2" }, async () => {
      setTimeout(() => daemon.ingestSnapshot(snapshot(2, labelNodes("Step 1"))), 10);
      setTimeout(() => daemon.ingestSnapshot(snapshot(3, labelNodes("Step 2"))), 25);
      return okResult("tap");
    });
    const elapsed = Date.now() - started;
    expect(result.settled).toBe(true);
    expect(result.revision).toBe(3);
    expect(result.diff?.updated.find((item) => item.ref === "e2")?.node.label).toBe("Step 2");
    expect(result.state.interactive.find((node) => node.ref === "e2")?.label).toBe("Step 2");
    expect(elapsed).toBeGreaterThanOrEqual(55);
  });

  it("times out with no change and returns no diff", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 15, settleTimeoutMs: 80 });
    daemon.ingestSnapshot(snapshot(1));
    const started = Date.now();
    const result = await daemon.act({ action: "back" }, async () => okResult("back"));
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
    expect(result.settled).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.diff).toBeNull();
    expect(result.baseRevision).toBe(1);
    expect(result.revision).toBe(1);
    expect(result.state.revision).toBe(1);
  });

  it("returns timedOut false? no: returns partial diff when changes keep arriving until timeout", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 40, settleTimeoutMs: 110 });
    daemon.ingestSnapshot(snapshot(1));
    let count = 0;
    let timer: ReturnType<typeof setInterval> | null = null;
    try {
      const result = await daemon.act({ action: "tap", ref: "e2" }, async () => {
        timer = setInterval(() => {
          count += 1;
          daemon.ingestSnapshot(snapshot(1 + count, labelNodes(`Update ${count}`)));
        }, 15);
        return okResult("tap");
      });
      expect(result.settled).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.changed).toBe(true);
      expect(result.diff).not.toBeNull();
      expect(result.diff?.updated.some((item) => item.ref === "e2")).toBe(true);
      expect(result.state.interactive.find((node) => node.ref === "e2")?.label).toMatch(/^Update /);
    } finally {
      if (timer !== null) clearInterval(timer);
    }
  });

  it("requires a fresh meaningful change even when the snapshot had a change during the action", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 20, settleTimeoutMs: 200 });
    daemon.ingestSnapshot(snapshot(1));
    const result = await daemon.act({ action: "longPress", ref: "e2", durationMs: 600 }, async (input) => {
      expect(input).toEqual({ action: "longPress", ref: "n2", durationMs: 600 });
      daemon.ingestSnapshot(snapshot(2, labelNodes("Held")));
      return okResult("longPress", 8);
    });
    expect(result.settled).toBe(true);
    expect(result.diff?.updated[0]?.node.label).toBe("Held");
  });

  it("propagates action failures, logs a failed action, and skips settle wait", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 20, settleTimeoutMs: 300 });
    daemon.ingestSnapshot(snapshot(1));
    const started = Date.now();
    await expect(
      daemon.act({ action: "tap", ref: "e2" }, async () => {
        throw new BridgeError("action_failed", "phone rejected tap: node disabled");
      }),
    ).rejects.toMatchObject({ code: "action_failed" });
    expect(Date.now() - started).toBeLessThan(150);
    const clip = daemon.clip({ seconds: 30, includeFrames: false });
    expect(clip.timeline.some((entry) => entry.kind === "action" && entry.summary.includes("failed"))).toBe(true);
    expect(daemon.getState().revision).toBe(1);
  });

  it("validates refs before sending and resolves stable refs through snapshot renumbering", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 15, settleTimeoutMs: 200 });
    daemon.ingestSnapshot(snapshot(1));
    let executed = false;
    await expect(
      daemon.act({ action: "tap", ref: "e999" }, async () => {
        executed = true;
        return okResult("tap");
      }),
    ).rejects.toMatchObject({ code: "stale_ref" });
    expect(executed).toBe(false);

    const renumbered = snapshot(2, [
      { ref: "m1", role: "window", label: "Home", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
      {
        ref: "m2",
        role: "button",
        label: "Save",
        text: "Save",
        flags: ["clickable", "enabled"],
        bounds: [48, 1900, 672, 2010],
        parent: "m1",
      },
      {
        ref: "m3",
        role: "edit",
        label: "Search",
        flags: ["clickable", "editable", "enabled"],
        bounds: [48, 120, 1032, 220],
        parent: "m1",
      },
    ]);
    daemon.ingestSnapshot(renumbered);
    let captured: BridgeActionInput | null = null;
    const result = await daemon.act({ action: "tap", ref: "e2" }, async (input) => {
      captured = input;
      daemon.ingestSnapshot(snapshot(3, labelNodes("Renamed")));
      return okResult("tap");
    });
    expect(captured).toEqual({ action: "tap", ref: "m2" });
    expect(result.settled).toBe(true);
    expect(result.diff?.updated.find((item) => item.ref === "e2")?.node.label).toBe("Renamed");
  });

  it("redacts typed text in action timeline summaries", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone", settleQuietMs: 15, settleTimeoutMs: 200 });
    daemon.ingestSnapshot(snapshot(1));
    const result = await daemon.act({ action: "type", ref: "e3", text: "s3cr3t-pass" }, async (input) => {
      expect(input).toEqual({ action: "type", ref: "n3", text: "s3cr3t-pass" });
      daemon.ingestSnapshot(snapshot(2, labelNodes("Typed")));
      return okResult("type");
    });
    expect(result.settled).toBe(true);
    const clip = daemon.clip({ seconds: 30, includeFrames: false });
    const actionEntry = clip.timeline.find((entry) => entry.kind === "action");
    expect(actionEntry?.summary).toContain("text redacted");
    expect(actionEntry?.summary).not.toContain("s3cr3t-pass");
    expect(clip.transcript.join("\n")).not.toContain("s3cr3t-pass");
  });

  it("implements invalid action argument validation", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone" });
    daemon.ingestSnapshot(snapshot(1));
    await expect(daemon.act({ action: "tap" }, async () => okResult("tap"))).rejects.toMatchObject({
      code: "invalid_argument",
    });
    await expect(
      daemon.act({ action: "tap", ref: "e2", x: 10, y: 20 }, async () => okResult("tap")),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      daemon.act({ action: "swipe", x1: 1, y1: 2 }, async () => okResult("swipe")),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      daemon.act({ action: "back", ref: "e2" }, async () => okResult("back")),
    ).rejects.toMatchObject({ code: "invalid_argument" });
  });
});

describe("EyeDaemon watch, buffers, OCR, clip, video, and ask", () => {
  it("watches revisions, events, and timeouts", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone" });
    daemon.ingestSnapshot(snapshot(1));
    const waiting = daemon.watch({ timeoutMs: 500 });
    daemon.ingestEvent(event(2, "focus", { ref: "n2" }));
    const changed = await waiting;
    expect(changed.changed).toBe(true);
    expect(changed.timedOut).toBe(false);
    expect(changed.revision).toBe(2);
    expect(changed.state.focused?.ref).toBe("e2");
    expect(changed.diff?.focus).toEqual({ from: null, to: "e2" });

    const timedOut = await daemon.watch({ sinceRevision: 2, timeoutMs: 20 });
    expect(timedOut.changed).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.diff).toBeNull();
    expect(timedOut.sinceRevision).toBe(2);

    const immediate = await daemon.watch({ sinceRevision: 0, timeoutMs: 0 });
    expect(immediate.changed).toBe(true);
    expect(immediate.timedOut).toBe(false);

    const seqWait = daemon.watch({ sinceSeq: 2, timeoutMs: 500 });
    daemon.ingestEvent(event(3, "content", { ref: "n3" }));
    const seqChanged = await seqWait;
    expect(seqChanged.changed).toBe(true);
    expect(seqChanged.seq).toBe(3);

    const pending = daemon.watch({ sinceRevision: daemon.currentRevision, timeoutMs: 1000 });
    daemon.close();
    await expect(pending).rejects.toMatchObject({ code: "eye_not_started" });
  });

  it("evicts frames by ring age and count and evicts the five-minute event log", () => {
    let now = 1_000_000;
    const daemon = new EyeDaemon({
      deviceId: "phone",
      now: () => now,
      frameRingWindowMs: 1000,
      frameRingMaxFrames: 2,
      eventLogWindowMs: 5000,
      eventLogMaxEntries: 5,
    });
    daemon.ingestSnapshot(snapshot(1));
    daemon.ingestScreenshot(screenshot(2, now));
    now += 200;
    daemon.ingestScreenshot(screenshot(3, now, 2));
    now += 200;
    daemon.ingestScreenshot(screenshot(4, now, 3));
    expect(daemon.status().frameRing.frames).toBe(2);
    expect(daemon.status().frameRing.evicted).toBe(1);
    now += 1200;
    expect(daemon.status().frameRing.frames).toBe(0);
    expect(daemon.status().frameRing.evicted).toBeGreaterThanOrEqual(3);

    for (let index = 0; index < 4; index += 1) {
      daemon.ingestEvent(event(10 + index, "content", { ref: "n2" }));
    }
    expect(daemon.status().eventLog.entries).toBeGreaterThan(0);
    now += 6000;
    expect(daemon.status().eventLog.entries).toBe(0);
    expect(daemon.status().eventLog.evicted).toBeGreaterThan(0);
  });

  it("caches OCR by region hash and exposes OCR in state and clips", async () => {
    let now = 100_000;
    const calls: string[] = [];
    const ocrProvider: EyeOcrProvider = {
      name: "mock-ocr",
      recognize(input) {
        calls.push(input.data.toString("hex"));
        const marker = input.data[4];
        return [{ text: marker === 1 ? "First OCR" : "Second OCR", bounds: [10, 20, 100, 80], confidence: 0.9 }];
      },
    };
    const daemon = new EyeDaemon({
      deviceId: "phone",
      now: () => now,
      ocrProvider,
      settleQuietMs: 10,
      settleTimeoutMs: 200,
    });
    daemon.ingestSnapshot(snapshot(1));
    daemon.ingestScreenshot(screenshot(2, now, 1));
    await daemon.waitForOcrIdle();
    expect(calls).toHaveLength(1);
    let state = daemon.getState();
    expect(state.ocrText).toEqual(["First OCR"]);
    expect(state.ocrRegions[0]).toMatchObject({ text: "First OCR", frameSeq: 2, confidence: 0.9 });
    expect(state.ocrRegions[0].regionHash).toMatch(/^[0-9a-f]{64}$/);
    expect(state.frame).toMatchObject({ seq: 2, width: 1080, height: 2400 });

    now += 100;
    daemon.ingestScreenshot(screenshot(3, now, 1));
    await daemon.waitForOcrIdle();
    expect(calls).toHaveLength(1);
    expect(daemon.status().ocr.cache.hits).toBeGreaterThanOrEqual(1);
    expect(daemon.status().ocr.completed).toBe(2);

    now += 100;
    daemon.ingestScreenshot(screenshot(4, now, 2));
    await daemon.waitForOcrIdle();
    expect(calls).toHaveLength(2);
    state = daemon.getState();
    expect(state.ocrText).toEqual(["Second OCR"]);
    expect(daemon.status().ocr.cache.misses).toBeGreaterThanOrEqual(2);
    expect(daemon.status().ocr.cache.entries).toBe(2);

    const clip = daemon.clip({ seconds: 10, maxKeyframes: 4, includeFrames: true });
    expect(clip.framesInWindow).toBe(3);
    expect(clip.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(clip.keyframes.length).toBeLessThanOrEqual(4);
    const keyframe = clip.keyframes.find((item) => item.dataBase64 !== undefined);
    expect(keyframe).toBeDefined();
    const decoded = Buffer.from(keyframe?.dataBase64 ?? "", "base64");
    expect(decoded.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(clip.ocrText).toContain("Second OCR");
    expect(clip.timeline.some((entry) => entry.kind === "frame")).toBe(true);
    expect(clip.timeline.some((entry) => entry.kind === "ocr")).toBe(true);
    expect(clip.transcript.length).toBeGreaterThan(0);
    expect(clip.state.app.package).toBe("com.clopsie.mock");

    const noFrames = daemon.clip({ seconds: 10, includeFrames: false });
    expect(noFrames.keyframes.every((item) => item.dataBase64 === undefined)).toBe(true);
    const oneFrame = daemon.clip({ seconds: 10, maxKeyframes: 1, includeFrames: true });
    expect(oneFrame.keyframes).toHaveLength(1);
  });

  it("exports MP4 via the encoder seam with a safe path and validates output", async () => {
    const outputDir = await makeTempDir();
    try {
      const encoder = fakeMp4Encoder();
      const daemon = new EyeDaemon({
        deviceId: "../../evil/device",
        now: () => 10_000,
        video: { outputDir, encoder },
      });
      daemon.ingestSnapshot(snapshot(1));
      daemon.ingestScreenshot(screenshot(2, 9000, 1));
      const result = await daemon.exportVideo({ seconds: 2, fps: 2, includeData: true });
      expect(encoder.calls).toHaveLength(1);
      expect(encoder.calls[0].frames).toHaveLength(4);
      expect(encoder.calls[0].fps).toBe(2);
      expect(encoder.calls[0].durationMs).toBe(2000);
      expect(encoder.calls[0].width).toBe(1080);
      expect(encoder.calls[0].height).toBe(2400);
      expect(result.mimeType).toBe("video/mp4");
      expect(result.bytes).toBe(16);
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(result.durationMs).toBe(2000);
      expect(result.frames).toBe(4);
      expect(result.fps).toBe(2);
      expect(result.seconds).toBe(2);
      expect(result.dataBase64).toBeDefined();
      expect(result.fileName).toMatch(/^eye-[a-z0-9_-]+-\d+-[0-9a-f]+\.mp4$/);
      expect(result.fileName).not.toContain("..");
      expect(resolve(result.path).startsWith(`${resolve(outputDir)}${sep}`)).toBe(true);
      expect((await stat(result.path)).size).toBe(16);

      const withoutData = await daemon.exportVideo({ seconds: 1, fps: 1, includeData: false });
      expect(withoutData.dataBase64).toBeUndefined();
      expect(encoder.calls).toHaveLength(2);

      const noFrames = new EyeDaemon({
        deviceId: "phone",
        now: () => 1000,
        video: { outputDir, encoder: fakeMp4Encoder() },
      });
      noFrames.ingestSnapshot(snapshot(1));
      await expect(noFrames.exportVideo()).rejects.toMatchObject({ code: "no_frames" });

      const badEncoder: EyeVideoEncoder = {
        name: "bad",
        async encode(input) {
          await writeFile(input.outputPath, Buffer.from("this is not an mp4 file"));
        },
      };
      const badDaemon = new EyeDaemon({
        deviceId: "phone",
        now: () => 1000,
        video: { outputDir, encoder: badEncoder },
      });
      badDaemon.ingestSnapshot(snapshot(1));
      badDaemon.ingestScreenshot(screenshot(2, 1000, 1));
      await expect(badDaemon.exportVideo({ seconds: 1, fps: 1 })).rejects.toMatchObject({
        code: "video_unavailable",
        reason: "not_mp4",
      });
    } finally {
      await removeDir(outputDir);
    }
  });

  it("answers locally with the extractive provider, custom provider, timeout, and failure mapping", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone" });
    daemon.ingestSnapshot(snapshot(1));
    const appAnswer = await daemon.ask("What app is open?");
    expect(appAnswer.answer).toContain("com.clopsie.mock");
    expect(appAnswer.provider).toBe("local-extractive");
    expect(appAnswer.model).toBe("extractive-v1");
    expect(appAnswer.seq).toBe(1);
    expect(appAnswer.revision).toBe(1);
    const buttonAnswer = await daemon.ask("Which buttons are visible?");
    expect(buttonAnswer.answer).toContain("e2");
    expect(buttonAnswer.answer).toContain("Save");
    const focusAnswer = await daemon.ask("What is focused?");
    expect(focusAnswer.answer).toContain("No node is focused");
    await expect(daemon.ask("   ")).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(daemon.ask("x".repeat(2001))).rejects.toMatchObject({ code: "invalid_argument" });

    const custom: EyeAskProvider = {
      name: "test-model",
      model: "model-v1",
      ask(input) {
        expect(input.state.app.package).toBe("com.clopsie.mock");
        return "Custom answer";
      },
    };
    const customDaemon = new EyeDaemon({ deviceId: "phone", askProvider: custom });
    customDaemon.ingestSnapshot(snapshot(1));
    const customResult = await customDaemon.ask("Question?");
    expect(customResult).toMatchObject({
      answer: "Custom answer",
      provider: "test-model",
      model: "model-v1",
    });

    const failing = new EyeDaemon({
      deviceId: "phone",
      askProvider: {
        name: "broken",
        ask() {
          throw new Error("model exploded");
        },
      },
    });
    failing.ingestSnapshot(snapshot(1));
    await expect(failing.ask("Question?")).rejects.toMatchObject({ code: "model_unavailable" });

    const empty = new EyeDaemon({
      deviceId: "phone",
      askProvider: { name: "empty", ask: () => "   " },
    });
    empty.ingestSnapshot(snapshot(1));
    await expect(empty.ask("Question?")).rejects.toMatchObject({ code: "model_unavailable" });

    const hanging = new EyeDaemon({
      deviceId: "phone",
      askProvider: { name: "hanging", ask: () => new Promise<string>(() => {}) },
    });
    hanging.ingestSnapshot(snapshot(1));
    await expect(hanging.ask("Question?", { timeoutMs: 100 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("validates the optional OpenAI-compatible local provider stays on loopback", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone" });
    daemon.ingestSnapshot(snapshot(1));
    const state = daemon.getState();
    expect(() => new LocalExtractiveAskProvider()).not.toThrow();
    expect(
      () => new OpenAiCompatibleEyeAskProvider({ baseUrl: "http://192.168.1.20:11434/v1", model: "m" }),
    ).toThrowError(BridgeError);
    expect(
      () => new OpenAiCompatibleEyeAskProvider({ baseUrl: "https://api.example.com/v1", model: "m" }),
    ).toThrowError(BridgeError);

    const requests: Array<{ url: string; init: { headers: Record<string, string>; body: string } }> = [];
    const fakeFetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
      requests.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ choices: [{ message: { content: "Use e2." } }] }),
      };
    }) as unknown as typeof fetch;
    const provider = new OpenAiCompatibleEyeAskProvider({
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen2.5",
      apiKey: "local-test-key",
      fetchImpl: fakeFetch,
    });
    const answer = await provider.ask({ question: "Which button?", state });
    expect(answer).toBe("Use e2.");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(requests[0].init.headers.authorization).toBe("Bearer local-test-key");
    const body = JSON.parse(requests[0].init.body) as { model: string; messages: Array<{ content: string }> };
    expect(body.model).toBe("qwen2.5");
    expect(body.messages[1].content).toContain("com.clopsie.mock");
    expect(body.messages[1].content).toContain("Which button?");
  });

  it("requires materialized state before state, clip, video, and watch", async () => {
    const daemon = new EyeDaemon({ deviceId: "phone" });
    expect(daemon.tryState()).toBeNull();
    expect(() => daemon.getState()).toThrowError(BridgeError);
    expect(() => daemon.clip()).toThrowError(BridgeError);
    await expect(daemon.watch({ timeoutMs: 10 })).rejects.toMatchObject({ code: "no_snapshot" });
    await expect(daemon.exportVideo()).rejects.toMatchObject({ code: "no_snapshot" });
  });
});

// Keep Bounds import used to document the region coordinate type in tests.
const _bounds: EyeBounds = [0, 0, 1, 1];
void _bounds;
