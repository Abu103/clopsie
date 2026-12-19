import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BridgeNode } from "../src/protocol.js";
import { BridgeError } from "../src/errors.js";
import type { EyeOcrProvider } from "../src/eye-ocr.js";
import type { EyeVideoEncodeInput, EyeVideoEncoder } from "../src/eye-video.js";
import {
  McpServer,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpToolResult,
} from "../src/mcp-server.js";
import { MockBridge, MOCK_SNAPSHOT_NODES } from "../src/mock-bridge.js";
import { delay, makeTempDir, setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

const fixtures: BridgeFixture[] = [];
const extraDirs: string[] = [];

async function makeFixture(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const fixture = await setupBridge(options);
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
  for (const dir of extraDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function expectBridgeError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).code).toBe(code);
    return;
  }
  throw new Error(`expected BridgeError ${code}`);
}

function tapHandler(
  ensureMock: () => MockBridge,
  labelPrefix = "Done",
  count: { value: number } = { value: 0 },
): NonNullable<SetupBridgeOptions["mock"]>["actionHandler"] {
  return async (action) => {
    if (action.action === "tap" && action.ref === "n2") {
      count.value += 1;
      const label = `${labelPrefix} ${count.value}`;
      await ensureMock().pushDiff(
        [
          {
            ref: "n2",
            role: "button",
            label,
            text: label,
            flags: ["clickable", "enabled"],
            bounds: [48, 1900, 672, 2010],
            parent: "n1",
          },
        ],
        [],
      );
    }
    return { ok: true };
  };
}

