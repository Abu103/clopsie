import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterInvokeOptions,
  AdapterPlan,
  AdapterResponse,
  ModelContext,
  VisionModelAdapter,
} from "../src/adapters.js";
import {
  LIVE_DRIVER_MAX_FPS,
  LiveDriver,
  parseLiveDecision,
  type LiveDriverActionResult,
  type LiveDriverAction,
  type LiveDriverBridgePort,
  type LiveDriverClock,
  type LiveDriverConsent,
  type LiveDriverEvent,
  type LiveDriverOptions,
  type LiveDriverResult,
} from "../src/live-driver.js";
import { jpegBytes } from "./helpers.js";

const activeDrivers: Array<{ driver: LiveDriver; runPromise: Promise<LiveDriverResult> | null }> = [];

afterEach(async () => {
  for (const entry of activeDrivers.splice(0)) {
    try {
      entry.driver.stop("test_cleanup");
    } catch {
      // Skeleton or already stopped.
    }
    if (entry.runPromise !== null) {
      await entry.runPromise.catch(() => undefined);
    }
  }
});

function startDriver(driver: LiveDriver): Promise<LiveDriverResult> {
  const runPromise = driver.run();
  activeDrivers.push({ driver, runPromise });
  return runPromise;
}

class ManualClock implements LiveDriverClock {
  private current: number;
  private timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];

  constructor(start = 1_000) {
    this.current = start;
  }

  now = (): number => this.current;

  schedule = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.current + ms, fn, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  advance(ms: number): void {
    this.current += ms;
    for (const timer of [...this.timers].sort((a, b) => a.at - b.at)) {
      if (!timer.cancelled && timer.at <= this.current) {
        timer.cancelled = true;
        timer.fn();
      }
    }
    this.timers = this.timers.filter((timer) => !timer.cancelled);
  }

  pending(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }
}

type SubscriptionOptions = { includeScreenshots: boolean; maxFps: number; maxEvents?: number };

class FakeBridgePort implements LiveDriverBridgePort {
  readonly subscribed: SubscriptionOptions[] = [];
  readonly actions: LiveDriverAction[] = [];
  readonly handlers = new Set<(message: unknown) => void>();
  readonly results: LiveDriverActionResult[] = [];
  subscribeCalls = 0;
  unsubscribeCalls = 0;
  onMessageCalls = 0;

  async subscribe(options: SubscriptionOptions): Promise<void> {
    this.subscribeCalls += 1;
    this.subscribed.push(options);
  }

  onMessage(handler: (message: unknown) => void): () => void {
    this.onMessageCalls += 1;
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  emit(message: unknown): void {
    for (const handler of [...this.handlers]) handler(message);
  }

  async act(action: LiveDriverAction): Promise<LiveDriverActionResult> {
    this.actions.push(action);
    return this.results.shift() ?? { ok: true };
  }

  async unsubscribe(): Promise<void> {
    this.unsubscribeCalls += 1;
  }
}

class StubAdapter implements VisionModelAdapter {
  readonly name = "stub";
  readonly kind = "local";
  readonly preparedContexts: ModelContext[] = [];
  readonly plans: AdapterPlan[] = [];
  readonly invocations: Array<{ plan: AdapterPlan; options: AdapterInvokeOptions }> = [];

  constructor(private readonly responses: Array<string | AdapterResponse> = []) {}

  prepare(context: ModelContext): AdapterPlan {
    this.preparedContexts.push(context);
    const plan: AdapterPlan = {
      adapter: this.name,
      kind: this.kind,
      uploads: false,
      explicitActionRequired: true,
      summary: "offline stub adapter",
      stats: {
        keyframes: context.keyframes.length,
        timeline: context.timeline.length,
      },
      request: { prompt: context.prompt ?? "" },
    };
    this.plans.push(plan);
    return plan;
  }

  async invoke(plan: AdapterPlan, options: AdapterInvokeOptions): Promise<AdapterResponse> {
    this.invocations.push({ plan, options });
    const next = this.responses.shift() ?? JSON.stringify({ type: "stop", reason: "script_done" });
    if (typeof next === "string") {
      return { adapter: this.name, ok: true, text: next };
    }
    return next;
  }
}

const PIPELINE = {
  gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
  packer: { minThumbnails: 1, maxThumbnails: 3 },
} as const;

const NODES = [
  { ref: "n1", role: "window", flags: ["enabled"], bounds: [0, 0, 16, 16] },
  {
    ref: "n2",
    role: "button",
    label: "Save",
    flags: ["clickable", "enabled"],
    bounds: [0, 0, 8, 8],
    parent: "n1",
    text: "Save",
  },
];

function snapshot(seq: number, timestamp: number): Record<string, unknown> {
  return {
    type: "snapshot",
    seq,
    timestamp,
    package: "com.demo",
    screen: { width: 16, height: 16 },
    nodes: NODES,
  };
}

function screenshot(seq: number, timestamp: number, color: [number, number, number] = [255, 0, 0]): Record<string, unknown> {
  return {
    type: "screenshot",
    seq,
    timestamp,
    format: "jpeg",
    width: 16,
    height: 16,
    data: Buffer.from(jpegBytes(16, 16, color[0], color[1], color[2])).toString("base64"),
  };
}

function consent(overrides: Partial<LiveDriverConsent> = {}): LiveDriverConsent {
  return {
    approved: true,
    maxDurationMs: 5_000,
    maxActions: 5,
    approvedBy: "operator",
    scope: "live test",
    ...overrides,
  };
}

function decision(value: unknown): string {
  return JSON.stringify(value);
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  }
}

