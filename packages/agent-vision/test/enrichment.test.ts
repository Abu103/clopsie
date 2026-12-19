import { describe, expect, it } from "vitest";
import { computeFingerprint } from "../src/image.js";
import { enrichAudio, enrichKeyframes } from "../src/enrichment.js";
import {
  FakeAsrProvider,
  FakeOcrProvider,
  LocalCaptionProvider,
  LocalOcrProvider,
  NoopOcrProvider,
  type CaptionInput,
} from "../src/providers.js";
import { detectSpeechSegments, EnergyVadProvider, FakeVadProvider, makeAudioChunk } from "../src/audio.js";
import type { Keyframe } from "../src/gate.js";
import type { TranscriptSegment, VisualFrame } from "../src/types.js";
import { silencePcm, solidFrame, toneChunk, tonePcm } from "./helpers.js";

function keyframeFor(frame: VisualFrame, id = "kf_0001", reasons: Keyframe["reasons"] = ["first"]): Keyframe {
  return {
    id,
    frameId: frame.id,
    tMs: frame.tMs,
    width: frame.width,
    height: frame.height,
    reasons,
    fingerprint: computeFingerprint({ width: frame.width, height: frame.height, data: frame.rgba }),
  };
}

function captionInput(overrides: Partial<CaptionInput> = {}): CaptionInput {
  return {
    keyframeId: "kf_0001",
    frameId: "f1",
    tMs: 12_961,
    ocrText: "",
    ...overrides,
  };
}

describe("local caption and OCR providers", () => {
  it("prefers OCR text, then a11y text, then moment caption, then app, then a timestamp", () => {
    const provider = new LocalCaptionProvider();
    expect(provider.caption(captionInput({ ocrText: "Save changes", a11yText: "a11y", momentCaption: "moment" }))).toBe(
      "Save changes",
    );
    expect(provider.caption(captionInput({ a11yText: "Notifications", momentCaption: "moment" }))).toBe(
      "Notifications",
    );
    expect(provider.caption(captionInput({ momentCaption: "Clicks here (no narration at this moment)" }))).toBe(
      "Clicks here (no narration at this moment)",
    );
    expect(provider.caption(captionInput({ appLabel: "Settings" }))).toBe("Settings");
    expect(provider.caption(captionInput({ packageName: "com.android.settings" }))).toBe(
      "Screen of com.android.settings",
    );
    expect(provider.caption(captionInput())).toBe("Screen update at 00:12.961");
    const short = new LocalCaptionProvider({ maxChars: 16 }).caption(captionInput({ ocrText: "Open network settings" }));
    expect(short).toBe("Open network...");
    expect(short.length).toBeLessThanOrEqual(16);
  });

  it("defaults OCR to no engine and supports an injected local recognizer and fakes", async () => {
    const frame = solidFrame("f1", 0, [1, 2, 3]);
    const none = new LocalOcrProvider();
    expect(await none.recognize(frame)).toMatchObject({ text: "", engine: "local:none" });
    const local = new LocalOcrProvider(() => "Local text", "local:test");
    expect(await local.recognize(frame)).toMatchObject({ text: "Local text", engine: "local:test" });
    const fake = new FakeOcrProvider({ f1: "Fake text" }, "fake:test");
    expect(await fake.recognize(frame)).toEqual({ text: "Fake text", engine: "fake:test" });
    expect(fake.calls).toEqual(["f1"]);
    expect(await new NoopOcrProvider().recognize()).toMatchObject({ text: "" });
  });
});

describe("keyframe enrichment", () => {
  it("runs OCR per keyframe, uses cache, and captions from OCR", async () => {
    const f1 = solidFrame("f1", 0, [0, 0, 0], 16, 12);
    const f2 = solidFrame("f2", 1000, [255, 255, 255], 16, 12);
    const framesById = new Map<string, VisualFrame>([
      ["f1", f1],
      ["f2", f2],
    ]);
    const ocr = new FakeOcrProvider({ f1: "Home", f2: "Settings" });
    const enriched = await enrichKeyframes(
      [keyframeFor(f1, "kf_0001"), keyframeFor(f2, "kf_0002", ["visual_change"])],
      framesById,
      { ocrProvider: ocr, captionProvider: new LocalCaptionProvider() },
    );
    expect(ocr.calls).toEqual(["f1", "f2"]);
    expect(enriched).toHaveLength(2);
    expect(enriched[0]).toMatchObject({
      id: "kf_0001",
      frameId: "f1",
      caption: "Home",
      ocrText: "Home",
      captionEngine: "local:caption",
    });
    expect(enriched[0].ocr.engine).toBe("fake:ocr");
    expect(enriched[1].caption).toBe("Settings");

    const cached = await enrichKeyframes(
      [keyframeFor(f1, "kf_0001")],
      framesById,
      {
        ocrProvider: new FakeOcrProvider(() => "should not run"),
        captionProvider: new LocalCaptionProvider(),
        ocrCache: new Map([["f1", { text: "Cached text", engine: "cache" }]]),
      },
    );
    expect(cached[0].ocrText).toBe("Cached text");
    expect(cached[0].caption).toBe("Cached text");
  });

  it("uses nearby accessibility text and moment captions for captions", async () => {
    const frame = solidFrame("f1", 12_961, [0, 0, 0], 16, 12, {
      momentCaption: "Clicks here (no narration at this moment)",
    });
    const framesById = new Map([["f1", frame]]);
    const withA11y = await enrichKeyframes([keyframeFor(frame)], framesById, {
      ocrProvider: new NoopOcrProvider(),
      captionProvider: new LocalCaptionProvider(),
      a11yEvents: [{ tMs: 12_500, kind: "snapshot", text: "Wi-Fi list" }],
    });
    expect(withA11y[0].caption).toBe("Wi-Fi list");
    expect(withA11y[0].a11yText).toBe("Wi-Fi list");

    const withMoment = await enrichKeyframes([keyframeFor(frame)], framesById, {
      ocrProvider: new NoopOcrProvider(),
      captionProvider: new LocalCaptionProvider(),
      a11yEvents: [],
    });
    expect(withMoment[0].caption).toBe("Clicks here (no narration at this moment)");
    expect(withMoment[0].ocrText).toBe("");
  });
});

