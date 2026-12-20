/** Shared fakes for benchmark tests. No phone, TLS, or bridge is involved. */

import type { EyeActInput, EyeActResult, EyeState, EyeWatchResult } from "../src/index.js";
import type {
  BenchmarkDriver,
  BenchmarkDriverStatus,
  BenchmarkScreenshot,
  BenchmarkTask,
  FailureCategory,
  TaskResult,
} from "./types.js";

export function makeState(overrides: Partial<EyeState> = {}): EyeState {
  return {
    seq: 1,
    timestamp: 1,
    revision: 1,
    materializedAt: 1,
    app: { package: "com.clopsie.mock", title: "Mock" },
    screen: { width: 1080, height: 2400 },
    focused: null,
    visibleText: ["Home", "Settings"],
    interactive: [
      {
        ref: "e1",
        phoneRef: "n1",
        role: "button",
        label: "Settings",
        bounds: [48, 120, 672, 220],
        flags: ["clickable", "enabled"],
      },
    ],
    ocrText: [],
    ocrRegions: [],
    frame: null,
    nodeCount: 3,
    truncated: false,
    ...overrides,
  };
}

export function makeEyeActResult(
  input: EyeActInput,
  state: EyeState,
  overrides: Partial<EyeActResult> = {},
): EyeActResult {
  return {
    action: { ok: true, id: "a1", action: input.action, elapsedMs: 1 },
    settled: true,
    timedOut: false,
    changed: true,
    baseSeq: 0,
    baseRevision: 0,
    seq: state.seq,
    revision: state.revision,
    elapsedMs: 1,
    actionElapsedMs: 1,
    settleMs: 0,
    quietMs: 0,
    settleTimeoutMs: 1000,
    diff: null,
    state,
    ...overrides,
  };
}

export function makeTask(overrides: Partial<BenchmarkTask> = {}): BenchmarkTask {
  const base: BenchmarkTask = {
    id: "X01",
    title: "Test task",
    category: "apps",
    goal: "Open Settings in a synthetic fixture.",
    status: "ready",
    setup: ["Synthetic fixture only."],
    cleanup: ["None."],
    expectedEndState: {
      description: "Settings is foreground.",
      packageAnyOf: ["com.android.settings"],
    },
    passCriteria: ["Settings is foreground."],
    failCriteria: ["Settings is not foreground."],
    risk: {
      personalData: false,
      messaging: false,
      calls: false,
      payments: false,
      destructive: false,
      network: false,
      settingsMutation: false,
    },
    steps: [{ kind: "tap", target: { names: ["Settings"], match: "exact" } }],
  };
  return {
    ...base,
    ...overrides,
    expectedEndState: { ...base.expectedEndState, ...(overrides.expectedEndState ?? {}) },
    risk: { ...base.risk, ...(overrides.risk ?? {}) },
  };
}

export interface FakeDriverOptions {
  state?: EyeState;
  connectError?: unknown;
  eyeStartError?: unknown;
  stateHandler?: () => Promise<EyeState> | EyeState;
  watchHandler?: (options: { sinceRevision?: number; timeoutMs?: number }) => Promise<EyeWatchResult> | EyeWatchResult;
  actHandler?: (input: EyeActInput) => Promise<EyeActResult> | EyeActResult;
}

export class FakeDriver implements BenchmarkDriver {
  readonly name = "fake";
  readonly calls: string[] = [];
  stateValue: EyeState;
  stopCalls = 0;
  private readonly options: FakeDriverOptions;

  constructor(options: FakeDriverOptions = {}) {
    this.options = options;
    this.stateValue = options.state ?? makeState();
  }

  async connect(): Promise<void> {
    this.calls.push("connect");
    if (this.options.connectError !== undefined) throw this.options.connectError;
  }

  async eyeStart(): Promise<void> {
    this.calls.push("eyeStart");
    if (this.options.eyeStartError !== undefined) throw this.options.eyeStartError;
  }

  async eyeState(): Promise<EyeState> {
    this.calls.push("eyeState");
    if (this.options.stateHandler !== undefined) return await this.options.stateHandler();
    return this.stateValue;
  }

  async eyeWatch(options: { sinceRevision?: number; timeoutMs?: number }): Promise<EyeWatchResult> {
    this.calls.push("eyeWatch");
    if (this.options.watchHandler !== undefined) return await this.options.watchHandler(options);
    return {
      changed: false,
      timedOut: true,
      sinceSeq: null,
      sinceRevision: options.sinceRevision ?? null,
      seq: this.stateValue.seq,
      revision: this.stateValue.revision,
      timestamp: this.stateValue.timestamp,
      state: this.stateValue,
      diff: null,
    };
  }

  async eyeAct(input: EyeActInput): Promise<EyeActResult> {
    this.calls.push(`eyeAct:${input.action}`);
    const result =
      this.options.actHandler !== undefined
        ? await this.options.actHandler(input)
        : makeEyeActResult(input, this.stateValue);
    this.stateValue = result.state;
    return result;
  }

  async screenshot(): Promise<BenchmarkScreenshot> {
    this.calls.push("screenshot");
    return { width: 1080, height: 2400, bytes: 123, seq: 2 };
  }

  status(): BenchmarkDriverStatus {
    return { sensitivePackages: [], killSwitchEngaged: false };
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.calls.push("stop");
  }
}

export function failureCountOf(tasks: readonly TaskResult[], category: FailureCategory): number {
  return tasks.reduce((sum, task) => sum + task.failures.filter((failure) => failure.category === category).length, 0);
}