function makeDriver(overrides: Partial<LiveDriverOptions> & { bridge: FakeBridgePort; adapter: StubAdapter }): LiveDriver {
  return new LiveDriver({
    consent: consent(),
    maxFps: LIVE_DRIVER_MAX_FPS,
    pipeline: PIPELINE,
    ...overrides,
  });
}

describe("live driver offline golden loop", () => {
  it("runs observe-decide-act with a stub adapter and simulated frames/actions", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([
      decision({ type: "act", action: "tap", ref: "n2", reason: "tap Save" }),
      decision({ type: "stop", reason: "done" }),
    ]);
    const events: LiveDriverEvent[] = [];
    const driver = makeDriver({
      bridge: port,
      adapter,
      clock,
      onEvent: (event) => events.push(event),
    });

    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    expect(port.subscribed[0]).toEqual({ includeScreenshots: true, maxFps: 3, maxEvents: 500 });
    expect(port.onMessageCalls).toBe(1);

    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    await waitFor(() => port.actions.length === 1, 2_000, "first action");
    expect(port.actions[0]).toEqual({ action: "tap", ref: "n2" });

    expect(adapter.preparedContexts).toHaveLength(1);
    expect(adapter.preparedContexts[0].metadata.source).toBe("live");
    expect(adapter.preparedContexts[0].keyframes.length).toBeGreaterThanOrEqual(1);
    expect(adapter.invocations).toHaveLength(1);
    expect(adapter.invocations[0].options.explicit).toBe(true);
    expect(adapter.invocations[0].options.signal?.aborted).toBe(false);

    port.emit(screenshot(3, 1_333, [0, 255, 0]));
    const result = await runPromise;
    expect(result).toMatchObject({
      status: "completed",
      reason: "done",
      steps: 2,
      actionsUsed: 1,
    });
    expect(result.refusal).toBeUndefined();
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(adapter.invocations).toHaveLength(2);
    expect(adapter.invocations.every((invocation) => invocation.options.explicit === true)).toBe(true);
    expect(port.handlers.size).toBe(0);
    expect(port.unsubscribeCalls).toBe(1);
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "observation",
      "decision",
      "action",
      "action_result",
      "observation",
      "decision",
      "stopped",
    ]);
    expect(events.at(-1)).toMatchObject({ type: "stopped", result: { status: "completed" } });
    expect(driver.status()).toMatchObject({
      state: "stopped",
      actionsUsed: 1,
      actionsRemaining: 4,
      result: { status: "completed" },
    });
  });

  it("aborts before any network when consent is denied or invalid", async () => {
    const cases: Array<{ label: string; value: LiveDriverConsent }> = [
      { label: "denied", value: consent({ approved: false }) },
      { label: "zero duration", value: consent({ maxDurationMs: 0 }) },
      { label: "zero actions", value: consent({ maxActions: 0 }) },
    ];
    for (const testCase of cases) {
      const clock = new ManualClock();
      const port = new FakeBridgePort();
      const adapter = new StubAdapter([decision({ type: "act", action: "tap", ref: "n2" })]);
      const driver = makeDriver({ bridge: port, adapter, consent: testCase.value, clock });
      const result = await startDriver(driver);
      expect(result.status, testCase.label).toBe("refused");
      expect(result.refusal, testCase.label).toMatchObject({
        source: "consent",
        code: testCase.label === "denied" ? "consent_denied" : "invalid_consent",
      });
      expect(port.subscribeCalls, testCase.label).toBe(0);
      expect(port.onMessageCalls, testCase.label).toBe(0);
      expect(port.handlers.size, testCase.label).toBe(0);
      expect(port.actions, testCase.label).toHaveLength(0);
      expect(adapter.preparedContexts, testCase.label).toHaveLength(0);
      expect(adapter.invocations, testCase.label).toHaveLength(0);
      expect(clock.pending(), testCase.label).toBe(0);
    }
  });

  it("only invokes the adapter with explicit session consent", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([decision({ type: "stop", reason: "done" })]);
    const driver = makeDriver({ bridge: port, adapter, clock });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    const result = await runPromise;
    expect(result.status).toBe("completed");
    expect(adapter.invocations).toHaveLength(1);
    expect(adapter.invocations[0].options.explicit).toBe(true);
    expect(adapter.invocations[0].options.signal).toBeInstanceOf(AbortSignal);
  });

  it("enforces the JPEG-in-JSON 3 fps cap", async () => {
    expect(LIVE_DRIVER_MAX_FPS).toBe(3);
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([]);
    expect(() => makeDriver({ bridge: port, adapter, clock, maxFps: 4 })).toThrowError(/maxFps/);
    expect(() => makeDriver({ bridge: port, adapter, clock, maxFps: 0 })).toThrowError(/maxFps/);

    const driver = makeDriver({ bridge: port, adapter, clock, maxFps: 2 });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    expect(port.subscribed[0]).toMatchObject({ includeScreenshots: true, maxFps: 2 });
    driver.stop("done");
    const result = await runPromise;
    expect(result.status).toBe("stopped");
  });

  it("ends the loop when the session duration expires", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([decision({ type: "act", action: "tap", ref: "n2" })]);
    const events: LiveDriverEvent[] = [];
    const driver = makeDriver({
      bridge: port,
      adapter,
      clock,
      consent: consent({ maxDurationMs: 1_000 }),
      onEvent: (event) => events.push(event),
    });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    clock.advance(1_000);
    const result = await runPromise;
    expect(result).toMatchObject({ status: "expired", reason: "max_duration", actionsUsed: 0 });
    expect(result.elapsedMs).toBe(1_000);
    expect(adapter.invocations).toHaveLength(0);
    expect(port.actions).toHaveLength(0);
    expect(port.handlers.size).toBe(0);
    expect(port.unsubscribeCalls).toBe(1);
    expect(clock.pending()).toBe(0);
    expect(events.at(-1)).toMatchObject({ type: "stopped", result: { status: "expired" } });
  });

  it("stops on the visible stop path and ignores later frames", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([
      decision({ type: "act", action: "tap", ref: "n2" }),
      decision({ type: "act", action: "tap", ref: "n2" }),
    ]);
    const events: LiveDriverEvent[] = [];
    const driver = makeDriver({
      bridge: port,
      adapter,
      clock,
      onEvent: (event) => events.push(event),
    });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    await waitFor(() => port.actions.length === 1, 2_000, "first action");
    expect(driver.status().state).toBe("running");

    driver.stop("operator stop");
    const result = await runPromise;
    expect(result).toMatchObject({ status: "stopped", reason: "operator stop", actionsUsed: 1 });
    expect(adapter.invocations[0].options.signal?.aborted).toBe(true);
    expect(port.handlers.size).toBe(0);
    expect(port.unsubscribeCalls).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "stopped", result: { status: "stopped" } });
    expect(driver.status()).toMatchObject({ state: "stopped", result: { status: "stopped" } });

    port.emit(screenshot(3, 1_333, [0, 255, 0]));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    expect(adapter.invocations).toHaveLength(1);
    expect(port.actions).toHaveLength(1);
    expect(() => driver.stop("again")).not.toThrow();
  });

  it("enforces the action budget", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([
      decision({ type: "act", action: "tap", ref: "n2" }),
      decision({ type: "act", action: "tap", ref: "n2" }),
      decision({ type: "act", action: "tap", ref: "n2" }),
    ]);
    const driver = makeDriver({
      bridge: port,
      adapter,
      clock,
      consent: consent({ maxActions: 2 }),
    });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    await waitFor(() => port.actions.length === 1, 2_000, "first action");
    port.emit(screenshot(3, 1_333, [0, 255, 0]));
    const result = await runPromise;
    expect(result).toMatchObject({
      status: "action_budget_exhausted",
      actionsUsed: 2,
    });
    expect(port.actions).toHaveLength(2);
    expect(adapter.invocations).toHaveLength(2);
    expect(port.handlers.size).toBe(0);
    expect(port.unsubscribeCalls).toBe(1);
  });

  it("propagates adapter refusals without acting", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([
      decision({ type: "refuse", code: "policy", reason: "will not tap that control" }),
    ]);
    const driver = makeDriver({ bridge: port, adapter, clock });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    const result = await runPromise;
    expect(result.status).toBe("refused");
    expect(result.refusal).toEqual({
      source: "adapter",
      code: "policy",
      message: "will not tap that control",
    });
    expect(port.actions).toHaveLength(0);
    expect(adapter.invocations).toHaveLength(1);
    expect(port.handlers.size).toBe(0);
  });

  it("propagates adapter ok:false refusals", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter([
      { adapter: "stub", ok: false, text: "provider refused the request" },
    ]);
    const driver = makeDriver({ bridge: port, adapter, clock });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    const result = await runPromise;
    expect(result.status).toBe("refused");
    expect(result.refusal).toMatchObject({
      source: "adapter",
      code: "adapter_refused",
      message: "provider refused the request",
    });
    expect(port.actions).toHaveLength(0);
  });

  it("propagates bridge refusals and stops sending actions", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    port.results.push({
      ok: false,
      code: "action_failed",
      reason: "password_refused",
      message: "phone rejected type (password_refused)",
    });
    const adapter = new StubAdapter([
      decision({ type: "act", action: "type", text: "secret", ref: "n3" }),
      decision({ type: "act", action: "tap", ref: "n2" }),
    ]);
    const driver = makeDriver({ bridge: port, adapter, clock });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    const result = await runPromise;
    expect(result.status).toBe("refused");
    expect(result.refusal).toEqual({
      source: "bridge",
      code: "password_refused",
      message: "phone rejected type (password_refused)",
    });
    expect(result.actionsUsed).toBe(1);
    expect(port.actions).toHaveLength(1);
    expect(adapter.invocations).toHaveLength(1);
    expect(port.handlers.size).toBe(0);
  });

  it("rejects invalid model decisions without acting", async () => {
    const clock = new ManualClock();
    const port = new FakeBridgePort();
    const adapter = new StubAdapter(["tap the button"]);
    const driver = makeDriver({ bridge: port, adapter, clock });
    const runPromise = startDriver(driver);
    await waitFor(() => port.subscribed.length === 1, 2_000, "subscribe");
    port.emit(snapshot(1, 1_000));
    port.emit(screenshot(2, 1_000));
    const result = await runPromise;
    expect(result).toMatchObject({ status: "error", reason: "invalid_decision" });
    expect(port.actions).toHaveLength(0);
  });
});

