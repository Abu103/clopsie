import { writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import type { EyeVideoEncodeInput, EyeVideoEncoder } from "../src/eye-video.js";
import {
  McpServer,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpToolResult,
} from "../src/mcp-server.js";
import type { BridgeNode } from "../src/protocol.js";
import type { BridgeFixture, SetupBridgeOptions } from "./helpers.js";
import { delay, makeTempDir, removeDir, setupBridge, waitFor } from "./helpers.js";

const fixtures: BridgeFixture[] = [];
const tempDirs: string[] = [];

async function makeFixture(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const fixture = await setupBridge(options);
  fixtures.push(fixture);
  return fixture;
}

async function makeOutputDir(): Promise<string> {
  const dir = await makeTempDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await removeDir(dir);
  }
});

function baseNodes(): BridgeNode[] {
  return [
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
}

function labelNode(label: string): BridgeNode {
  return {
    ref: "n2",
    role: "button",
    label,
    text: label,
    flags: ["clickable", "enabled"],
    bounds: [48, 1900, 672, 2010],
    parent: "n1",
  };
}

function makeFakeEncoder(): { encoder: EyeVideoEncoder; calls: EyeVideoEncodeInput[] } {
  const calls: EyeVideoEncodeInput[] = [];
  return {
    calls,
    encoder: {
      name: "fake-mp4",
      async encode(input) {
        calls.push(input);
        await writeFile(
          input.outputPath,
          Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00]),
        );
      },
    },
  };
}

function expectBridgeErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).code).toBe(code);
    return;
  }
  throw new Error(`expected BridgeError ${code}`);
}