describe("VAD and streaming ASR enrichment", () => {
  it("detects speech regions in 16 kHz PCM and merges short pauses", () => {
    const chunks = [
      makeAudioChunk(0, silencePcm(200)),
      makeAudioChunk(200, tonePcm(400, 8000, 440)),
      makeAudioChunk(600, silencePcm(500)),
      makeAudioChunk(1100, tonePcm(300, 8000, 440)),
      makeAudioChunk(1400, silencePcm(600)),
      makeAudioChunk(2000, tonePcm(60, 8000, 440)),
    ];
    const segments = detectSpeechSegments(chunks, {
      thresholdDbfs: -40,
      minSpeechMs: 100,
      minSilenceMs: 250,
      padMs: 0,
    });
    expect(segments).toEqual([
      { startMs: 200, endMs: 600 },
      { startMs: 1100, endMs: 1400 },
    ]);
    const provider = new EnergyVadProvider({ padMs: 0 });
    expect(provider.detect(chunks)).toEqual(segments);
    const short = detectSpeechSegments([makeAudioChunk(0, tonePcm(60, 8000, 440))], {
      thresholdDbfs: -40,
      minSpeechMs: 100,
      padMs: 0,
    });
    expect(short).toEqual([]);
  });

  it("streams ASR chunks and returns timestamped segments", async () => {
    const provider = new FakeAsrProvider({
      emitPartials: true,
      segments: [
        { startMs: 100, endMs: 600, text: "hello world" },
        { startMs: 700, endMs: 900, text: "again" },
      ],
    });
    const chunks = [toneChunk(0, 500), toneChunk(500, 500)];
    const speech = await enrichAudio(chunks, { asrProvider: provider });
    expect(speech.asrProvider).toBe("fake:asr");
    expect(speech.vadProvider).toBe("local:energy-vad");
    expect(speech.transcriptSource).toBe("asr");
    expect(speech.transcript.map((segment) => [segment.startMs, segment.endMs, segment.text, segment.source])).toEqual([
      [100, 600, "hello world", "asr"],
      [700, 900, "again", "asr"],
    ]);
    expect(speech.asrPartials).toHaveLength(2);
    expect(speech.asrPartials[0]).toMatchObject({ tMs: 500, text: "hello world", final: false });
    expect(speech.asrPartials[1]).toMatchObject({ tMs: 1000, text: "again", final: true });
    expect(speech.vadSegments.length).toBeGreaterThan(0);
  });

  it("falls back to existing transcript segments when audio has no ASR result", async () => {
    const existing: TranscriptSegment[] = [{ startMs: 100, endMs: 900, text: "existing text", source: "transcript" }];
    const speech = await enrichAudio([], { existingTranscript: existing });
    expect(speech.transcriptSource).toBe("transcript");
    expect(speech.asrProvider).toBe("none");
    expect(speech.vadSegments).toEqual([]);
    expect(speech.transcript).toEqual([{ startMs: 100, endMs: 900, text: "existing text", source: "transcript" }]);

    const withNoopAsr = await enrichAudio([toneChunk(0, 200)], { existingTranscript: existing });
    expect(withNoopAsr.transcriptSource).toBe("transcript");
    expect(withNoopAsr.transcript[0].text).toBe("existing text");
  });

  it("uses fake VAD output and rejects invalid audio rates", async () => {
    const vad = new FakeVadProvider([{ startMs: 0, endMs: 400 }]);
    const speech = await enrichAudio([toneChunk(0, 500)], { vadProvider: vad });
    expect(speech.vadProvider).toBe("fake:vad");
    expect(speech.vadSegments).toEqual([{ startMs: 0, endMs: 400 }]);
    expect(vad.calls).toHaveLength(1);

    const badChunk = { tMs: 0, sampleRate: 8000, channels: 1, pcm: tonePcm(100) } as unknown as ReturnType<typeof toneChunk>;
    await expect(enrichAudio([badChunk], {})).rejects.toMatchObject({ code: "invalid_audio" });
  });
});
