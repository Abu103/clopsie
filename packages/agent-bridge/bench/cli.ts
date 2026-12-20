/** CLI parsing and entrypoint for the A03 benchmark runner. */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { BenchmarkTask, DryRunResult } from "./types.js";
import { benchmarkTasks } from "./tasks.js";
import { buildDryRun, buildTaskPreview, formatHumanReport, formatJson, formatTaskList } from "./report.js";
import { runBenchmark, DEFAULT_MAX_TASK_MS, DEFAULT_MAX_TOTAL_MS, DEFAULT_VERIFY_TIMEOUT_MS } from "./runner.js";
import { AgentBridgeDriver, type AgentBridgeLike } from "./driver.js";

export type CliMode = "run" | "dry-run" | "list" | "help";

export interface BenchmarkCliOptions {
  mode: CliMode;
  json: boolean;
  includeSetup: boolean;
  taskIds: string[] | null;
  maxTaskMs: number;
  maxTotalMs: number;
  verifyTimeoutMs: number;
  device?: string;
  transport?: "auto" | "adb" | "lan";
  serial?: string;
  stateDir?: string;
  output?: string;
  artifactsDir?: string;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export function usage(): string {
  return [
    "A03 Agent Bridge benchmark",
    "",
    "Usage:",
    "  node bench/run.js [options]",
    "",
    "Modes:",
    "  --list                  List the 20 tasks and exit.",
    "  --dry-run               Validate and preview tasks without a phone or bridge.",
    "  --help                  Show this help.",
    "",
    "Run options:",
    "  --include-setup         Run needs_setup tasks after their human setup is complete.",
    "  --tasks T01,T02         Run only the named tasks (comma separated).",
    "  --device <name|id>      Paired phone reference. Omit when one phone is paired/connected.",
    "  --transport auto|adb|lan",
    "  --serial <adb-serial>   Used with --transport adb when the peer record has no serial.",
    "  --state-dir <path>      Link state directory (default ~/.clopsie/link).",
    "  --max-task-ms <n>       Per-task deadline (default 120000).",
    "  --max-total-ms <n>      Whole-run deadline (default 1800000).",
    "  --verify-timeout-ms <n> Event-driven final-state wait (default 3000).",
    "",
    "Output:",
    "  --json                  Print JSON instead of the human report.",
    "  --output <path>         Write the selected format to a file.",
    "  --artifacts-dir <dir>   Write both a .json and a .md artifact in one run.",
    "",
    "Notes:",
    "  - The runner drives only the existing Agent Bridge PC surface. It never uses ADB or fakes success.",
    "  - The PC sensitive-package guard is not disabled by this tool. See docs/benchmarks/README.md.",
    "  - A device baseline is meaningful only after #58 and #59 land.",
  ].join("\n");
}

function requiredValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new CliUsageError(`${flag} requires a value`);
  return value;
}

function integerValue(value: string, flag: string, min: number): number {
  if (!/^\d+$/.test(value)) throw new CliUsageError(`${flag} must be an integer`);
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) throw new CliUsageError(`${flag} must be at least ${min}`);
  return parsed;
}

export function parseBenchmarkArgs(argv: readonly string[]): BenchmarkCliOptions {
  const options: BenchmarkCliOptions = {
    mode: "run",
    json: false,
    includeSetup: false,
    taskIds: null,
    maxTaskMs: DEFAULT_MAX_TASK_MS,
    maxTotalMs: DEFAULT_MAX_TOTAL_MS,
    verifyTimeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
  };
  let list = false;
  let dryRun = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] as string;
    const inline = argument.startsWith("--") && argument.includes("=");
    const flag = inline ? argument.slice(0, argument.indexOf("=")) : argument;
    const inlineValue = inline ? argument.slice(argument.indexOf("=") + 1) : undefined;
    const value = (): string => {
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) throw new CliUsageError(`${flag} requires a value`);
        return inlineValue;
      }
      return requiredValue(argv, index++, flag);
    };
    switch (flag) {
      case "--help":
      case "-h":
        options.mode = "help";
        return options;
      case "--list":
        list = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--include-setup":
        options.includeSetup = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--tasks": {
        const raw = value();
        const ids = raw
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0);
        if (ids.length === 0) throw new CliUsageError("--tasks needs at least one task id");
        options.taskIds = ids;
        break;
      }
      case "--max-task-ms":
        options.maxTaskMs = integerValue(value(), flag, 50);
        break;
      case "--max-total-ms":
        options.maxTotalMs = integerValue(value(), flag, 50);
        break;
      case "--verify-timeout-ms":
        options.verifyTimeoutMs = integerValue(value(), flag, 0);
        break;
      case "--device":
        options.device = value();
        break;
      case "--transport": {
        const transport = value();
        if (transport !== "auto" && transport !== "adb" && transport !== "lan") {
          throw new CliUsageError("--transport must be auto, adb, or lan");
        }
        options.transport = transport;
        break;
      }
      case "--serial":
        options.serial = value();
        break;
      case "--state-dir":
        options.stateDir = value();
        break;
      case "--output":
        options.output = value();
        break;
      case "--artifacts-dir":
        options.artifactsDir = value();
        break;
      default:
        if (argument.startsWith("--")) throw new CliUsageError(`unknown option ${argument}`);
        throw new CliUsageError(`unexpected argument ${argument}`);
    }
  }
  if (list) options.mode = "list";
  else if (dryRun) options.mode = "dry-run";
  return options;
}

