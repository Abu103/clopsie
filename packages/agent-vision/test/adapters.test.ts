import { describe, expect, it } from "vitest";
import {
  AstraAdapter,
  FakeAdapterTransport,
  FakeAstraAdapter,
  FakeGeminiLiveAdapter,
  FakeLocalModelAdapter,
  GeminiLiveAdapter,
  LocalModelAdapter,
  type AstraPreparedRequest,
  type GeminiLivePreparedRequest,
  type LocalModelPreparedRequest,
  type ModelContext,
} from "../src/adapters.js";
import { VisionError } from "../src/errors.js";
import { decodeJpeg } from "../src/image.js";
import { solidFrame, toneChunk } from "./helpers.js";

function makeContext(options: { videoReference?: boolean; frames?: number } = {}): ModelContext {
  const count = options.frames ?? 5;
  const times = [0, 400, 1000, 1500, 2600, 4000];
  const keyframes = [];
  for (let i = 0; i < count; i += 1) {
    const frame = solidFrame(`frame_${i}`, times[i % times.length], [200, 20, 20], 64, 48);
    keyframes.push({
      id: `kf_${i + 1}`,
      tMs: frame.tMs,
      width: frame.width,
      height: frame.height,
      rgba: frame.rgba,
      caption: `Caption ${i + 1}`,
      ocrText: `Text ${i + 1}`,
    });
  }
  const context: ModelContext = {
    timeline: [],
    events: [],
    keyframes,
    audio: [toneChunk(0, 500), toneChunk(500, 500)],
    metadata: {},
  };
  if (options.videoReference !== false) {
    context.videoReference = { id: "rec-1", kind: "arec", durationMs: 30_000 };
  }
  return context;
}

function expectVisionError(error: unknown, code: string): VisionError {
  expect(error).toBeInstanceOf(VisionError);
  expect((error as VisionError).code).toBe(code);
  return error as VisionError;
}

describe("Astra adapter", () => {
  it("prepares native audio, thumbnails, and a video_read tool call with an input video reference", () => {
    const adapter = new AstraAdapter({ model: "astra-test" });
    const plan = adapter.prepare(makeContext());
    expect(plan.adapter).toBe("astra");
    expect(plan.kind).toBe("astra");
    expect(plan.uploads).toBe(true);
    expect(plan.explicitActionRequired).toBe(true);
    expect(plan.stats).toMatchObject({ model: "astra-test", thumbnails: 5, audioMs: 1000, videoRead: true });
    const request = plan.request as AstraPreparedRequest;
    expect(request.adapter).toBe("astra");
    expect(request.model).toBe("astra-test");
    expect(request.native_audio).not.toBeNull();
    expect(request.native_audio?.sampleRate).toBe(16000);
    expect(request.native_audio?.channels).toBe(1);
    expect(request.native_audio?.durationMs).toBe(1000);
    expect(request.native_audio?.mimeType).toBe("audio/pcm;rate=16000");
    expect(Buffer.from(request.native_audio?.dataBase64 ?? "", "base64").byteLength).toBe(32_000);
    expect(request.thumbnails).toHaveLength(5);
    for (const thumbnail of request.thumbnails) {
      expect(thumbnail.mimeType).toBe("image/jpeg");
      expect(thumbnail.dataBase64.length).toBeGreaterThan(20);
      const decoded = decodeJpeg(Buffer.from(thumbnail.dataBase64, "base64"));
      expect(decoded.width).toBe(64);
      expect(decoded.height).toBe(48);
    }
    expect(request.tools[0].name).toBe("video_read");
    expect(request.tool_calls).toHaveLength(1);
    expect(request.tool_calls[0].name).toBe("video_read");
    expect(request.tool_calls[0].arguments.input_video_reference).toEqual({
      id: "rec-1",
      kind: "arec",
      durationMs: 30_000,
    });
    expect(JSON.stringify(request)).not.toContain("videoBase64");
  });

  it("requires an input video reference and enforces size limits", () => {
    const adapter = new AstraAdapter();
    expectVisionError(
      (() => {
        try {
          return adapter.prepare(makeContext({ videoReference: false }));
        } catch (error) {
          return error;
        }
      })(),
      "invalid_argument",
    );
    expect(() => adapter.prepare({ ...makeContext({ videoReference: false }), videoReference: { id: " " } })).toThrowError(
      VisionError,
    );
    expect(() => new AstraAdapter({ maxPayloadBytes: 10 }).prepare(makeContext())).toThrowError(VisionError);
    expect(() => new AstraAdapter({ maxAudioMs: 100 }).prepare(makeContext())).toThrowError(/limit/);
    const fromOptions = new AstraAdapter({ inputVideoReference: { id: "artifact-9", kind: "artifact" } }).prepare(
      makeContext({ videoReference: false }),
    );
    expect((fromOptions.request as AstraPreparedRequest).tool_calls[0].arguments.input_video_reference.id).toBe("artifact-9");
  });

  it("never invokes without explicit action or a transport", async () => {
    const adapter = new AstraAdapter();
    const plan = adapter.prepare(makeContext());
    const transport = new FakeAdapterTransport({ body: { text: "astra says hi" } });
    await expect(adapter.invoke(plan, { explicit: false, transport })).rejects.toMatchObject({
      code: "explicit_action_required",
    });
    expect(transport.requests).toHaveLength(0);
    await expect(adapter.invoke(plan, { explicit: true })).rejects.toMatchObject({ code: "transport_unavailable" });
    const response = await adapter.invoke(plan, { explicit: true, transport });
    expect(response).toMatchObject({ adapter: "astra", ok: true, text: "astra says hi" });
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]).toMatchObject({ adapter: "astra", kind: "astra", uploads: true });
  });
});

