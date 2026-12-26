import { describe, expect, it, vi } from "vitest";
import type { DryRunResult } from "./types.js";
import { CliUsageError, main, parseBenchmarkArgs } from "./cli.js";
import { DEFAULT_MAX_TASK_MS, DEFAULT_MAX_TOTAL_MS, DEFAULT_VERIFY_TIMEOUT_MS } from "./runner.js";

const BENCH_ENV_KEYS = ["CLOPSIE_BENCH_API_KEY", "CLOPSIE_BENCH_MODEL", "CLOPSIE_BENCH_BASE_URL"] as const;

function clearBenchEnv(): () => void {
  const saved = BENCH_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  for (const key of BENCH_ENV_KEYS) delete process.env[key];
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function captureStream(stream: NodeJS.WriteStream): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(stream, "write").mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof stream.write);
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

describe("benchmark CLI parsing", () => {
  it("defaults to a bounded live run", () => {
    expect(parseBenchmarkArgs([])).toMatchObject({
      mode: "run",
      json: false,
      includeSetup: false,
      taskIds: null,
      maxTaskMs: DEFAULT_MAX_TASK_MS,
      maxTotalMs: DEFAULT_MAX_TOTAL_MS,
      verifyTimeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
    });
  });

  it("parses dry-run, JSON, task selection, and duration bounds", () => {
    const options = parseBenchmarkArgs([
      "--dry-run",
      "--json",
      "--tasks",
      "T01,T02",
      "--max-task-ms",
      "1000",
      "--max-total-ms=5000",
      "--verify-timeout-ms",
      "0",
    ]);
    expect(options.mode).toBe("dry-run");
    expect(options.json).toBe(true);
    expect(options.taskIds).toEqual(["T01", "T02"]);
    expect(options.maxTaskMs).toBe(1000);
    expect(options.maxTotalMs).toBe(5000);
    expect(options.verifyTimeoutMs).toBe(0);
  });

  it("parses list mode and connection options", () => {
    const options = parseBenchmarkArgs(["--list", "--device", "A03", "--transport", "adb", "--serial", "192.168.1.2:5555"]);
    expect(options.mode).toBe("list");
    expect(options.device).toBe("A03");
    expect(options.transport).toBe("adb");
    expect(options.serial).toBe("192.168.1.2:5555");
  });

  it("rejects unknown options, invalid transports, and missing values", () => {
    expect(() => parseBenchmarkArgs(["--nope"])).toThrow(CliUsageError);
    expect(() => parseBenchmarkArgs(["--transport", "usb"])).toThrow(CliUsageError);
    expect(() => parseBenchmarkArgs(["--tasks"])).toThrow(CliUsageError);
    expect(() => parseBenchmarkArgs(["--max-task-ms", "1"])).toThrow(CliUsageError);
  });

  it("parses LLM arm options with bounded repeats and turns", () => {
    const options = parseBenchmarkArgs([
      "--llm",
      "--arm",
      "phone_run",
      "--runs",
      "3",
      "--max-turns",
      "12",
      "--capability",
      "typing,multi-screen",
    ]);
    expect(options).toMatchObject({
      llm: true,
      arm: "phone_run",
      runs: 3,
      maxTurns: 12,
      capabilities: ["typing", "multi-screen"],
    });
  });

  it("defaults LLM options to both arms, 3 runs, and 30 turns", () => {
    expect(parseBenchmarkArgs([])).toMatchObject({ llm: false, arm: "both", runs: 3, maxTurns: 30, capabilities: null });
  });

  it("rejects invalid LLM arm, run counts, turns, and capabilities", () => {
    expect(() => parseBenchmarkArgs(["--arm", "bogus"])).toThrow(CliUsageError);
    expect(() => parseBenchmarkArgs(["--runs", "0"])).toThrow(CliUsageError);
    expect(() => parseBenchmarkArgs(["--max-turns", "0"])).toThrow(CliUsageError);
    expect(() => parseBenchmarkArgs(["--capability", "bogus"])).toThrow(CliUsageError);
  });

  it("returns help without touching a bridge", () => {
    expect(parseBenchmarkArgs(["--help"]).mode).toBe("help");
  });
});

describe("LLM benchmark CLI wiring", () => {
  it("plans both LLM arms offline with --llm --dry-run and no model env", async () => {
    const restoreEnv = clearBenchEnv();
    const stdout = captureStream(process.stdout);
    let code = -1;
    try {
      code = await main(["--llm", "--dry-run", "--json"]);
    } finally {
      stdout.restore();
      restoreEnv();
    }
    expect(code).toBe(0);
    const plan = JSON.parse(stdout.text()) as DryRunResult;
    expect(plan.mode).toBe("dry-run");
    expect(plan.policy).toBe("llm:phone_run+phone_observe_act");
    expect(plan.llmPlan).toEqual({
      arms: ["phone_run", "phone_observe_act"],
      runsPerArm: 3,
      tasks: 7,
      totalTaskRuns: 42,
    });
    expect(plan.tasks.map((task) => task.id)).toEqual(["T02", "T03", "T04", "T09", "T18", "T19", "T21"]);
    expect(plan.notes.join("\n")).toContain("No model or phone call was made");
  });

  it("applies --arm, --runs, and --capability in dry-run", async () => {
    const restoreEnv = clearBenchEnv();
    const stdout = captureStream(process.stdout);
    let code = -1;
    try {
      code = await main([
        "--llm",
        "--dry-run",
        "--json",
        "--arm",
        "phone_run",
        "--runs",
        "1",
        "--capability",
        "typing",
      ]);
    } finally {
      stdout.restore();
      restoreEnv();
    }
    expect(code).toBe(0);
    const plan = JSON.parse(stdout.text()) as DryRunResult;
    expect(plan.llmPlan).toEqual({ arms: ["phone_run"], runsPerArm: 1, tasks: 3, totalTaskRuns: 3 });
    expect(plan.tasks.map((task) => task.id)).toEqual(["T02", "T09", "T18"]);
  });

  it("keeps an explicit --tasks selection for the LLM plan", async () => {
    const restoreEnv = clearBenchEnv();
    const stdout = captureStream(process.stdout);
    let code = -1;
    try {
      code = await main(["--llm", "--dry-run", "--json", "--tasks", "T01"]);
    } finally {
      stdout.restore();
      restoreEnv();
    }
    expect(code).toBe(0);
    const plan = JSON.parse(stdout.text()) as DryRunResult;
    expect(plan.tasks.map((task) => task.id)).toEqual(["T01"]);
    expect(plan.llmPlan?.tasks).toBe(1);
  });

  it("fails cleanly naming CLOPSIE_BENCH_API_KEY before any phone or network access", async () => {
    const restoreEnv = clearBenchEnv();
    const stderr = captureStream(process.stderr);
    let code = -1;
    try {
      code = await main(["--llm", "--arm", "phone_run", "--runs", "1", "--tasks", "T02"]);
    } finally {
      stderr.restore();
      restoreEnv();
    }
    expect(code).toBe(2);
    expect(stderr.text()).toContain("CLOPSIE_BENCH_API_KEY");
    expect(stderr.text()).toContain("No model call was made");
  });
});