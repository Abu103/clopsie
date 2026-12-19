/**
 * Eye video export: sample the frame ring into an MP4 with an external FFmpeg
 * runtime dependency (or an injected encoder seam for tests).
 */

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { BridgeError } from "./errors.js";
import type { EyeFrame } from "./eye-ring.js";
import {
  EYE_VIDEO_ENCODE_TIMEOUT_MS,
  EYE_VIDEO_MAX_BYTES,
  EYE_VIDEO_MAX_EMBED_BYTES,
  EYE_VIDEO_MAX_FRAMES,
  type EyeVideoResult,
} from "./eye-types.js";

export interface EyeVideoEncodeInput {
  frames: EyeFrame[];
  fps: number;
  durationMs: number;
  width: number;
  height: number;
  outputPath: string;
}

export interface EyeVideoEncoder {
  readonly name: string;
  encode(input: EyeVideoEncodeInput): Promise<void>;
}

export interface EyeVideoExporterOptions {
  /** Directory for generated MP4 files. Defaults to CLOPSIE_EYE_OUTPUT_DIR or OS temp. */
  outputDir?: string;
  /** Injectable encoder; defaults to FfmpegEyeVideoEncoder. */
  encoder?: EyeVideoEncoder;
  ffmpegPath?: string;
  encodeTimeoutMs?: number;
  maxOutputBytes?: number;
  keepExports?: number;
}

export interface EyeVideoExportRequest {
  /** Frames in the clip window, sorted oldest to newest. */
  frames: EyeFrame[];
  seconds: number;
  fps: number;
  windowEnd: number;
  deviceId: string;
  framesInWindow: number;
  truncated: boolean;
  includeData: boolean;
}

export class FfmpegEyeVideoEncoder implements EyeVideoEncoder {
  readonly name = "ffmpeg";
  private readonly ffmpegPath: string;
  private readonly timeoutMs: number;

  constructor(options: { ffmpegPath?: string; timeoutMs?: number } = {}) {
    this.ffmpegPath = options.ffmpegPath ?? "ffmpeg";
    this.timeoutMs = options.timeoutMs ?? EYE_VIDEO_ENCODE_TIMEOUT_MS;
  }

  async encode(input: EyeVideoEncodeInput): Promise<void> {
    if (input.frames.length === 0) {
      throw new BridgeError("no_frames", "no frames were sampled for video export");
    }
    const workDir = await mkdtemp(join(tmpdir(), "clopsie-eye-video-"));
    try {
      for (let index = 0; index < input.frames.length; index += 1) {
        const name = `frame-${String(index).padStart(6, "0")}.jpg`;
        await writeFile(join(workDir, name), input.frames[index].data, { mode: 0o600 });
      }
      const args = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-framerate",
        String(input.fps),
        "-start_number",
        "0",
        "-i",
        "frame-%06d.jpg",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-an",
        input.outputPath,
      ];
      await runFfmpeg(this.ffmpegPath, args, workDir, this.timeoutMs);
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

function runFfmpeg(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    let stderr = "";
    const child = spawn(executable, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const finish = (error?: BridgeError): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) rejectPromise(error);
      else resolvePromise();
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Process may have already exited.
      }
      finish(
        new BridgeError("timeout", `FFmpeg video export timed out after ${timeoutMs} ms`, {
          reason: "ffmpeg_timeout",
          hint: "Export a shorter segment with eye_video seconds, then retry.",
        }),
      );
    }, timeoutMs);
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length >= 4096) return;
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (stderr.length > 4096) stderr = stderr.slice(0, 4096);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") {
        finish(
          new BridgeError("video_unavailable", `FFmpeg executable "${executable}" was not found`, {
            reason: "ffmpeg_not_found",
            hint: "Install FFmpeg 6+ and ensure ffmpeg is on PATH (or set CLOPSIE_FFMPEG), then retry eye_video.",
          }),
        );
        return;
      }
      finish(
        new BridgeError("video_unavailable", `FFmpeg could not start: ${error.message}`, {
          reason: "ffmpeg_spawn_failed",
        }),
      );
    });
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        finish();
        return;
      }
      const detail = stderr.trim().replace(/\s+/g, " ").slice(0, 400);
      finish(
        new BridgeError(
          "video_unavailable",
          `FFmpeg failed (exit ${code ?? "none"}${signal !== null ? `, signal ${signal}` : ""})${detail.length > 0 ? `: ${detail}` : ""}`,
          {
            reason: "ffmpeg_failed",
            hint: "Check that FFmpeg 6+ and libx264 are available, or use eye_clip keyframes instead.",
          },
        ),
      );
    });
  });
}