function selectTasks(options: BenchmarkCliOptions): BenchmarkTask[] {
  if (options.taskIds === null) return [...benchmarkTasks];
  const missing = options.taskIds.filter((id) => !benchmarkTasks.some((task) => task.id === id));
  if (missing.length > 0) throw new CliUsageError(`unknown task id(s): ${missing.join(", ")}`);
  return options.taskIds.map((id) => benchmarkTasks.find((task) => task.id === id) as BenchmarkTask);
}

function artifactStamp(result: DryRunResult | { startedAt: string }): string {
  const value = "generatedAt" in result ? result.generatedAt : result.startedAt;
  return value.replace(/[:.]/g, "-");
}

async function emitResult(
  options: BenchmarkCliOptions,
  result: DryRunResult | Awaited<ReturnType<typeof runBenchmark>>,
  human: string,
  json: string,
): Promise<void> {
  if (options.json) process.stdout.write(json);
  else process.stdout.write(human);
  if (options.output !== undefined) {
    const target = resolve(options.output);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, options.json ? json : human, "utf8");
  }
  if (options.artifactsDir !== undefined) {
    const directory = resolve(options.artifactsDir);
    await mkdir(directory, { recursive: true });
    const base = join(directory, `a03-${artifactStamp(result)}`);
    await writeFile(`${base}.json`, json, "utf8");
    await writeFile(`${base}.md`, human, "utf8");
  }
}

async function createDriver(options: BenchmarkCliOptions): Promise<AgentBridgeDriver> {
  const loaded = await import("@clopsie/agent-bridge");
  const bridge = await loaded.AgentBridge.create({
    ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
  });
  return new AgentBridgeDriver(bridge as unknown as AgentBridgeLike, {
    ...(options.device !== undefined ? { device: options.device } : {}),
    ...(options.transport !== undefined ? { transport: options.transport } : {}),
    ...(options.serial !== undefined ? { serial: options.serial } : {}),
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: BenchmarkCliOptions;
  try {
    options = parseBenchmarkArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n\n${usage()}\n`);
    return 2;
  }
  if (options.mode === "help") {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  let tasks: BenchmarkTask[];
  try {
    tasks = selectTasks(options);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  if (options.mode === "list") {
    if (options.json) process.stdout.write(formatJson(tasks.map((task) => buildTaskPreview(task))));
    else process.stdout.write(formatTaskList(tasks));
    return 0;
  }

  if (options.mode === "dry-run") {
    const dryRun = buildDryRun(tasks);
    const human = formatHumanReport(dryRun);
    const json = formatJson(dryRun);
    await emitResult(options, dryRun, human, json);
    return dryRun.validation.ok ? 0 : 2;
  }

  try {
    const driver = await createDriver(options);
    const result = await runBenchmark({
      driver,
      tasks,
      ...(options.taskIds !== null ? { taskIds: options.taskIds } : {}),
      includeSetup: options.includeSetup,
      maxTaskMs: options.maxTaskMs,
      maxTotalMs: options.maxTotalMs,
      verifyTimeoutMs: options.verifyTimeoutMs,
      ...(options.device !== undefined ? { device: options.device } : {}),
      ...(options.transport !== undefined ? { transport: options.transport } : {}),
      ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
    });
    const human = formatHumanReport(result);
    const json = formatJson(result);
    await emitResult(options, result, human, json);
    if (result.session.error !== undefined) return 2;
    return result.summary.failed > 0 ? 1 : 0;
  } catch (error) {
    process.stderr.write(`benchmark failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}