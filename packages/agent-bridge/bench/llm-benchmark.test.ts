import { describe, expect, it } from "vitest";
import type { BenchmarkRunResult, BenchmarkTask } from "./types.js";
import { benchmarkTasks } from "./tasks.js";
import { FakeDriver, makeEyeActResult, makeState, makeTask } from "./test-support.js";
import { FakeModelClient, toolResultCount, toolTurn } from "./llm-test-support.js";
import {
  aggregateLlmRuns,
  formatLlmHumanReport,
  runLlmBenchmark,
  selectLlmTasks,
} from "./llm-benchmark.js";

function genericArmClient(): FakeModelClient {
  return new FakeModelClient((request) => {
    const tools = (request.tools ?? []).map((tool) => tool.function.name);
    const seen = toolResultCount(request);
    if (tools.includes("phone_run")) {
      return toolTurn("phone_run", { script: '- tapOn: "Settings"\n' });
    }
    if (seen === 0) return toolTurn("phone_observe", {});
    if (seen === 1) return toolTurn("phone_act", { action: "tap", ref: "e1" });
    return toolTurn("done", { summary: "Settings is open" });
  });
}

const settingsDriver = () =>
  new FakeDriver({
    state: makeState(),
    actHandler: (input) =>
      makeEyeActResult(
        input,
        makeState({
          seq: 2,
          revision: 2,
          app: { package: "com.android.settings", title: "Settings" },
          visibleText: ["Settings"],
          interactive: [],
        }),
      ),
  });

describe("LLM benchmark task selection", () => {
  it("covers typing, multi-screen, and failure-recovery tasks in the existing catalog", () => {
    const byCapability = (capability: string) =>
      benchmarkTasks.filter((task) => task.capabilities?.includes(capability as never)).map((task) => task.id);
    const typing = byCapability("typing");
    const multiScreen = byCapability("multi-screen");
    const recovery = byCapability("failure-recovery");

    expect(typing).toContain("T18");
    for (const id of typing) {
      const task = benchmarkTasks.find((entry) => entry.id === id) as BenchmarkTask;
      expect(task.steps.some((step) => step.kind === "type")).toBe(true);
    }
    expect(multiScreen).toContain("T19");
    expect(recovery).toEqual(["T21"]);
    const recoveryTask = benchmarkTasks.find((task) => task.id === "T21") as BenchmarkTask;
    expect(recoveryTask.status).toBe("ready");
    expect(recoveryTask.steps.length).toBeGreaterThan(3);
  });

  it("selects the capability-tagged tasks in catalog order", () => {
    const selected = selectLlmTasks(benchmarkTasks);
    expect(selected.map((task) => task.id)).toEqual(["T02", "T03", "T04", "T09", "T18", "T19", "T21"]);
    expect(selectLlmTasks(benchmarkTasks, ["typing"]).map((task) => task.id)).toEqual(["T02", "T09", "T18"]);
  });
});

