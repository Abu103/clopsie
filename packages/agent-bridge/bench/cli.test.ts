import { describe, expect, it } from "vitest";
import { CliUsageError, parseBenchmarkArgs } from "./cli.js";
import { DEFAULT_MAX_TASK_MS, DEFAULT_MAX_TOTAL_MS, DEFAULT_VERIFY_TIMEOUT_MS } from "./runner.js";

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