describe("Eye daemon lifecycle over the loopback mock bridge", () => {
  it("starts, materializes state, watches diffs, acts with settle, clips, exports video, asks, and stops", async () => {
    const outputDir = await makeOutputDir();
    const fake = makeFakeEncoder();
    let fixtureRef: BridgeFixture | null = null;
    const fixture = await makeFixture({
      mock: {
        actionHandler: async (action) => {
          if (action.action === "tap" && action.ref === "n2" && fixtureRef !== null) {
            await fixtureRef.mock.pushDiff([labelNode("Tapped")], []);
          }
          return { ok: true };
        },
      },
      bridge: {
        eye: {
          settleQuietMs: 20,
          settleTimeoutMs: 400,
          video: { outputDir, encoder: fake.encoder },
        },
      },
    });
    fixtureRef = fixture;
    await fixture.bridge.connect();

    expectBridgeErrorCode(() => fixture.bridge.eyeState(), "eye_not_started");
    const stoppedStatus = fixture.bridge.eyeStatus();
    expect(stoppedStatus).toMatchObject({ running: false, activeDaemons: 0, daemon: null });

    const started = await fixture.bridge.eyeStart(undefined, { maxFps: 5 });
    expect(started.running).toBe(true);
    expect(started.alreadyRunning).toBe(false);
    expect(started.device.id).toBe(fixture.peerRecord.device.id);
    expect(started.subscription.includeScreenshots).toBe(true);
    expect(started.subscription.maxFps).toBe(5);
    expect(started.state).not.toBeNull();
    expect(started.state?.app.package).toBe("com.clopsie.mock");
    expect(started.state?.interactive.map((node) => node.phoneRef)).toEqual(["n2", "n3"]);

    const secondStart = await fixture.bridge.eyeStart();
    expect(secondStart.alreadyRunning).toBe(true);
    await waitFor(() => fixture.bridge.eyeStatus().daemon?.frameRing.frames === 1, 2000, "seed frame");

    const first = fixture.bridge.eyeState();
    expect(first.device.id).toBe(fixture.peerRecord.device.id);
    const save = first.state.interactive.find((node) => node.phoneRef === "n2");
    expect(save?.ref).toBe("e2");
    expect(first.state.visibleText).toEqual(expect.arrayContaining(["Home", "Save", "Search"]));
    const revisionBeforeDiff = first.state.revision;

    await fixture.mock.pushDiff([labelNode("Done")], ["n3"]);
    await waitFor(
      () => fixture.bridge.eyeState().state.revision > revisionBeforeDiff,
      2000,
      "diff materialized",
    );
    const afterDiff = fixture.bridge.eyeState().state;
    const updatedSave = afterDiff.interactive.find((node) => node.phoneRef === "n2");
    expect(updatedSave).toMatchObject({ ref: "e2", label: "Done" });
    expect(afterDiff.interactive.some((node) => node.phoneRef === "n3")).toBe(false);

    const watchNext = fixture.bridge.eyeWatch(undefined, { timeoutMs: 1000 });
    await delay(20);
    await fixture.mock.pushEvent({ event: "focus", detail: { ref: "n2" } });
    const watched = await watchNext;
    expect(watched.changed).toBe(true);
    expect(watched.timedOut).toBe(false);
    expect(watched.state.focused).toMatchObject({ ref: "e2", phoneRef: "n2" });
    expect(watched.diff?.focus).toEqual({ from: null, to: "e2" });
    expect(watched.diff?.events).toHaveLength(1);

    const timedOut = await fixture.bridge.eyeWatch(undefined, { timeoutMs: 20 });
    expect(timedOut).toMatchObject({ changed: false, timedOut: true, diff: null });

    const acted = await fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e2" });
    expect(acted.action.ok).toBe(true);
    expect(acted.action.action).toBe("tap");
    expect(acted.settled).toBe(true);
    expect(acted.timedOut).toBe(false);
    expect(acted.changed).toBe(true);
    expect(acted.diff?.updated.find((item) => item.ref === "e2")?.node.label).toBe("Tapped");
    expect(acted.state.interactive.find((node) => node.ref === "e2")?.label).toBe("Tapped");
    expect(fixture.mock.receivedActions.some((action) => action.ref === "n2" && action.action === "tap")).toBe(true);

    const stale = await fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e999" }).catch((error) => error);
    expect(stale).toBeInstanceOf(BridgeError);
    expect((stale as BridgeError).code).toBe("stale_ref");

    await fixture.bridge.typeText(undefined, { text: "hunter2-secret" });
    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]) });
    await delay(10);
    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02, 0xff, 0xd9]) });
    await waitFor(() => fixture.bridge.eyeStatus().daemon.frameRing.frames >= 3, 2000, "screenshots in ring");

    const clip = fixture.bridge.eyeClip(undefined, { seconds: 10, maxKeyframes: 4, includeFrames: true });
    expect(clip.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(clip.keyframes.length).toBeLessThanOrEqual(4);
    expect(clip.keyframes[0].dataBase64).toBeDefined();
    const decoded = Buffer.from(clip.keyframes[0].dataBase64 ?? "", "base64");
    expect(decoded.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(clip.timeline.some((entry) => entry.kind === "action")).toBe(true);
    expect(clip.timeline.some((entry) => entry.kind === "event")).toBe(true);
    expect(clip.timeline.some((entry) => entry.kind === "frame")).toBe(true);
    const actions = clip.timeline.filter((entry) => entry.kind === "action").map((entry) => entry.summary);
    expect(actions.some((summary) => summary.includes("tap e2"))).toBe(true);
    expect(actions.some((summary) => summary.includes("text redacted"))).toBe(true);
    expect(clip.transcript.join("\n")).not.toContain("hunter2-secret");
    expect(clip.state.app.package).toBe("com.clopsie.mock");

    const video = await fixture.bridge.eyeVideo(undefined, { seconds: 5, fps: 2, includeData: true });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].frames).toHaveLength(10);
    expect(video.mimeType).toBe("video/mp4");
    expect(video.bytes).toBe(16);
    expect(video.dataBase64).toBeDefined();
    expect(video.device.id).toBe(fixture.peerRecord.device.id);
    expect(video.path.startsWith(outputDir)).toBe(true);

    const ask = await fixture.bridge.eyeAsk(undefined, "What app is open?");
    expect(ask.answer).toContain("com.clopsie.mock");
    expect(ask.provider).toBe("local-extractive");
    expect(ask.device.id).toBe(fixture.peerRecord.device.id);

    const status = fixture.bridge.eyeStatus();
    expect(status.running).toBe(true);
    expect(status.daemon?.ocr.provider).toBe("none");
    expect(status.daemon?.eventLog.windowMs).toBe(300_000);
    expect(status.daemon?.frameRing.windowMs).toBe(60_000);
    expect(status.daemon?.stableRefs.current).toBeGreaterThan(0);

    const waiting = fixture.bridge.eyeWatch(undefined, { timeoutMs: 5000 });
    const stopped = fixture.bridge.eyeStop();
    expect(stopped.stopped).toHaveLength(1);
    expect(stopped.stopped[0].final.running).toBe(true);
    expect(stopped.activeDaemons).toBe(0);
    await expect(waiting).rejects.toMatchObject({ code: "eye_not_started" });
    expect(fixture.bridge.eyeStatus().running).toBe(false);
    expectBridgeErrorCode(() => fixture.bridge.eyeState(), "eye_not_started");
    expect(fixture.bridge.getSnapshot().nodeCount).toBeGreaterThan(0);
  });

  it("caches OCR across repeated screenshots over the daemon feed", async () => {
    let providerCalls = 0;
    const fixture = await makeFixture({
      bridge: {
        eye: {
          ocrProvider: {
            name: "mock-ocr",
            recognize(input) {
              providerCalls += 1;
              return [
                {
                  text: input.data[4] === 1 ? "Captured One" : "Captured Two",
                  bounds: [10, 20, 200, 80],
                },
              ];
            },
          },
          settleQuietMs: 20,
          settleTimeoutMs: 300,
        },
      },
    });
    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0) >= 1,
      2000,
      "seed capture OCR",
    );
    const baselineCalls = providerCalls;
    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]) });
    await waitFor(
      () => fixture.bridge.eyeState().state.ocrText.includes("Captured One"),
      2000,
      "first OCR text",
    );
    const callsAfterOne = providerCalls;
    expect(callsAfterOne).toBeGreaterThanOrEqual(baselineCalls);
    const completedBeforeRepeat = fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0;
    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]) });
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0) > completedBeforeRepeat,
      2000,
      "cached OCR result",
    );
    expect(providerCalls).toBe(callsAfterOne);
    expect(fixture.bridge.eyeStatus().daemon?.ocr.cache.hits).toBeGreaterThanOrEqual(1);
    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02, 0xff, 0xd9]) });
    await waitFor(
      () => fixture.bridge.eyeState().state.ocrText.includes("Captured Two"),
      2000,
      "second OCR text",
    );
    expect(providerCalls).toBe(callsAfterOne + 1);
    const clip = fixture.bridge.eyeClip(undefined, { seconds: 10, includeFrames: false });
    expect(clip.ocrText).toContain("Captured Two");
  });

  it("stops Eye when the bridge disconnects or reconnects", async () => {
    const fixture = await makeFixture({ bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 300 } } });
    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();
    expect(fixture.bridge.eyeStatus().running).toBe(true);
    await fixture.bridge.disconnect();
    expect(fixture.bridge.eyeStatus().running).toBe(false);

    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();
    expect(fixture.bridge.eyeStatus().running).toBe(true);
    await fixture.bridge.connect();
    expect(fixture.bridge.eyeStatus().running).toBe(false);
  });
});