describe("Eye lifecycle, state, watch, act, and clip over the loopback mock bridge", () => {
  it("starts at eye_start, materializes state, watches, settles actions, clips, and stops cleanly", async () => {
    let mockRef: MockBridge | null = null;
    const fixture = await makeFixture({
      mock: {
        actionHandler: tapHandler(() => mockRef as MockBridge),
      },
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 500 } },
    });
    mockRef = fixture.mock;
    await fixture.bridge.connect();

    expectBridgeError(() => fixture.bridge.eyeState(), "eye_not_started");
    expect(fixture.bridge.eyeStatus().running).toBe(false);

    const started = await fixture.bridge.eyeStart();
    expect(started.running).toBe(true);
    expect(started.alreadyRunning).toBe(false);
    expect(started.subscription.includeScreenshots).toBe(true);
    expect(started.daemon.hasState).toBe(true);
    expect(started.state?.app.package).toBe("com.clopsie.mock");
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.frameRing.frames ?? 0) >= 1,
      3000,
      "seed screenshot frame",
    );

    const again = await fixture.bridge.eyeStart();
    expect(again.alreadyRunning).toBe(true);

    let state = fixture.bridge.eyeState().state;
    expect(state.app.package).toBe("com.clopsie.mock");
    expect(state.focused).toBeNull();
    expect(state.visibleText).toEqual(expect.arrayContaining(["Home", "Save", "Search"]));
    const saveNode = state.interactive.find((node) => node.phoneRef === "n2");
    const searchNode = state.interactive.find((node) => node.phoneRef === "n3");
    expect(saveNode?.ref).toBe("e2");
    expect(searchNode?.ref).toBe("e3");
    expect(state.interactive.map((node) => node.ref)).toEqual(["e2", "e3"]);
    expect(state.frame?.seq).toBeGreaterThanOrEqual(2);

    await fixture.mock.pushEvent({ event: "focus", detail: { ref: "n3" } });
    await waitFor(
      () => fixture.bridge.eyeState().state.focused?.phoneRef === "n3",
      2000,
      "focus event materialized",
    );
    state = fixture.bridge.eyeState().state;
    expect(state.focused?.ref).toBe("e3");

    const revisionBeforeDiff = state.revision;
    await fixture.mock.pushDiff(
      [
        {
          ref: "n2",
          role: "button",
          label: "Renamed",
          text: "Renamed",
          flags: ["clickable", "enabled"],
          bounds: [48, 1900, 672, 2010],
          parent: "n1",
        },
      ],
      [],
    );
    await waitFor(
      () => fixture.bridge.eyeState().state.interactive.some((node) => node.label === "Renamed"),
      2000,
      "diff materialized",
    );
    const watched = await fixture.bridge.eyeWatch(undefined, {
      sinceRevision: revisionBeforeDiff,
      timeoutMs: 1000,
    });
    expect(watched.changed).toBe(true);
    expect(watched.timedOut).toBe(false);
    expect(watched.diff?.updated.find((item) => item.ref === "e2")?.changes).toEqual(
      expect.arrayContaining(["label", "text"]),
    );

    const currentRevision = fixture.bridge.eyeState().state.revision;
    const timeout = await fixture.bridge.eyeWatch(undefined, { sinceRevision: currentRevision, timeoutMs: 25 });
    expect(timeout.changed).toBe(false);
    expect(timeout.timedOut).toBe(true);
    expect(timeout.diff).toBeNull();

    const eventWait = fixture.bridge.eyeWatch(undefined, { timeoutMs: 1000 });
    await delay(10);
    await fixture.mock.pushEvent({ event: "content", detail: { ref: "n2" } });
    const eventChange = await eventWait;
    expect(eventChange.changed).toBe(true);
    expect(eventChange.diff?.events).toHaveLength(1);

    const acted = await fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e2" });
    expect(acted.settled).toBe(true);
    expect(acted.timedOut).toBe(false);
    expect(acted.changed).toBe(true);
    expect(acted.action).toMatchObject({ ok: true, action: "tap" });
    expect(acted.diff?.updated.find((item) => item.ref === "e2")?.node.label).toBe("Done 1");
    expect(acted.state.interactive.find((node) => node.ref === "e2")?.label).toBe("Done 1");
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({ action: "tap", ref: "n2" });
    expect(acted.elapsedMs).toBeGreaterThanOrEqual(10);

    await expect(fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e999" })).rejects.toMatchObject({
      code: "stale_ref",
    });
    await expect(
      fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e2", x: 10, y: 20 }),
    ).rejects.toMatchObject({ code: "invalid_argument" });

    await fixture.bridge.typeText(undefined, { text: "secret-password", ref: "n3" });

    const clip = fixture.bridge.eyeClip(undefined, { seconds: 30, maxKeyframes: 4, includeFrames: true });
    expect(clip.framesInWindow).toBeGreaterThanOrEqual(1);
    expect(clip.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(clip.keyframes[0].dataBase64).toBeDefined();
    expect(clip.timeline.some((entry) => entry.kind === "action" && entry.summary.includes("tap"))).toBe(true);
    const typeAction = clip.timeline.find((entry) => entry.kind === "action" && entry.action === "type");
    expect(typeAction?.summary).toContain("text redacted");
    expect(typeAction?.summary).not.toContain("secret-password");
    expect(clip.transcript.join("\n")).not.toContain("secret-password");
    expect(clip.timeline.some((entry) => entry.kind === "frame")).toBe(true);
    expect(clip.state.app.package).toBe("com.clopsie.mock");

    const status = fixture.bridge.eyeStatus();
    expect(status.running).toBe(true);
    expect(status.activeDaemons).toBe(1);
    expect(status.daemon?.ask.provider).toBe("local-extractive");
    expect(status.daemon?.stableRefs.assigned).toBeGreaterThanOrEqual(3);
    expect(status.daemon?.eventLog.entries).toBeGreaterThan(0);

    const stopped = fixture.bridge.eyeStop();
    expect(stopped.stopped).toHaveLength(1);
    expect(stopped.stopped[0].device.id).toBe(fixture.peerRecord.device.id);
    expect(stopped.activeDaemons).toBe(0);
    expect(fixture.bridge.eyeStatus().running).toBe(false);
    expectBridgeError(() => fixture.bridge.eyeState(), "eye_not_started");
    expect(fixture.bridge.getSnapshot().nodeCount).toBeGreaterThan(0);

    await fixture.bridge.eyeStart();
    const watchBeforeStop = fixture.bridge.eyeWatch(undefined, {
      sinceRevision: fixture.bridge.eyeState().state.revision,
      timeoutMs: 2000,
    });
    fixture.bridge.eyeStop();
    await expect(watchBeforeStop).rejects.toMatchObject({ code: "eye_not_started" });

    await fixture.bridge.eyeStart();
    await fixture.bridge.disconnect();
    expect(fixture.bridge.eyeStatus().running).toBe(false);
    await fixture.bridge.connect();
    const restarted = await fixture.bridge.eyeStart();
    expect(restarted.running).toBe(true);
    await fixture.bridge.eyeStop();
  });

  it("serves read-only eye_ask locally over the materialized state", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();
    const answer = await fixture.bridge.eyeAsk(undefined, "What app is open?");
    expect(answer.provider).toBe("local-extractive");
    expect(answer.answer).toContain("com.clopsie.mock");
    expect(answer.elapsedMs).toBeGreaterThanOrEqual(0);
    const buttons = await fixture.bridge.eyeAsk(undefined, "Which buttons are visible?");
    expect(buttons.answer).toContain("e2");
    expect(buttons.answer).toContain("Save");
    await expect(fixture.bridge.eyeAsk(undefined, "   ")).rejects.toMatchObject({ code: "invalid_argument" });
    await fixture.bridge.eyeStop();
  });
});