/** Pick one frame per output tick, repeating the newest frame until the next change. */
export function sampleVideoFrames(
  frames: EyeFrame[],
  windowEnd: number,
  seconds: number,
  fps: number,
): EyeFrame[] {
  if (frames.length === 0) return [];
  const count = Math.min(EYE_VIDEO_MAX_FRAMES, seconds * fps);
  const windowStart = windowEnd - seconds * 1000;
  const sampled: EyeFrame[] = [];
  let pointer = -1;
  for (let index = 0; index < count; index += 1) {
    const tick = windowStart + (index * 1000) / fps;
    while (pointer + 1 < frames.length && frames[pointer + 1].receivedAt <= tick) {
      pointer += 1;
    }
    sampled.push(pointer >= 0 ? frames[pointer] : frames[0]);
  }
  return sampled;
}

function sanitizeDeviceSegment(deviceId: string): string {
  const safe = deviceId.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return safe.slice(0, 32) || "phone";
}

export class EyeVideoExporter {
  readonly encoder: EyeVideoEncoder;
  private readonly outputDir: string;
  private readonly maxOutputBytes: number;
  private readonly keepExports: number;

  constructor(options: EyeVideoExporterOptions = {}) {
    this.encoder =
      options.encoder ??
      new FfmpegEyeVideoEncoder({
        ...(options.ffmpegPath !== undefined ? { ffmpegPath: options.ffmpegPath } : {}),
        ...(options.encodeTimeoutMs !== undefined ? { timeoutMs: options.encodeTimeoutMs } : {}),
      });
    const configuredDir =
      options.outputDir ?? process.env.CLOPSIE_EYE_OUTPUT_DIR ?? join(tmpdir(), "clopsie-eye-exports");
    this.outputDir = resolve(configuredDir);
    this.maxOutputBytes = options.maxOutputBytes ?? EYE_VIDEO_MAX_BYTES;
    const keep = options.keepExports ?? 8;
    if (!Number.isSafeInteger(keep) || keep < 1 || keep > 100) {
      throw new RangeError("keepExports must be an integer between 1 and 100");
    }
    this.keepExports = keep;
  }

  get directory(): string {
    return this.outputDir;
  }