describe("runLlmBenchmark", () => {
  it("runs both arms for the requested repeats with the same tasks and verifier", async () => {
    // Fresh driver per repeat, as the CLI's driverFactory does for each session.
    const task = makeTask({ id: "X01", capabilities: ["typing"] });
    const blocked = makeTask({ id: "X02", status: "blocked", blockedOn: ["#59"] });
    const outcome = await runLlmBenchmark({
      driverFactory: async () => settingsDriver(),
      client: genericArmClient(),
      tasks: [task, blocked],
      runs: 2,
      maxTurns: 10,
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(outcome.runs).toHaveLength(4);
    expect(outcome.runs.map((run) => [run.llm?.arm, run.llm?.runIndex])).toEqual([
      ["phone_run", 1],
      ["phone_run", 2],
      ["phone_observe_act", 1],
      ["phone_observe_act", 2],
    ]);
    for (const run of outcome.runs) {
      expect(run.tasks.find((entry) => entry.taskId === "X02")?.outcome).toBe("skipped");
      expect(run.tasks.find((entry) => entry.taskId === "X01")?.outcome).toBe("passed");
    }

    const phoneRun = outcome.aggregate.arms.find((arm) => arm.arm === "phone_run");
    const observeAct = outcome.aggregate.arms.find((arm) => arm.arm === "phone_observe_act");
    expect(phoneRun?.totals).toMatchObject({ executed: 2, passed: 2, skipped: 2, passRate: 1 });
    expect(phoneRun?.totals.modelCalls).toBe(2);
    expect(phoneRun?.totals.inputTokens).toBe(200);
    expect(observeAct?.totals.modelCalls).toBe(6);
    expect(observeAct?.totals.inputTokens).toBe(600);

    const human = formatLlmHumanReport(outcome);
    expect(human).toContain("phone_run");
    expect(human).toContain("phone_observe_act");
    expect(human).toContain("X01");
    expect(human).not.toContain("do-not-store");
  });

  it("defaults to both arms and 3 runs each", async () => {
    const outcome = await runLlmBenchmark({
      driverFactory: async () => settingsDriver(),
      client: genericArmClient(),
      tasks: [makeTask({ id: "X01", capabilities: ["typing"] })],
      maxTurns: 10,
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(outcome.arms).toEqual(["phone_run", "phone_observe_act"]);
    expect(outcome.runsPerArm).toBe(3);
    expect(outcome.maxTurns).toBe(10);
    expect(outcome.runs).toHaveLength(6);
    expect(outcome.aggregate.arms.map((arm) => [arm.arm, arm.runs])).toEqual([
      ["phone_run", 3],
      ["phone_observe_act", 3],
    ]);
  });
});

function fakeLlmRun(input: {
  arm: "phone_run" | "phone_observe_act";
  runIndex: number;
  outcome: "passed" | "failed" | "skipped";
  durationMs: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}): BenchmarkRunResult {
  const task = makeTask({ id: "X01", capabilities: ["typing"] });
  return {
    schemaVersion: 1,
    mode: "live",
    startedAt: "2026-12-26T00:00:00.000Z",
    finishedAt: "2026-12-26T00:01:00.000Z",
    durationMs: input.durationMs,
    policy: "fake",
    selection: { taskIds: null, includeSetup: false, maxTaskMs: 120_000, maxTotalMs: 1_800_000, verifyTimeoutMs: 0 },
    session: { connectMs: 0, eyeStartMs: 0, teardownMs: 0 },
    llm: { arm: input.arm, model: "fake-model", runIndex: input.runIndex, runs: 3 },
    tasks: [
      {
        taskId: task.id,
        title: task.title,
        category: task.category,
        status: task.status,
        outcome: input.outcome,
        startedAt: 0,
        durationMs: input.durationMs,
        toolCalls: 4,
        turns: 2,
        actionLatenciesMs: [],
        calls: [],
        failures: [],
        checks: [],
        settleTimeouts: 0,
        ...(input.outcome === "skipped"
          ? {}
          : {
              model: {
                arm: input.arm,
                model: "fake-model",
                calls: input.calls,
                inputTokens: input.inputTokens,
                outputTokens: input.outputTokens,
                totalTokens: input.inputTokens + input.outputTokens,
              },
            }),
      },
    ],
    summary: undefined as never,
    notes: [],
  } as unknown as BenchmarkRunResult;
}

describe("aggregateLlmRuns", () => {
  it("summarizes pass counts, median wall time, and API token totals per arm", () => {
    const aggregate = aggregateLlmRuns([
      fakeLlmRun({ arm: "phone_run", runIndex: 1, outcome: "passed", durationMs: 100, calls: 2, inputTokens: 200, outputTokens: 40 }),
      fakeLlmRun({ arm: "phone_run", runIndex: 2, outcome: "failed", durationMs: 300, calls: 4, inputTokens: 500, outputTokens: 90 }),
      fakeLlmRun({ arm: "phone_run", runIndex: 3, outcome: "passed", durationMs: 200, calls: 3, inputTokens: 300, outputTokens: 60 }),
    ]);
    const arm = aggregate.arms[0];
    expect(arm?.arm).toBe("phone_run");
    const task = arm?.tasks[0];
    expect(task).toMatchObject({ taskId: "X01", executed: 3, passed: 2, failed: 1, passRate: 2 / 3 });
    expect(task?.durationMsMedian).toBe(200);
    expect(task?.durationMsMin).toBe(100);
    expect(task?.durationMsMax).toBe(300);
    expect(task?.modelCalls).toBe(9);
    expect(task?.inputTokens).toBe(1000);
    expect(task?.outputTokens).toBe(190);
    expect(arm?.totals.inputTokens).toBe(1000);
  });
});
