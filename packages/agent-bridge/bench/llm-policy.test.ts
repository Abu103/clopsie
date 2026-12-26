import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import { FakeDriver, makeEyeActResult, makeState, makeTask } from "./test-support.js";
import { FakeModelClient, textTurn, toolResultCount, toolTurn } from "./llm-test-support.js";
import { ObserveActPolicy, PhoneRunPolicy, parsePhoneActArguments } from "./llm-policy.js";
import { runBenchmark } from "./runner.js";

const settingsState = () =>
  makeState({
    seq: 2,
    revision: 2,
    app: { package: "com.android.settings", title: "Settings" },
    visibleText: ["Settings"],
    interactive: [],
  });

describe("LLM observe/act policy", () => {
  it("loops observe, act, done and records API usage totals", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, settingsState()),
    });
    const client = new FakeModelClient((request) => {
      const seen = toolResultCount(request);
      if (seen === 0) return toolTurn("phone_observe", {});
      if (seen === 1) return toolTurn("phone_act", { action: "tap", ref: "e1" });
      return toolTurn("done", { summary: "Settings is open" });
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new ObserveActPolicy(client, { maxTurns: 10 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(result.tasks[0]?.outcome).toBe("passed");
    expect(result.tasks[0]?.model).toEqual({
      arm: "phone_observe_act",
      model: "fake-model",
      calls: 3,
      inputTokens: 300,
      outputTokens: 60,
      totalTokens: 360,
    });
    expect(result.summary.modelCalls).toBe(3);
    expect(result.summary.inputTokens).toBe(300);
    expect(driver.calls.filter((call) => call === "eyeAct:tap")).toHaveLength(1);
    // The second model request must carry the observation back to the model.
    const secondRequest = client.requests[1];
    expect(JSON.stringify(secondRequest?.messages)).toContain("com.clopsie.mock");
  });

  it("feeds a refused action back to the model so it can recover", async () => {
    let attempts = 0;
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => {
        attempts += 1;
        if (attempts === 1) {
          throw new BridgeError("action_failed", "phone rejected tap", { details: { code: "stale_ref" } });
        }
        return makeEyeActResult(input, settingsState());
      },
    });
    const client = new FakeModelClient((request) => {
      const seen = toolResultCount(request);
      if (seen === 0) return toolTurn("phone_observe", {});
      if (seen <= 2) return toolTurn("phone_act", { action: "tap", ref: "e1" });
      return toolTurn("done", { summary: "recovered" });
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new ObserveActPolicy(client, { maxTurns: 10 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(result.tasks[0]?.outcome).toBe("passed");
    expect(attempts).toBe(2);
    expect(result.tasks[0]?.calls.some((call) => call.failureCategory === "stale_ref")).toBe(true);
  });

  it("stops at maxTurns with a timeout failure", async () => {
    const driver = new FakeDriver({ state: makeState() });
    const client = new FakeModelClient(() => toolTurn("phone_observe", {}));
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new ObserveActPolicy(client, { maxTurns: 3 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(result.tasks[0]?.outcome).toBe("failed");
    expect(result.tasks[0]?.failures[0]?.category).toBe("timeout");
    expect(result.tasks[0]?.model?.calls).toBe(3);
    expect(driver.calls.some((call) => call.startsWith("eyeAct"))).toBe(false);
  });

  it("records a redacted model failure without leaking keys into the result", async () => {
    const driver = new FakeDriver({ state: makeState() });
    const client = new FakeModelClient(() => {
      throw new Error("provider rejected Bearer sk-live-1234567890");
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new ObserveActPolicy(client, { maxTurns: 2 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    const serialized = JSON.stringify(result);
    expect(result.tasks[0]?.outcome).toBe("failed");
    expect(serialized).not.toContain("sk-live-1234567890");
    expect(serialized).toContain("[REDACTED]");
  });

  it("ends the loop when the model replies without tool calls", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, settingsState()),
    });
    const client = new FakeModelClient([
      toolTurn("phone_observe", {}),
      toolTurn("phone_act", { action: "tap", ref: "e1" }),
      textTurn("done"),
    ]);
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new ObserveActPolicy(client, { maxTurns: 10 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });
    expect(result.tasks[0]?.outcome).toBe("passed");
  });
});

describe("LLM phone_run policy", () => {
  it("validates the YAML script with the real phone_run parser before executing it", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, settingsState()),
    });
    const client = new FakeModelClient((request) => {
      if (toolResultCount(request) === 0) return toolTurn("phone_run", { script: '- explode: "x"\n' });
      return toolTurn("phone_run", { script: '- tapOn: "Settings"\n' });
    });
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new PhoneRunPolicy(client, { maxTurns: 5 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(result.tasks[0]?.outcome).toBe("passed");
    expect(result.tasks[0]?.model?.arm).toBe("phone_run");
    expect(result.tasks[0]?.model?.calls).toBe(2);
    // Only the valid second script reached the phone: exactly one tap.
    expect(driver.calls.filter((call) => call === "eyeAct:tap")).toHaveLength(1);
    // The parser error was fed back to the model for the retry.
    expect(JSON.stringify(client.requests[1]?.messages)).toContain("explode");
  });

  it("never persists raw typed text from a phone_run script", async () => {
    const driver = new FakeDriver({
      state: makeState(),
      actHandler: (input) => makeEyeActResult(input, settingsState()),
    });
    const client = new FakeModelClient([
      toolTurn("phone_run", { script: '- tapOn: "Settings"\n- inputText: "do-not-store-me"\n' }),
    ]);
    const result = await runBenchmark({
      driver,
      tasks: [makeTask()],
      policy: new PhoneRunPolicy(client, { maxTurns: 5 }),
      verifyTimeoutMs: 0,
      resetHomeBetweenTasks: false,
    });

    expect(result.tasks[0]?.outcome).toBe("passed");
    expect(JSON.stringify(result)).not.toContain("do-not-store-me");
  });
});

describe("parsePhoneActArguments", () => {
  it("keeps only known, typed action fields", () => {
    expect(
      parsePhoneActArguments({ action: "tap", ref: "e1", settleTimeoutMs: 500, injected: "x" }),
    ).toEqual({ action: "tap", ref: "e1", settleTimeoutMs: 500 });
  });

  it("rejects unknown actions and wrong types", () => {
    expect(() => parsePhoneActArguments({ action: "explode" })).toThrow(/action/);
    expect(() => parsePhoneActArguments({ action: "tap", x: 1.5 })).toThrow(/x/);
    expect(() => parsePhoneActArguments("tap")).toThrow();
  });
});