  async export(request: EyeVideoExportRequest): Promise<EyeVideoResult> {
    if (request.frames.length === 0) {
      throw new BridgeError("no_frames", "no encoded frames are available for eye_video in the requested window", {
        reason: "no_frames",
        hint: "Call eye_start to stream screenshots with includeScreenshots, wait for frames, then retry eye_video or use eye_clip.",
      });
    }
    const sampled = sampleVideoFrames(request.frames, request.windowEnd, request.seconds, request.fps);
    if (sampled.length === 0) {
      throw new BridgeError("no_frames", "no frames were sampled for eye_video", { reason: "no_frames" });
    }
    const first = request.frames[0];
    const width = first.width;
    const height = first.height;
    try {
      await mkdir(this.outputDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new BridgeError(
        "state_error",
        `could not create Eye video output directory: ${error instanceof Error ? error.message : String(error)}`,
        { reason: "video_dir_failed", cause: error },
      );
    }
    const fileName = `eye-${sanitizeDeviceSegment(request.deviceId)}-${request.windowEnd}-${randomBytes(4).toString("hex")}.mp4`;
    const outputPath = resolve(this.outputDir, fileName);
    if (!outputPath.startsWith(`${resolve(this.outputDir)}${sep}`)) {
      throw new BridgeError("internal_error", "generated video path escaped the output directory");
    }
    const durationMs = Math.round((sampled.length / request.fps) * 1000);
    try {
      await this.encoder.encode({
        frames: sampled,
        fps: request.fps,
        durationMs,
        width,
        height,
        outputPath,
      });
    } catch (error) {
      await unlink(outputPath).catch(() => {});
      if (error instanceof BridgeError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new BridgeError("video_unavailable", `video encoder failed: ${message.slice(0, 300)}`, {
        reason: "encoder_failed",
        hint: "Check the FFmpeg runtime or injected Eye video encoder, then retry eye_video.",
        cause: error,
      });
    }

    let fileSize: number;
    let fileData: Buffer;
    try {
      const info = await stat(outputPath);
      if (!info.isFile() || info.size <= 0 || info.size > this.maxOutputBytes) {
        throw new Error(`output size ${info.size} is invalid or exceeds ${this.maxOutputBytes} bytes`);
      }
      fileSize = info.size;
      fileData = await readFile(outputPath);
    } catch (error) {
      await unlink(outputPath).catch(() => {});
      throw new BridgeError(
        "video_unavailable",
        `video export produced an invalid file: ${error instanceof Error ? error.message : String(error)}`,
        { reason: "invalid_output" },
      );
    }
    if (
      fileData.length < 12 ||
      fileData.subarray(4, 8).toString("ascii") !== "ftyp"
    ) {
      await unlink(outputPath).catch(() => {});
      throw new BridgeError("video_unavailable", "video export output is not an MP4 file", {
        reason: "not_mp4",
      });
    }
    await chmod(outputPath, 0o600).catch(() => {});
    await this.pruneExports(fileName).catch(() => {});

    const result: EyeVideoResult = {
      path: outputPath,
      fileName,
      bytes: fileSize,
      sha256: createHash("sha256").update(fileData).digest("hex"),
      mimeType: "video/mp4",
      width,
      height,
      durationMs,
      frames: sampled.length,
      fps: request.fps,
      seconds: request.seconds,
      framesInWindow: request.framesInWindow,
      truncated: request.truncated,
    };
    if (request.includeData) {
      if (fileData.length <= EYE_VIDEO_MAX_EMBED_BYTES) {
        result.dataBase64 = fileData.toString("base64");
      } else {
        result.dataOmitted = `file is ${fileData.length} bytes, above the ${EYE_VIDEO_MAX_EMBED_BYTES} byte embed limit`;
      }
    }
    return result;
  }

  private async pruneExports(keepName: string): Promise<void> {
    const entries = await readdir(this.outputDir, { withFileTypes: true });
    const generated: Array<{ path: string; name: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/^eye-[a-z0-9_-]+-\d+-[0-9a-f]+\.mp4$/.test(entry.name)) continue;
      const path = resolve(this.outputDir, entry.name);
      if (!path.startsWith(`${resolve(this.outputDir)}${sep}`)) continue;
      const info = await stat(path).catch(() => null);
      if (info === null) continue;
      generated.push({ path, name: entry.name, mtimeMs: info.mtimeMs });
    }
    if (generated.length <= this.keepExports) return;
    generated.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let extras = generated.length - this.keepExports;
    for (const item of generated) {
      if (extras <= 0) break;
      if (item.name === keepName) continue;
      await unlink(item.path).catch(() => {});
      extras -= 1;
    }
  }
}

export function createDefaultVideoExporter(options: EyeVideoExporterOptions = {}): EyeVideoExporter {
  return new EyeVideoExporter(options);
}
