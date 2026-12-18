import { describe, expect, it } from "vitest";
import {
  AnalysisInputError,
  analyzeInput,
  assertAnalysisInputAllowed,
  buildAnalysisPrompt,
  createMemorySecretProvider,
  extractArecMetadataForPrompt,
  type FetchLike,
  type FetchLikeResponse,
  type ProviderConfig,
} from "../src/index.js";

const API_KEY = "sk-analysis-secret-1234567890";

function jsonResponse(status: number, body: unknown): FetchLikeResponse {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

const config: ProviderConfig = {
  protocol: "openai-chat-completions",
  endpoint: "https://api.example.test/v1",
  model: "demo-model",
  secretRef: "DEMO_KEY",
};

const arecMetadata = {
  metadata: {
    recording_id: "2026-11-29-145827",
    edition: "clopsie-cli",
    mode: "local",
    compiler: "clopsie 0.1.0 --local",
    mediaType: "video/mp4",
    title: "Screen recording",
    createdAt: "2026-11-29T09:29:02.411Z",
    duration_ms: 30000,
    capture: { x: 0, y: 0, width: 1920, height: 1080 },
    transcription: { engine: "none", language: null, failed: null },
    planner: { used: "rules", model: null, fallback: null },
  },
  status: { stage: "ready", message: "Ready" },
  transcript: {
    through_ms: 30000,
    engine: "none",
    segments: [{ start_ms: 1000, end_ms: 2000, text: "This button is broken" }],
    gaps: [],
  },
  keyMoments: [
    {
      t_ms: 12961,
      frame_at_ms: 12964,
      caption: "Clicks Save",
      source: "click",
      x: 0.15,
      y: 0.45,
      frame_url: "frames/000000012961.jpg",
    },
  ],
  captureGaps: ["No audio track"],
};

describe("analysis input guard", () => {
  it("accepts visible text", () => {
    const normalized = assertAnalysisInputAllowed({ kind: "text", text: "Visible text" });
    expect(normalized).toEqual({ kind: "text", text: "Visible text" });
  });

  it("accepts AREC metadata objects and JSON string metadata only", () => {
    const normalized = assertAnalysisInputAllowed({ kind: "arec-metadata", metadata: arecMetadata });
    expect(normalized.kind).toBe("arec-metadata");

    const fromString = assertAnalysisInputAllowed({
      kind: "arec-metadata",
      metadata: JSON.stringify({ title: "Short", transcript: "Spoken text" }),
    });
    expect(fromString).toEqual({
      kind: "arec-metadata",
      metadata: { title: "Short", transcript: "Spoken text" },
    });
  });

  it("rejects MP4 and binary video paths or payloads explicitly", () => {
    const cases: unknown[] = [
      { kind: "video", path: "recording.mp4" },
      { kind: "mp4" },
      { kind: "file", path: "recording.mp4" },
      { kind: "binary", bytes: new Uint8Array([0, 1, 2]) },
      { kind: "text", text: "Visible text", path: "recording.mp4" },
      { kind: "text", text: "Visible text", video: "recording.mp4" },
      { kind: "text", text: "data:video/mp4;base64,AAAA" },
      { kind: "text", text: "\u0000\u0000\u0000\u0018ftypisom\u0000\u0000\u0002\u0000" },
      { kind: "arec-metadata", metadata: { videoPath: "recording.mp4" } },
      { kind: "arec-metadata", metadata: { video: "recording.mp4" } },
      { kind: "arec-metadata", metadata: { videoBytes: new Uint8Array([1, 2, 3]) } },
      { kind: "arec-metadata", metadata: { transcript: { segments: [{ text: "ok", bytes: new Uint8Array([1]) }] } } },
      { kind: "arec-metadata", metadata: { blob: "AAAA" } },
      { kind: "arec-metadata", metadata: "\u0000\u0000\u0000\u0018ftypisom" },
      { kind: "arec-metadata", metadata: new Uint8Array([0, 0, 0, 24]) },
      new Uint8Array([0, 0, 0, 24]),
      "recording.mp4",
    ];
    for (const input of cases) {
      expect(() => assertAnalysisInputAllowed(input)).toThrow(AnalysisInputError);
      expect(() => assertAnalysisInputAllowed(input)).toThrow(/video|binary|not accepted|rejected/i);
    }
  });

  it("rejects empty, unknown-kind, oversized, and non-JSON inputs", () => {
    expect(() => assertAnalysisInputAllowed({ kind: "text", text: "   " })).toThrow(/empty/);
    expect(() => assertAnalysisInputAllowed({ kind: "audio", data: "x" })).toThrow(/not accepted/);
    expect(() => assertAnalysisInputAllowed({ kind: "arec-metadata", metadata: "{not json" })).toThrow(
      /JSON object/,
    );
    expect(() => assertAnalysisInputAllowed({ kind: "text", text: "abcdef" }, { maxInputChars: 5 })).toThrow(
      /too large/,
    );
  });

  it("builds a prompt from visible text or whitelisted AREC metadata only", () => {
    const textPrompt = buildAnalysisPrompt({ kind: "text", text: "Visible transcript text" });
    expect(textPrompt.inputKind).toBe("text");
    expect(textPrompt.inputCharacters).toBe("Visible transcript text".length);
    expect(textPrompt.messages[0]?.role).toBe("system");
    expect(textPrompt.messages[0]?.content).toContain("visible text or AREC metadata");
    expect(textPrompt.messages[1]?.content).toContain("Visible transcript text");

    const metadataPrompt = buildAnalysisPrompt({ kind: "arec-metadata", metadata: arecMetadata });
    expect(metadataPrompt.inputKind).toBe("arec-metadata");
    const content = metadataPrompt.messages[1]?.content ?? "";
    expect(content).toContain("Screen recording");
    expect(content).toContain("This button is broken");
    expect(content).toContain("Clicks Save");
    expect(content).toContain("2026-11-29-145827");
    expect(content).not.toContain("video/mp4");

    const extracted = extractArecMetadataForPrompt(arecMetadata);
    expect(extracted.recordingId).toBe("2026-11-29-145827");
    expect(extracted.durationMs).toBe(30000);
    expect(extracted.keyMoments).toHaveLength(1);
    expect(extracted.mediaType).toBeUndefined();
  });
});

describe("analyzeInput", () => {
  it("analyzes visible text through the configured provider without key leakage", async () => {
    let capturedBody = "";
    const fakeFetch: FetchLike = async (_url, init) => {
      capturedBody = init.body ?? "";
      return jsonResponse(200, {
        model: "demo-model",
        choices: [{ message: { content: "A short summary" }, finish_reason: "stop" }],
      });
    };
    const result = await analyzeInput(
      config,
      { kind: "text", text: "The dialog does not close when I click Cancel." },
      { fetch: fakeFetch, secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }) },
    );
    expect(result.text).toBe("A short summary");
    expect(result.protocol).toBe("openai-chat-completions");
    expect(result.inputKind).toBe("text");
    expect(result.inputCharacters).toBe("The dialog does not close when I click Cancel.".length);
    expect(capturedBody).toContain("The dialog does not close when I click Cancel.");
    expect(capturedBody).not.toContain(API_KEY);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it("analyzes AREC metadata and never sends video paths or binaries", async () => {
    let capturedBody = "";
    const fakeFetch: FetchLike = async (_url, init) => {
      capturedBody = init.body ?? "";
      return jsonResponse(200, {
        choices: [{ message: { content: "Bug summary" } }],
      });
    };
    const result = await analyzeInput(
      config,
      { kind: "arec-metadata", metadata: arecMetadata },
      { fetch: fakeFetch, secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }) },
    );
    expect(result.text).toBe("Bug summary");
    expect(result.inputKind).toBe("arec-metadata");
    expect(capturedBody).toContain("This button is broken");
    expect(capturedBody).not.toContain("video/mp4");
  });

  it("rejects video/binary input before resolving secrets or calling fetch", async () => {
    let fetchCalled = false;
    let secretRead = false;
    const fakeFetch: FetchLike = async () => {
      fetchCalled = true;
      return jsonResponse(200, {});
    };
    const secrets = {
      getSecret(): string {
        secretRead = true;
        return API_KEY;
      },
    };
    await expect(
      analyzeInput(
        config,
        { kind: "video", path: "/tmp/recording.mp4" },
        { fetch: fakeFetch, secretProvider: secrets },
      ),
    ).rejects.toMatchObject({ code: "analysis-input-rejected" });
    expect(fetchCalled).toBe(false);
    expect(secretRead).toBe(false);
  });
});