describe("Gemini Live adapter", () => {
  it("throttles frames to 1 FPS at 768x768 and attaches 16 kHz audio chunks", () => {
    const adapter = new GeminiLiveAdapter();
    const plan = adapter.prepare(makeContext());
    expect(plan.kind).toBe("gemini-live");
    expect(plan.uploads).toBe(true);
    expect(plan.stats).toMatchObject({
      inputFrames: 5,
      sentFrames: 3,
      droppedFrames: 2,
      width: 768,
      height: 768,
      minFrameIntervalMs: 1000,
      audioChunks: 2,
      audioMs: 1000,
    });
    const request = plan.request as GeminiLivePreparedRequest;
    expect(request.throttle).toEqual({
      maxFps: 1,
      minFrameIntervalMs: 1000,
      width: 768,
      height: 768,
      inputFrames: 5,
      sentFrames: 3,
      droppedFrames: 2,
    });
    expect(request.realtimeInput.mediaChunks).toHaveLength(3);
    expect(request.realtimeInput.mediaChunks.map((chunk) => chunk.tMs)).toEqual([0, 1000, 2600]);
    for (const chunk of request.realtimeInput.mediaChunks) {
      expect(chunk.mimeType).toBe("image/jpeg");
      expect(chunk.width).toBe(768);
      expect(chunk.height).toBe(768);
      const decoded = decodeJpeg(Buffer.from(chunk.dataBase64, "base64"));
      expect(decoded.width).toBe(768);
      expect(decoded.height).toBe(768);
      const corner = decoded.data.subarray(0, 3);
      expect(Math.max(corner[0], corner[1], corner[2])).toBeLessThan(60);
      const center = (384 * 768 + 384) * 4;
      expect(decoded.data[center]).toBeGreaterThan(150);
    }
    expect(request.realtimeInput.audioChunks).toHaveLength(2);
    expect(request.realtimeInput.audioChunks[0]).toMatchObject({
      tMs: 0,
      durationMs: 500,
      mimeType: "audio/pcm;rate=16000",
      sampleRate: 16000,
      channels: 1,
    });
    expect(Buffer.from(request.realtimeInput.audioChunks[0].dataBase64, "base64").byteLength).toBe(16_000);
  });

  it("rejects faster-than-1-FPS configuration and enforces explicit invocation", async () => {
    const context = makeContext();
    expect(() => new GeminiLiveAdapter({ minFrameIntervalMs: 500 }).prepare(context)).toThrowError(/1 FPS/);
    expect(() => new GeminiLiveAdapter({ frameSizePx: 1024 }).prepare(context)).toThrowError(VisionError);
    expect(() => new GeminiLiveAdapter({ jpegQuality: 0 }).prepare(context)).toThrowError(VisionError);

    const adapter = new GeminiLiveAdapter();
    const plan = adapter.prepare(context);
    const transport = new FakeAdapterTransport({ body: { text: "live reply" } });
    await expect(adapter.invoke(plan, { explicit: false, transport })).rejects.toMatchObject({
      code: "explicit_action_required",
    });
    expect(transport.requests).toHaveLength(0);
    await expect(adapter.invoke(plan, { explicit: true })).rejects.toMatchObject({ code: "transport_unavailable" });
    const response = await adapter.invoke(plan, { explicit: true, transport });
    expect(response).toMatchObject({ adapter: "gemini-live", ok: true, text: "live reply" });
    expect(transport.requests[0]).toMatchObject({ adapter: "gemini-live", kind: "gemini-live", uploads: true });
  });
});