function fakeEncoder(): EyeVideoEncoder & { calls: EyeVideoEncodeInput[] } {
  const calls: EyeVideoEncodeInput[] = [];
  const payload = Buffer.from([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
  ]);
  return {
    name: "fake-mp4",
    calls,
    async encode(input) {
      calls.push(input);
      await writeFile(input.outputPath, payload);
    },
  };
}

describe("Eye OCR and MCP tools over the loopback mock bridge", () => {
  it("caches OCR by region hash across pushed screenshots", async () => {
    const calls: string[] = [];
    const ocrProvider: EyeOcrProvider = {
      name: "test-ocr",
      recognize(input) {
        calls.push(input.data.toString("hex"));
        return [
          {
            text: input.data[4] === 1 ? "First OCR" : "Second OCR",
            bounds: [1, 2, 30, 40],
            confidence: 0.8,
          },
        ];
      },
    };
    const fixture = await makeFixture({ bridge: { eye: { ocrProvider } } });
    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0) >= 1,
      3000,
      "initial capture OCR",
    );
    const initialCalls = calls.length;
    expect(initialCalls).toBe(1);
    expect(fixture.bridge.eyeState().state.ocrText.length).toBeGreaterThanOrEqual(1);
    const completedAfterSeed = fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0;

    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ data: frame });
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0) >= completedAfterSeed + 1,
      3000,
      "new frame OCR",
    );
    expect(calls.length).toBe(2);
    expect(fixture.bridge.eyeState().state.ocrText).toContain("First OCR");
    const completedBeforeRepeat = fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0;
    await fixture.mock.pushScreenshot({ data: frame });
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.ocr.completed ?? 0) >= completedBeforeRepeat + 1,
      3000,
      "repeat frame OCR",
    );
    expect(calls.length).toBe(2);
    expect(fixture.bridge.eyeStatus().daemon?.ocr.cache.hits ?? 0).toBeGreaterThanOrEqual(1);

    const changedFrame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x09, 0x02, 0x03, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ data: changedFrame });
    await waitFor(
      () => fixture.bridge.eyeState().state.ocrText.includes("Second OCR"),
      3000,
      "changed frame OCR",
    );
    expect(calls.length).toBe(3);
    const clip = fixture.bridge.eyeClip(undefined, { seconds: 30, includeFrames: false });
    expect(clip.ocrText).toContain("Second OCR");
    expect(clip.ocr.length).toBeGreaterThanOrEqual(1);
    await fixture.bridge.eyeStop();
  });

  it("exposes all nine Eye tools through MCP with bounded content and actionable errors", async () => {
    let mockRef: MockBridge | null = null;
    const root = await makeTempDir();
    extraDirs.push(root);
    const outputDir = join(root, "videos");
    const encoder = fakeEncoder();
    const fixture = await makeFixture({
      stateDir: root,
      mock: { actionHandler: tapHandler(() => mockRef as MockBridge) },
      bridge: {
        eye: {
          settleQuietMs: 20,
          settleTimeoutMs: 500,
          video: { outputDir, encoder },
        },
      },
    });
    mockRef = fixture.mock;
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0" });
    let nextId = 1;
    const rpc = async (method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> => {
      const response = await server.handle({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) });
      if (response === null) throw new Error("expected response");
      return response;
    };
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> => {
      const response = await rpc("tools/call", { name, arguments: args });
      expect("result" in response).toBe(true);
      return (response as JsonRpcSuccess).result as McpToolResult;
    };
    const textOf = (result: McpToolResult): string =>
      result.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");

    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });
    const listed = await rpc("tools/list");
    const tools = (listed as JsonRpcSuccess).result as { tools: Array<{ name: string }> };
    expect(tools.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "eye_state",
        "eye_watch",
        "eye_act",
        "eye_clip",
        "eye_video",
        "eye_ask",
        "eye_status",
        "eye_start",
        "eye_stop",
      ]),
    );
    expect(tools.tools).toHaveLength(22);

    expect((await call("bridge_connect")).isError).toBe(false);
    const beforeStart = await call("eye_state");
    expect(beforeStart.isError).toBe(true);
    expect((beforeStart.structuredContent as { error: { code: string } }).error.code).toBe("eye_not_started");

    const started = await call("eye_start", { maxFps: 5 });
    expect(started.isError).toBe(false);
    expect(textOf(started)).toContain("Eye daemon started");
    expect(started.structuredContent).toMatchObject({ running: true, alreadyRunning: false });
    await waitFor(
      () => (fixture.bridge.eyeStatus().daemon?.frameRing.frames ?? 0) >= 1,
      3000,
      "seed frame",
    );

    const stateResult = await call("eye_state");
    expect(stateResult.isError).toBe(false);
    expect(textOf(stateResult)).toContain("Eye state rev");
    expect(textOf(stateResult)).toContain("e2 button");
    const stateContent = stateResult.structuredContent as { state: { revision: number; interactive: Array<{ ref: string; phoneRef: string }> } };
    expect(stateContent.state.interactive.find((node) => node.phoneRef === "n2")?.ref).toBe("e2");

    const askResult = await call("eye_ask", { question: "What app is open?" });
    expect(askResult.isError).toBe(false);
    expect(textOf(askResult)).toContain("Answer (local-extractive/extractive-v1");
    expect(textOf(askResult)).toContain("com.clopsie.mock");

    const actResult = await call("eye_act", { action: "tap", ref: "e2" });
    expect(actResult.isError).toBe(false);
    expect(textOf(actResult)).toContain("settled");
    expect(actResult.structuredContent).toMatchObject({ settled: true, changed: true });
    expect(textOf(actResult)).toContain("Done 1");

    const currentRevision = (actResult.structuredContent as { revision: number }).revision;
    const watchResult = await call("eye_watch", { sinceRevision: currentRevision, timeoutMs: 25 });
    expect(watchResult.isError).toBe(false);
    expect(watchResult.structuredContent).toMatchObject({ changed: false, timedOut: true });

    const clipResult = await call("eye_clip", { seconds: 30, maxKeyframes: 2, includeFrames: true });
    expect(clipResult.isError).toBe(false);
    expect(textOf(clipResult)).toContain("Eye clip last 30s");
    const images = clipResult.content.filter((block) => block.type === "image");
    expect(images.length).toBeGreaterThanOrEqual(1);
    if (images[0].type === "image") {
      expect(images[0].mimeType).toBe("image/jpeg");
      expect(images[0].data.startsWith("/9j/")).toBe(true);
    }
    const clipStructured = clipResult.structuredContent as { keyframes: Array<{ dataBase64?: string }> };
    expect(clipStructured.keyframes.length).toBeGreaterThanOrEqual(1);
    expect(clipStructured.keyframes.every((keyframe) => keyframe.dataBase64 === undefined)).toBe(true);

    const videoResult = await call("eye_video", { seconds: 10, fps: 1, includeData: true });
    expect(videoResult.isError).toBe(false);
    expect(textOf(videoResult)).toContain("Exported MP4");
    const resource = videoResult.content.find((block) => block.type === "resource");
    expect(resource).toBeDefined();
    if (resource !== undefined && resource.type === "resource") {
      expect(resource.resource.mimeType).toBe("video/mp4");
      expect(typeof resource.resource.blob).toBe("string");
      expect(resource.resource.uri.startsWith("file://")).toBe(true);
    }
    const videoStructured = videoResult.structuredContent as Record<string, unknown>;
    expect(videoStructured.dataBase64).toBeUndefined();
    expect(videoStructured.dataEmbedded).toBe(true);
    expect(encoder.calls.length).toBeGreaterThanOrEqual(1);

    const statusResult = await call("eye_status");
    expect(statusResult.isError).toBe(false);
    expect(textOf(statusResult)).toContain("Eye daemon: running");
    expect(statusResult.structuredContent).toMatchObject({ running: true, activeDaemons: 1 });

    const badAct = await call("eye_act", { action: "tap" });
    expect(badAct.isError).toBe(true);
    expect((badAct.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    const badWatch = await call("eye_watch", { sinceSeq: 1, sinceRevision: 1, timeoutMs: 10 });
    expect(badWatch.isError).toBe(true);
    expect((badWatch.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    const badAsk = await call("eye_ask", { question: "   " });
    expect(badAsk.isError).toBe(true);
    expect((badAsk.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    const badClip = await call("eye_clip", { seconds: 0 });
    expect(badClip.isError).toBe(true);
    expect((badClip.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    const badVideo = await call("eye_video", { seconds: 60, fps: 10 });
    expect(badVideo.isError).toBe(true);
    expect((badVideo.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");

    const stopped = await call("eye_stop");
    expect(stopped.isError).toBe(false);
    expect(textOf(stopped)).toContain("Stopped Eye daemon");
    expect(stopped.structuredContent).toMatchObject({ activeDaemons: 0 });
    const afterStop = await call("eye_state");
    expect(afterStop.isError).toBe(true);
    expect((afterStop.structuredContent as { error: { code: string } }).error.code).toBe("eye_not_started");
    const statusAfter = await call("eye_status");
    expect(statusAfter.isError).toBe(false);
    expect(textOf(statusAfter)).toContain("Eye daemon: not running");
  });
});
