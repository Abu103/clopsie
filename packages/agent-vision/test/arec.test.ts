import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ingestArecBundle, parseArecDocument, resolveBundleAsset } from "../src/arec.js";
import { VisionError } from "../src/errors.js";
import { jpegBytes } from "./helpers.js";

const sampleArec = fileURLToPath(new URL("../../../docs/examples/sample/recording.arec", import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clopsie-vision-arec-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function minimalArec(overrides: { frameUrl?: string; frameBody?: string; transcript?: boolean } = {}): string {
  const frameUrl = overrides.frameUrl ?? "frames/one.jpg";
  const moments = JSON.stringify([
    {
      t_ms: 1500,
      frame_at_ms: 1500,
      caption: "Tap Save",
      frame_url: frameUrl,
      x: 0.5,
      y: 0.5,
      source: "click",
    },
  ]);
  const clicks = JSON.stringify([{ time_ms: 1400, x: 320, y: 240, button: 1 }]);
  const transcriptLine =
    overrides.transcript === true
      ? "- Transcript: full segments in [transcript.json](transcript.json)"
      : "- Transcript: none (no audio)";
  return `<!-- arec
spec_version: 1.4
profile: recording
-->

# Tiny recording

## Metadata

- Status: Complete
- Recording id: tiny-1
- Duration: 4000 ms (00:00:04.000)
- Source: screen capture
${transcriptLine}
- Interaction sidecar: [recording.cursor.json](recording.cursor.json)
- Recording metadata: [metadata.json](metadata.json)
- Compiler: test 1.0

## Capture gaps

- No audio track.

## Key moments

\`\`\`json
${moments}
\`\`\`

## Interactions

\`\`\`json
${clicks}
\`\`\`

${overrides.frameBody ?? ""}
`;
}

function expectVisionError(fnOrError: unknown, code: string): VisionError {
  let error: unknown = fnOrError;
  if (typeof fnOrError === "function") {
    try {
      (fnOrError as () => unknown)();
      error = undefined;
    } catch (caught) {
      error = caught;
    }
  }
  expect(error).toBeInstanceOf(VisionError);
  expect((error as VisionError).code).toBe(code);
  return error as VisionError;
}

describe("AREC parsing and ingest", () => {
  it("parses the shipped AREC walkthrough sample", () => {
    const doc = parseArecDocument(
      `<!-- arec\nspec_version: 1.4\nprofile: recording\n-->\n# Test\n\n## Metadata\n- Status: Complete\n- Duration: 1000 ms\n`,
    );
    expect(doc.specVersion).toBe("1.4");
    expect(doc.profile).toBe("recording");
    expect(doc.keyMoments).toEqual([]);
    expect(doc.clicks).toEqual([]);
  });

  it("ingests the shipped sample bundle with frames, clicks, and metadata", async () => {
    const data = await ingestArecBundle(sampleArec);
    expect(data.metadata.source).toBe("arec");
    expect(data.metadata.specVersion).toBe("1.4");
    expect(data.metadata.profile).toBe("recording");
    expect(data.metadata.title).toBe("Screen recording");
    expect(data.metadata.status).toBe("Complete");
    expect(data.metadata.durationMs).toBe(30_000);
    expect(data.metadata.recordingId).toBe("2026-11-29-145827");
    expect(data.metadata.captureWidth).toBe(1920);
    expect(data.metadata.captureHeight).toBe(1080);
    expect(data.metadata.captureGaps).toHaveLength(3);
    expect(data.metadata.captureGaps[0]).toContain("no audio track");
    expect(data.metadata.evictedFrames).toBeUndefined();

    expect(data.frames).toHaveLength(2);
    expect(data.frames.map((frame) => frame.id)).toEqual(["arec_frame_0001", "arec_frame_0002"]);
    expect(data.frames.map((frame) => frame.tMs)).toEqual([12_961, 20_460]);
    expect(data.frames[0].width).toBe(1280);
    expect(data.frames[0].height).toBe(720);
    expect(data.frames[0].path).toBe("frames/000000012961.jpg");
    expect(data.frames[1].path).toBe("frames/000000020460.jpg");
    expect(data.frames[0].momentCaption).toBe("Clicks here (no narration at this moment)");
    expect(data.frames[0].momentSource).toBe("click");
    expect(data.frames[0].pointer?.x).toBeCloseTo(0.1542, 4);
    expect(data.frames[0].pointer?.y).toBeCloseTo(0.4565, 4);
    expect(data.frames[0].rgba.byteLength).toBe(1280 * 720 * 4);
    expect(data.frames[0].encodedJpeg?.byteLength).toBeGreaterThan(1000);

    expect(data.a11y).toHaveLength(5);
    expect(data.a11y.map((event) => event.tMs)).toEqual([3123, 12_961, 17_306, 20_460, 27_869]);
    expect(data.a11y[0].kind).toBe("click");
    expect(data.a11y[0].detail?.x).toBe(1737);
    expect(data.a11y[0].detail?.y).toBe(449);
    expect(data.a11y[0].detail?.button).toBe(1);
    expect(data.a11y[0].detail?.normalizedX).toBeCloseTo(0.9047, 4);
    expect(data.a11y[0].detail?.normalizedY).toBeCloseTo(0.4157, 4);
    expect(data.transcript).toEqual([]);
    expect(data.audio).toEqual([]);
  });

  it("ingests transcript sidecars, clicks, and generated frames from a folder path", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "frames"));
    await writeFile(join(dir, "frames", "one.jpg"), jpegBytes(32, 24, 20, 140, 220));
    await writeFile(
      join(dir, "recording.arec"),
      minimalArec({ transcript: true, frameBody: "## Transcript\n\nFull transcript in transcript.json.\n" }),
    );
    await writeFile(
      join(dir, "transcript.json"),
      JSON.stringify({
        through_ms: 4000,
        engine: "test-engine",
        segments: [
          {
            start_ms: 100,
            end_ms: 900,
            text: "  Open   settings  ",
            confidence: 0.9,
            words: [{ start_ms: 100, end_ms: 400, text: "Open" }],
          },
        ],
        gaps: [{ start_ms: 1000, end_ms: 1200, reason: "noise" }],
      }),
    );
    await writeFile(
      join(dir, "recording.cursor.json"),
      JSON.stringify({
        version: 1,
        capture: { width: 1280, height: 720, output_width: 1280, output_height: 720 },
        events: [],
      }),
    );
    await writeFile(
      join(dir, "metadata.json"),
      JSON.stringify({ recording_id: "tiny-1", duration_ms: 4000, capture: { width: 1280, height: 720 } }),
    );

    const data = await ingestArecBundle(dir);
    expect(data.frames).toHaveLength(1);
    expect(data.frames[0].width).toBe(32);
    expect(data.frames[0].height).toBe(24);
    expect(data.frames[0].tMs).toBe(1500);
    expect(data.frames[0].pointer).toEqual({ x: 0.5, y: 0.5 });
    expect(data.a11y).toHaveLength(1);
    expect(data.a11y[0].detail).toMatchObject({ x: 320, y: 240, button: 1, normalizedX: 0.25, normalizedY: 0.3333 });
    expect(data.transcript).toHaveLength(1);
    expect(data.transcript[0]).toMatchObject({
      startMs: 100,
      endMs: 900,
      text: "Open settings",
      source: "transcript",
    });
    expect(data.transcript[0].words?.[0]).toMatchObject({ text: "Open", startMs: 100, endMs: 400 });
    expect(data.transcriptGaps).toEqual([{ startMs: 1000, endMs: 1200, reason: "noise" }]);
    expect(data.metadata.durationMs).toBe(4000);
  });

  it("rejects malformed headers, bad JSON, missing assets, and unsafe paths", async () => {
    expectVisionError(() => parseArecDocument("# no header"), "invalid_bundle");
    expectVisionError(
      () => parseArecDocument("<!-- arec\nspec_version: 2.0\nprofile: recording\n-->"),
      "invalid_bundle",
    );
    expectVisionError(
      () => parseArecDocument("<!-- arec\nspec_version: 1.4\n-->\n# x"),
      "invalid_bundle",
    );
    expectVisionError(
      () => parseArecDocument("<!-- arec\nspec_version: 1.4\nprofile: recording\n-->\n## Key moments\n```json\n[oops\n```"),
      "invalid_bundle",
    );

    const dir = await makeTempDir();
    await mkdir(join(dir, "frames"));
    await writeFile(join(dir, "outside.jpg"), jpegBytes(8, 8, 0, 0, 0));
    await writeFile(join(dir, "recording.cursor.json"), JSON.stringify({ version: 1, events: [] }));
    await writeFile(join(dir, "metadata.json"), JSON.stringify({ recording_id: "tiny-1", duration_ms: 4000 }));

    await writeFile(join(dir, "recording.arec"), minimalArec({ frameUrl: "../outside.jpg" }));
    const traversal = await ingestArecBundle(join(dir, "recording.arec")).catch((error: unknown) => error);
    expect(expectVisionError(traversal, "path_outside_bundle").message).toContain("../outside.jpg");

    await writeFile(join(dir, "recording.arec"), minimalArec({ frameUrl: "/etc/passwd" }));
    expectVisionError(await ingestArecBundle(join(dir, "recording.arec")).catch((error: unknown) => error), "path_outside_bundle");

    await writeFile(join(dir, "recording.arec"), minimalArec({ frameUrl: "https://example.test/frame.jpg" }));
    expectVisionError(await ingestArecBundle(join(dir, "recording.arec")).catch((error: unknown) => error), "path_outside_bundle");

    await writeFile(join(dir, "recording.arec"), minimalArec({ frameUrl: "frames/missing.jpg" }));
    expectVisionError(await ingestArecBundle(join(dir, "recording.arec")).catch((error: unknown) => error), "invalid_bundle");

    const resolved = await resolveBundleAsset(dir, "outside.jpg");
    expect(resolved.relativePath).toBe("outside.jpg");
    expectVisionError(
      await resolveBundleAsset(dir, "frames/../../outside.jpg").catch((error: unknown) => error),
      "path_outside_bundle",
    );
  });

  it("enforces bundle and frame limits", async () => {
    await expect(ingestArecBundle(sampleArec, { maxBundleBytes: 100 })).rejects.toMatchObject({
      code: "file_too_large",
    });
    await expect(ingestArecBundle(sampleArec, { maxFrames: 1 })).rejects.toMatchObject({
      code: "too_many_items",
    });
    await expect(ingestArecBundle(join(tmpdir(), "definitely-not-a-bundle", "recording.arec"))).rejects.toMatchObject({
      code: "invalid_bundle",
    });
  });
});
