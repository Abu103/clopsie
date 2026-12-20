import { describe, expect, it } from "vitest";
import { benchmarkTasks } from "./tasks.js";
import { FakeDriver, makeEyeActResult, makeState, makeTask } from "./test-support.js";
import { runBenchmark } from "./runner.js";
import {
  buildDryRun,
  formatHumanReport,
  formatJson,
  formatTaskList,
  percentile,
} from "./report.js";

async function sampleRun() {
  const driver = new FakeDriver({
    state: makeState(),
    actHandler: (input) =>
      makeEyeActResult(
        input,
        makeState({ seq: 2, revision: 2, app: { package: "com.android.settings", title: "Settings" } }),
      ),
  });
  return runBenchmark({ driver, tasks: [makeTask()], verifyTimeoutMs: 0, resetHomeBetweenTasks: false });
}

describe("benchmark reports", () => {
  it("computes nearest-rank percentiles", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(percentile([4, 1, 3, 2], 100)).toBe(4);
    expect(() => percentile([1], 101)).toThrow(RangeError);
  });

  it("formats a live run as JSON and as a human report", async () => {
    const result = await sampleRun();
    const parsed = JSON.parse(formatJson(result)) as typeof result;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.mode).toBe("live");

    const human = formatHumanReport(result);
    expect(human).toContain("# A03 Agent Bridge benchmark");
    expect(human).toContain("## Summary");
    expect(human).toContain("## Failure taxonomy");
    expect(human).toContain("| X01 |");
    expect(human).toContain("passed");
    expect(human).toContain("Device baseline reminder");
  });

  it("formats dry runs and the task list without a bridge", () => {
    const dryRun = buildDryRun(benchmarkTasks);
    const human = formatHumanReport(dryRun);
    expect(human).toContain("dry run");
    expect(human).toContain("Validation: OK");
    expect(human).toContain("| T01 |");
    expect(human).toContain("no phone");
    const list = formatTaskList(benchmarkTasks);
    expect(list).toContain("A03 benchmark tasks (20)");
    expect(list).toContain("| T14 | blocked |");
  });

  it("includes failure details and skipped tasks in the human report", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, makeState()),
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask(), makeTask({ id: "X02", status: "blocked", blockedOn: ["#59"] })],
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    const human = formatHumanReport(result);
    expect(human).toContain("## Failures");
    expect(human).toContain("wrong_tap");
    expect(human).toContain("## Skipped and blocked");
    expect(human).toContain("X02 (blocked)");
  });
});