describe("local model adapter and fakes", () => {
  it("prepares a local-only request and invokes an injected runner only explicitly", async () => {
    const context = makeContext();
    const captured: LocalModelPreparedRequest[] = [];
    const adapter = new LocalModelAdapter({
      model: "local-test",
      runner: (request) => {
        captured.push(request);
        return { text: "local answer" };
      },
    });
    const plan = adapter.prepare(context);
    expect(plan).toMatchObject({ adapter: "local", kind: "local", uploads: false, explicitActionRequired: true });
    const request = plan.request as LocalModelPreparedRequest;
    expect(request.model).toBe("local-test");
    expect(request.images).toHaveLength(5);
    expect(request.images[0]).toMatchObject({ mimeType: "image/jpeg", width: 64, height: 48 });
    expect(request.audio).not.toBeNull();
    expect(request.audio?.durationMs).toBe(1000);
    expect(request.audio?.sampleRate).toBe(16000);

    await expect(adapter.invoke(plan, { explicit: false })).rejects.toMatchObject({ code: "explicit_action_required" });
    expect(captured).toHaveLength(0);
    const response = await adapter.invoke(plan, { explicit: true });
    expect(response).toMatchObject({ adapter: "local", ok: true, text: "local answer", structured: { local: true } });
    expect(captured).toHaveLength(1);
    expect(captured[0].images).toHaveLength(5);

    const noRunner = new LocalModelAdapter();
    const noRunnerPlan = noRunner.prepare(context);
    await expect(noRunner.invoke(noRunnerPlan, { explicit: true })).rejects.toMatchObject({
      code: "transport_unavailable",
    });
  });

  it("provides in-memory fakes for all three adapters and transports", async () => {
    const context = makeContext();
    const fakeAstra = new FakeAstraAdapter({ responseText: "fake astra" });
    const astraPlan = fakeAstra.prepare(context);
    expect(astraPlan).toMatchObject({ adapter: "fake:astra", kind: "astra", uploads: true });
    await expect(fakeAstra.invoke(astraPlan, { explicit: false })).rejects.toMatchObject({
      code: "explicit_action_required",
    });
    const astraResponse = await fakeAstra.invoke(astraPlan, { explicit: true });
    expect(astraResponse).toMatchObject({ adapter: "fake:astra", ok: true, text: "fake astra" });
    expect(fakeAstra.preparedContexts).toHaveLength(1);

    const fakeLive = new FakeGeminiLiveAdapter();
    const livePlan = fakeLive.prepare(context);
    expect(livePlan).toMatchObject({ kind: "gemini-live", uploads: true });
    expect((await fakeLive.invoke(livePlan, { explicit: true })).text).toContain("gemini-live");

    const fakeLocal = new FakeLocalModelAdapter();
    const localPlan = fakeLocal.prepare(context);
    expect(localPlan).toMatchObject({ kind: "local", uploads: false });

    const transport = new FakeAdapterTransport({ body: { text: "remote ok" } });
    const result = await transport.send({
      adapter: "x",
      kind: "astra",
      uploads: true,
      request: {},
      summary: "s",
    });
    expect(result).toEqual({ body: { text: "remote ok" }, ok: undefined, status: undefined });
    expect(transport.requests).toHaveLength(1);
  });
});
