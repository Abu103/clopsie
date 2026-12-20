import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import { FakeDriver, makeEyeActResult, makeState, makeTask } from "./test-support.js";
import { runBenchmark } from "./runner.js";

const settingsState = () =>
  makeState({
    seq: 2,
    revision: 2,
    app: { package: "com.android.settings", title: "Settings" },
    visibleText: ["Settings"],
    interactive: [],
  });

describe("benchmark runner with a mocked bridge", () => {
  it("runs a task to a passing end state and records calls, turns, and latency", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, settingsState()),
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(result.mode).toBe("live");
    expect(result.session.error).toBeUndefined();
    expect(result.summary).toMatchObject({ totalTasks: 1, executed: 1, passed: 1, failed: 0, skipped: 0, passRate: 1 });
    const task = result.tasks[0];
    expect(task?.outcome).toBe("passed");
    expect(task?.toolCalls).toBe(3);
    expect(task?.turns).toBe(2);
    expect(task?.calls.map((call) => call.tool)).toEqual(["eye_state", "eye_act", "eye_state"]);
    expect(task?.actionLatenciesMs).toHaveLength(1);
    expect(result.summary.actionLatency.count).toBe(1);
    expect(driver.calls).toContain("eyeAct:tap");
    expect(driver.stopCalls).toBe(1);
  });

  it("maps a phone stale_ref action failure to the stale_ref taxonomy", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: () => {
        throw new BridgeError("action_failed", "phone rejected tap", { details: { code: "stale_ref" } });
      },
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    const task = result.tasks[0];
    expect(task?.outcome).toBe("failed");
    expect(task?.failures[0]).toMatchObject({ category: "stale_ref", source: "step", stepKind: "tap" });
    expect(task?.checks).toEqual([]);
  });

  it("maps a missing selector to perception", async () => {
    const driver = new FakeDriver({ state: makeState({ interactive: [] }) });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    const task = result.tasks[0];
    expect(task?.outcome).toBe("failed");
    expect(task?.failures[0]).toMatchObject({ category: "perception", source: "step" });
    expect(task?.toolCalls).toBe(1);
  });

  it("classifies a wrong final package as wrong_tap", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, makeState()),
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    const task = result.tasks[0];
    expect(task?.outcome).toBe("failed");
    expect(task?.failures[0]).toMatchObject({ category: "wrong_tap", source: "verify" });
    expect(task?.checks.some((entry) => !entry.ok)).toBe(true);
  });

  it("classifies an unchanged screen after a settle timeout as settle", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) =>
        makeEyeActResult(input, makeState(), { settled: false, timedOut: true, changed: false }),
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    const task = result.tasks[0];
    expect(task?.settleTimeouts).toBe(1);
    expect(task?.failures[0]).toMatchObject({ category: "settle", source: "verify" });
  });

  it("returns a setup failure when the session cannot connect", async () => {
    const driver = new FakeDriver({
      connectError: new BridgeError("not_paired", "no phone is paired"),
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      resetHomeBetweenTasks: false,
    });
    expect(result.session.error).toMatchObject({ category: "setup", source: "session" });
    expect(result.tasks[0]?.outcome).toBe("skipped");
    expect(result.summary.executed).toBe(0);
    expect(driver.stopCalls).toBe(1);
  });

  it("enforces the per-task deadline as a timeout", async () => {
    const driver = new FakeDriver({
      stateHandler: () => new Promise(() => {}),
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask({ steps: [{ kind: "observe" }] })],
      maxTaskMs: 50,
      maxTotalMs: 5_000,
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    const task = result.tasks[0];
    expect(task?.outcome).toBe("failed");
    expect(task?.failures[0]?.category).toBe("timeout");
  });

  it("skips blocked and needs_setup tasks without calling actions", async () => {
    const blocked = makeTask({ id: "X02", status: "blocked", blockedOn: ["#59"] });
    const setup = makeTask({ id: "X03", status: "needs_setup", needsSetupReason: "human setup" });
    const driver = new FakeDriver({ state: makeState() });
    const result = await runBenchmark({
      driver,
      tasks: [blocked, setup],
      resetHomeBetweenTasks: false,
    });
    expect(result.tasks.map((task) => task.outcome)).toEqual(["skipped", "skipped"]);
    expect(result.tasks[0]?.skipReason).toContain("#59");
    expect(result.tasks[1]?.skipReason).toContain("--include-setup");
    expect(driver.calls.some((call) => call.startsWith("eyeAct"))).toBe(false);
  });

  it("runs a needs_setup task when includeSetup is true", async () => {
    const setup = makeTask({
      id: "X03",
      status: "needs_setup",
      needsSetupReason: "human setup",
      steps: [{ kind: "observe" }],
    });
    const driver = new FakeDriver({ state: makeState({ app: { package: "com.android.settings", title: "Settings" } }) });
    const result = await runBenchmark({
      driver,
      tasks: [setup],
      includeSetup: true,
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    expect(result.tasks[0]?.outcome).toBe("passed");
  });
});