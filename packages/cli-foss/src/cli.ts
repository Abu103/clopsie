#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCapture, listSources, startCapture, stopAllChildren, type CaptureResult } from "@clipy/capture";
import { parseArgs, type Command } from "./args.js";

const VERSION = "0.1.0";

const HELP = `clopsie ${VERSION} - local-only screen recording

Usage:
  clopsie doctor [--json]
  clopsie sources [--json]
  clopsie record [options]

Record options:
  --out <folder>       Output folder (default: ~/Clopsie/recordings/<time>)
  --source <id>        Source from the sources command (default: display:0)
  --max <seconds>      Stop automatically
  --fps <number>       Frame rate, 1-120 (default: 30)
  --mic                Record the default microphone
  --mic-device <name>  Record a named microphone
  --no-cursor          Do not draw the cursor
  --json               Print machine-readable output

No account, telemetry, upload, payment, or Clipy server is used.
FFmpeg 6 or newer must be installed and available on PATH.`;

function defaultOutput(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(homedir(), "Clopsie", "recordings", stamp);
}

async function emptyDirectory(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await mkdir(path, { recursive: false }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") throw new Error(`output folder already exists: ${path}`);
    throw error;
  });
}

function arec(result: CaptureResult): string {
  const seconds = (result.durationMs / 1000).toFixed(2);
  return `# Local screen recording\n\n- Video: [recording.mp4](recording.mp4)\n- Duration: ${seconds} seconds\n- Interaction events: ${result.interactions.length}\n- Network upload: none\n\nThis is a local, account-free capture. A transcript has not been generated.\n`;
}

async function waitForStop(ended: Promise<void>): Promise<"ended" | "user"> {
  if (!process.stdin.isTTY) return ended.then(() => "ended");
  process.stderr.write("Recording. Press Enter or Ctrl-C to stop.\n");
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  return new Promise((resolveStop) => {
    let done = false;
    const finish = (why: "ended" | "user") => {
      if (done) return;
      done = true;
      process.stdin.pause();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolveStop(why);
    };
    const onSignal = () => finish("user");
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    process.stdin.once("data", () => finish("user"));
    ended.then(() => finish("ended"), () => finish("ended"));
  });
}

async function record(command: Extract<Command, { kind: "record" }>): Promise<void> {
  const check = await checkCapture();
  if (!check.ok) {
    const detail = [...check.problems, ...check.hints].map((line) => `- ${line}`).join("\n");
    throw new Error(`capture prerequisites are not ready:\n${detail}`);
  }
  const folder = resolve(command.out ?? defaultOutput());
  await emptyDirectory(folder);
  const video = join(folder, "recording.mp4");
  let session;
  try {
    session = await startCapture({
      outPath: video,
      source: command.source,
      maxSeconds: command.maxSeconds,
      fps: command.fps,
      microphone: command.microphone,
      cursor: command.cursor,
    });
    await waitForStop(session.ended);
    const result = await session.stop();
    await Promise.all([
      writeFile(join(folder, "recording.arec"), arec(result), "utf8"),
      writeFile(join(folder, "interactions.json"), `${JSON.stringify(result.interactions, null, 2)}\n`, "utf8"),
      writeFile(
        join(folder, "capture.json"),
        `${JSON.stringify({ durationMs: result.durationMs, geometry: result.geometry, warnings: result.warnings }, null, 2)}\n`,
        "utf8",
      ),
    ]);
    if (command.json) process.stdout.write(`${JSON.stringify({ ok: true, folder, arec: join(folder, "recording.arec"), video, ...result })}\n`);
    else {
      process.stdout.write(`Saved local recording to ${folder}\n`);
      for (const warning of result.warnings) process.stderr.write(`Warning: ${warning}\n`);
    }
  } catch (error) {
    if (session) await session.abort().catch(() => {});
    throw error;
  }
}

export async function run(argv: string[]): Promise<number> {
  let command: Command;
  try {
    command = parseArgs(argv);
    switch (command.kind) {
      case "help":
        process.stdout.write(`${HELP}\n`);
        return 0;
      case "version":
        process.stdout.write(`${VERSION}\n`);
        return 0;
      case "doctor": {
        const result = await checkCapture();
        if (command.json) process.stdout.write(`${JSON.stringify(result)}\n`);
        else {
          process.stdout.write(result.ok ? "Capture is ready.\n" : "Capture is not ready.\n");
          if (result.ffmpeg) process.stdout.write(`FFmpeg: ${result.ffmpeg}\n`);
          for (const problem of result.problems) process.stderr.write(`Problem: ${problem}\n`);
          for (const hint of result.hints) process.stderr.write(`Hint: ${hint}\n`);
        }
        return result.ok ? 0 : 2;
      }
      case "sources": {
        const sources = await listSources();
        if (command.json) process.stdout.write(`${JSON.stringify(sources)}\n`);
        else for (const source of sources) process.stdout.write(`${source.id}\t${source.name}${source.width ? `\t${source.width}x${source.height}` : ""}\n`);
        return 0;
      }
      case "record":
        await record(command);
        return 0;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`clopsie: ${message}\n`);
    return 1;
  } finally {
    stopAllChildren();
  }
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
const bunMain = (import.meta as ImportMeta & { main?: boolean }).main === true;
if (bunMain || invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2));
}