describe("Eye MCP tools over the loopback mock bridge", () => {
  const EXPECTED_TOOLS = [
    "bridge_devices",
    "bridge_connect",
    "screen_snapshot",
    "wait_for_change",
    "tap",
    "long_press",
    "swipe",
    "type_text",
    "press_key",
    "screenshot",
    "events_since",
    "bridge_status",
    "bridge_disconnect",
    "bridge_kill_switch",
    "eye_state",
    "eye_watch",
    "eye_act",
    "eye_clip",
    "eye_video",
    "eye_ask",
    "eye_status",
    "eye_start",
    "eye_stop",
    "phone_run",
  ];

  function textOf(result: McpToolResult): string {
    return result.content
      .filter((block): block is Extract<McpToolResult["content"][number], { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("\n");
  }

  async function callTool(server: McpServer, name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
    const response = (await server.handle({
      jsonrpc: "2.0",
      id: Math.floor(Math.random() * 1_000_000) + 1,
      method: "tools/call",
      params: { name, arguments: args },
    })) as JsonRpcResponse;
    const success = response as JsonRpcSuccess;
    expect("result" in success).toBe(true);
    return success.result as McpToolResult;
  }

  it("lists and exercises all Eye tools, including image keyframes, video resources, and actionable errors", async () => {
    const outputDir = await makeOutputDir();
    const fake = makeFakeEncoder();
    let fixtureRef: BridgeFixture | null = null;
    const fixture = await makeFixture({
      mock: {
        actionHandler: async (action) => {
          if (action.action === "tap" && action.ref === "n2" && fixtureRef !== null) {
            await fixtureRef.mock.pushDiff([labelNode("Done")], []);
          }
          return { ok: true };
        },
      },
      bridge: {
        eye: {
          settleQuietMs: 20,
          settleTimeoutMs: 300,
          video: { outputDir, encoder: fake.encoder },
        },
      },
    });
    fixtureRef = fixture;
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0", profile: "full" });
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "vitest", version: "1.0.0" } },
    });
    const listed = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as JsonRpcSuccess;
    expect((listed.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(EXPECTED_TOOLS);

    const notStarted = await callTool(server, "eye_state");
    expect(notStarted.isError).toBe(true);
    expect((notStarted.structuredContent as { error: { code: string; hint: string } }).error.code).toBe("eye_not_started");
    expect((notStarted.structuredContent as { error: { hint: string } }).error.hint.length).toBeGreaterThan(10);

    const stoppedStatus = await callTool(server, "eye_status");
    expect(stoppedStatus.isError).toBe(false);
    expect(textOf(stoppedStatus)).toContain("Eye daemon: not running");
    expect(stoppedStatus.structuredContent).toMatchObject({ running: false, activeDaemons: 0 });

    const connected = await callTool(server, "bridge_connect");
    expect(connected.isError).toBe(false);
    const started = await callTool(server, "eye_start", { maxFps: 5 });
    expect(started.isError).toBe(false);
    expect(textOf(started)).toContain("Eye daemon started");
    expect(started.structuredContent).toMatchObject({ running: true, alreadyRunning: false });

    const state = await callTool(server, "eye_state");
    expect(state.isError).toBe(false);
    expect(textOf(state)).toContain("Eye state rev");
    const saveRef = (state.structuredContent as { state: { interactive: Array<{ phoneRef: string; ref: string }> } }).state.interactive.find(
      (node) => node.phoneRef === "n2",
    )?.ref;
    expect(saveRef).toMatch(/^e\d+$/);

    const watchTimeout = await callTool(server, "eye_watch", { timeoutMs: 10 });
    expect(watchTimeout.isError).toBe(false);
    expect(textOf(watchTimeout)).toContain("No Eye change");
    expect(watchTimeout.structuredContent).toMatchObject({ changed: false, timedOut: true, diff: null });

    const invalidAct = await callTool(server, "eye_act", { action: "tap" });
    expect(invalidAct.isError).toBe(true);
    expect((invalidAct.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    const unknownArg = await callTool(server, "eye_act", { action: "tap", ref: saveRef, bogus: true });
    expect(unknownArg.isError).toBe(true);
    expect((unknownArg.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");

    const acted = await callTool(server, "eye_act", { action: "tap", ref: saveRef });
    expect(acted.isError).toBe(false);
    expect(textOf(acted)).toContain("Action ok: tap");
    expect(textOf(acted)).toContain("settled");
    expect(acted.structuredContent).toMatchObject({ settled: true, timedOut: false, changed: true });
    expect(
      (acted.structuredContent as { diff: { updated: Array<{ ref: string; node: { label: string } }> } }).diff.updated.find(
        (item) => item.ref === saveRef,
      )?.node.label,
    ).toBe("Done");

    const stale = await callTool(server, "eye_act", { action: "tap", ref: "e999" });
    expect(stale.isError).toBe(true);
    expect((stale.structuredContent as { error: { code: string } }).error.code).toBe("stale_ref");

    const asked = await callTool(server, "eye_ask", { question: "What app is open?" });
    expect(asked.isError).toBe(false);
    expect(textOf(asked)).toContain("Answer");
    expect(textOf(asked)).toContain("com.clopsie.mock");
    expect(asked.structuredContent).toMatchObject({ provider: "local-extractive" });
    const emptyQuestion = await callTool(server, "eye_ask", { question: "   " });
    expect(emptyQuestion.isError).toBe(true);
    expect((emptyQuestion.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");

    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x09, 0xff, 0xd9]) });
    await waitFor(() => fixture.bridge.eyeStatus().daemon.frameRing.frames >= 2, 2000, "clip frames");
    const clip = await callTool(server, "eye_clip", { seconds: 10, maxKeyframes: 2, includeFrames: true });
    expect(clip.isError).toBe(false);
    expect(textOf(clip)).toContain("Keyframe 1");
    expect(clip.content.some((block) => block.type === "image" && block.mimeType === "image/jpeg")).toBe(true);
    const clipStructured = clip.structuredContent as { keyframes: Array<Record<string, unknown>> };
    expect(clipStructured.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(clipStructured.keyframes.every((keyframe) => !("dataBase64" in keyframe))).toBe(true);
    const invalidClip = await callTool(server, "eye_clip", { seconds: 0 });
    expect(invalidClip.isError).toBe(true);
    expect((invalidClip.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");

    const invalidVideo = await callTool(server, "eye_video", { seconds: 60, fps: 10 });
    expect(invalidVideo.isError).toBe(true);
    expect((invalidVideo.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    const video = await callTool(server, "eye_video", { seconds: 2, fps: 1, includeData: true });
    expect(video.isError).toBe(false);
    expect(textOf(video)).toContain("Exported MP4");
    expect(textOf(video)).toContain("Embedded MP4 bytes");
    const resource = video.content.find((block) => block.type === "resource");
    expect(resource).toBeDefined();
    if (resource !== undefined && resource.type === "resource") {
      expect(resource.resource.mimeType).toBe("video/mp4");
      expect(resource.resource.uri.startsWith("file://")).toBe(true);
      expect(typeof resource.resource.blob).toBe("string");
    }
    expect(video.structuredContent).toMatchObject({ dataEmbedded: true, mimeType: "video/mp4" });
    expect("dataBase64" in (video.structuredContent as Record<string, unknown>)).toBe(false);

    const runningStatus = await callTool(server, "eye_status");
    expect(runningStatus.isError).toBe(false);
    expect(textOf(runningStatus)).toContain("Eye daemon: running");
    expect(runningStatus.structuredContent).toMatchObject({ running: true, activeDaemons: 1 });

    const stopped = await callTool(server, "eye_stop");
    expect(stopped.isError).toBe(false);
    expect(textOf(stopped)).toContain("Stopped Eye daemon");
    expect(stopped.structuredContent).toMatchObject({ activeDaemons: 0 });
    const afterStop = await callTool(server, "eye_state");
    expect(afterStop.isError).toBe(true);
    expect((afterStop.structuredContent as { error: { code: string } }).error.code).toBe("eye_not_started");
  });
});

// Keep baseNodes referenced for future fixture edits without an unused warning.
void baseNodes;