describe("live driver decision parsing", () => {
  function parseText(text: string) {
    return parseLiveDecision({ adapter: "stub", ok: true, text });
  }

  it("parses act, stop, and refuse decisions", () => {
    expect(parseText(JSON.stringify({ type: "act", action: "tap", ref: "n2" }))).toEqual({
      kind: "act",
      action: { action: "tap", ref: "n2" },
    });
    expect(
      parseText(JSON.stringify({ type: "act", action: { action: "swipe", x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 150 } })),
    ).toEqual({
      kind: "act",
      action: { action: "swipe", x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 150 },
    });
    expect(parseText(JSON.stringify({ type: "act", action: "launchApp", package: "com.example.app" }))).toEqual({
      kind: "act",
      action: { action: "launchApp", package: "com.example.app" },
    });
    expect(parseText(JSON.stringify({ type: "act", action: "openUrl", url: "https://example.com/path?q=1" }))).toEqual({
      kind: "act",
      action: { action: "openUrl", url: "https://example.com/path?q=1" },
    });
    expect(parseText(JSON.stringify({ type: "stop", reason: "done" }))).toEqual({ kind: "stop", reason: "done" });
    expect(parseText(JSON.stringify({ type: "refuse", code: "policy", reason: "no" }))).toEqual({
      kind: "refuse",
      reason: "no",
      code: "policy",
    });
    expect(
      parseLiveDecision({
        adapter: "stub",
        ok: true,
        text: "",
        structured: { refused: true, code: "safety", reason: "blocked" },
      }),
    ).toEqual({ kind: "refuse", reason: "blocked", code: "safety" });
  });

  it("rejects malformed or unsafe decisions", () => {
    expect(parseText("not json")).toMatchObject({ kind: "invalid" });
    expect(parseText(JSON.stringify({ type: "act", action: "fly" }))).toMatchObject({ kind: "invalid" });
    expect(parseText(JSON.stringify({ type: "act", action: "tap" }))).toMatchObject({ kind: "invalid" });
    expect(parseText(JSON.stringify({ type: "act", action: "tap", ref: "n2", x: 1, y: 2 }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "act", action: "tap", ref: "n2", extra: true }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "act", action: "openUrl", url: "file:///sdcard/x" }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "act", action: "openUrl", url: "http://user:pass@example.com" }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "act", action: "launchApp", package: "bad" }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "act", action: "scroll", direction: "sideways" }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "act", action: "notificationShade", mode: "read" }))).toMatchObject({
      kind: "invalid",
    });
    expect(parseText(JSON.stringify({ type: "refuse", reason: "" }))).toMatchObject({ kind: "invalid" });
    expect(parseText(JSON.stringify({ type: "stop", extra: 1 }))).toMatchObject({ kind: "invalid" });
  });
});
