/**
 * Benchmark runner: drives one phone through the existing Agent Bridge surface,
 * records tool calls and latency, and classifies failures with the fixed
 * taxonomy. It never talks to ADB or the phone directly.
 */

import type {
  EyeActInput,
  EyeActResult,
  EyeActToolResult,
  EyeState,
  EyeStateToolResult,
  EyeWatchResult,
  EyeWatchToolResult,
} from "../src/index.js";
import { executePhoneRun, type PhoneRunBridge, type PhoneRunResult } from "../src/phone-run.js";
import type {
  BenchmarkDriver,
  BenchmarkRunResult,
  BenchmarkScreenshot,
  BenchmarkStep,
  BenchmarkSummary,
  BenchmarkTask,
  EndStateCheckResult,
  FailureCounts,
  FailureRecord,
  LatencySummary,
  ModelMetrics,
  TaskCleanupResult,
  TaskResult,
  ToolCallRecord,
  ToolName,
} from "./types.js";
import { FAILURE_TAXONOMY } from "./types.js";
import { benchmarkTasks } from "./tasks.js";
import { assertValidTaskCatalog } from "./validate.js";
import { describeFailure, BenchmarkFailure, StepFailure } from "./taxonomy.js";
import { describeSelector, findNode, swipeFractionCoordinates } from "./selectors.js";
import { classifyVerificationFailure, endStatePassed, evaluateEndState } from "./end-state.js";
import { percentile } from "./report.js";

const DEFAULT_MAX_TASK_MS = 120_000;
const DEFAULT_MAX_TOTAL_MS = 30 * 60_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 3_000;
const DEFAULT_SETTLE_TIMEOUT_MS = 3_000;
const RESET_HOME_SETTLE_MS = 500;

function safeActionSummary(input: EyeActInput): string {
  const target = input.ref !== undefined ? input.ref : input.x !== undefined && input.y !== undefined ? `${input.x},${input.y}` : "";
  switch (input.action) {
    case "tap":
      return `tap ${target}`;
    case "longPress":
      return `longPress ${target} for ${input.durationMs ?? 500} ms`;
    case "swipe":
      return `swipe ${target}`;
    case "type":
      return `type ${Buffer.byteLength(input.text ?? "", "utf8")} byte(s) (text redacted)`;
    case "scroll":
      return `scroll ${input.direction ?? "forward"} ${target}`.trim();
    case "focus":
      return `focus ${target}`;
    default:
      return input.action;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new BenchmarkFailure("timeout", `${label} exceeded ${timeoutMs} ms`));
    }, Math.max(1, timeoutMs));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

/** Narrow tool surface handed to a policy. Every call is recorded by the runner. */
export interface BenchmarkTools {
  state(): Promise<EyeState>;
  watch(options: { sinceRevision?: number; timeoutMs?: number }): Promise<EyeWatchResult>;
  act(input: EyeActInput): Promise<EyeActResult>;
  screenshot(): Promise<BenchmarkScreenshot>;
  latestState(): EyeState | null;
  lastSettleTimedOut(): boolean;
  /** Run one phone_run YAML script through the real executePhoneRun over these recorded tools. */
  phoneRun(script: string): Promise<PhoneRunResult>;
}

export interface PolicyContext {
  task: BenchmarkTask;
  tools: BenchmarkTools;
  turn(): void;
}

export interface BenchmarkPolicy {
  readonly name: string;
  run(context: PolicyContext): Promise<void>;
  /** API usage totals for the task that just ran (LLM policies only). */
  modelMetrics?(): ModelMetrics | undefined;
}

class RecordedTools implements BenchmarkTools {
  readonly calls: ToolCallRecord[] = [];
  private stateValue: EyeState | null = null;
  private settleTimedOut = false;
  private seq = 0;

  constructor(
    private readonly driver: BenchmarkDriver,
    private readonly now: () => number,
    private readonly deadline: number,
  ) {}

  latestState(): EyeState | null {
    return this.stateValue;
  }

  lastSettleTimedOut(): boolean {
    return this.settleTimedOut;
  }

  private timeoutFor(requestedMs: number | undefined): number {
    const remaining = this.deadline - this.now();
    if (remaining <= 0) {
      throw new BenchmarkFailure("timeout", "task deadline exceeded before the next bridge call");
    }
    const selected = requestedMs === undefined ? remaining : Math.min(requestedMs, remaining);
    return Math.max(1, Math.floor(selected));
  }

  private recordSuccess(
    tool: ToolName,
    startedAt: number,
    summary: string | undefined,
    extra: Partial<ToolCallRecord>,
  ): void {
    const record: ToolCallRecord = {
      seq: this.seq,
      tool,
      startedAt,
      durationMs: Math.max(0, this.now() - startedAt),
      ok: true,
      ...(summary !== undefined ? { summary } : {}),
      ...extra,
    };
    this.calls.push(record);
  }

  private recordFailure(tool: ToolName, startedAt: number, summary: string | undefined, error: unknown): BenchmarkFailure {
    const described = describeFailure(error);
    this.calls.push({
      seq: this.seq,
      tool,
      startedAt,
      durationMs: Math.max(0, this.now() - startedAt),
      ok: false,
      ...(summary !== undefined ? { summary } : {}),
      ...(described.code !== undefined ? { errorCode: described.code } : {}),
      failureCategory: described.category,
    });
    if (error instanceof BenchmarkFailure) return error;
    return new BenchmarkFailure(described.category, described.message, described.code, { cause: error });
  }

  private async call<T>(
    tool: ToolName,
    invoke: () => Promise<T>,
    options: {
      timeoutMs?: number;
      summary?: string;
      extra?: (value: T) => Partial<ToolCallRecord>;
    } = {},
  ): Promise<T> {
    this.seq += 1;
    const startedAt = this.now();
    try {
      const timeoutMs = this.timeoutFor(options.timeoutMs);
      const value = await withTimeout(invoke(), timeoutMs, tool);
      this.recordSuccess(tool, startedAt, options.summary, options.extra?.(value) ?? {});
      return value;
    } catch (error) {
      throw this.recordFailure(tool, startedAt, options.summary, error);
    }
  }

  async state(): Promise<EyeState> {
    const state = await this.call("eye_state", () => this.driver.eyeState());
    this.stateValue = state;
    return state;
  }

  async watch(options: { sinceRevision?: number; timeoutMs?: number }): Promise<EyeWatchResult> {
    const requested = options.timeoutMs ?? 15_000;
    const result = await this.call("eye_watch", () => this.driver.eyeWatch(options), {
      timeoutMs: requested + 2_000,
      summary: `watch ${requested} ms`,
      extra: (value) => ({
        timedOut: value.timedOut,
        changed: value.changed,
        revision: value.revision,
      }),
    });
    this.stateValue = result.state;
    return result;
  }

  async act(input: EyeActInput): Promise<EyeActResult> {
    const summary = safeActionSummary(input);
    const budget = (input.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS) + 15_000;
    const result = await this.call("eye_act", () => this.driver.eyeAct(input), {
      timeoutMs: budget,
      summary,
      extra: (value) => ({
        action: input.action,
        timedOut: value.timedOut,
        settled: value.settled,
        changed: value.changed,
        revision: value.revision,
        phoneElapsedMs: value.actionElapsedMs,
      }),
    });
    this.stateValue = result.state;
    this.settleTimedOut = result.timedOut;
    return result;
  }

  async screenshot(): Promise<BenchmarkScreenshot> {
    return this.call("screenshot", () => this.driver.screenshot(), {
      summary: "screenshot (metadata only)",
      extra: (value) => ({ summary: `screenshot ${value.width}x${value.height}, ${value.bytes} bytes` }),
    });
  }

  async phoneRun(script: string): Promise<PhoneRunResult> {
    const scriptBytes = Buffer.byteLength(script, "utf8");
    // executePhoneRun reads bridge.eyeState synchronously; the recorded tools
    // keep the latest state current after every act/watch, so prime it once.
    // It never reads the device field, so the bench adapter leaves it unset.
    const bridge: PhoneRunBridge = {
      eyeState: () =>
        ({
          state: this.latestState() as EyeState,
          device: undefined,
        }) as unknown as EyeStateToolResult,
      eyeWatch: async (_device, options) =>
        ({
          ...(await this.watch(options ?? {})),
          device: undefined,
        }) as unknown as EyeWatchToolResult,
      eyeAct: async (_device, input) =>
        ({
          ...(await this.act(input as EyeActInput)),
          device: undefined,
        }) as unknown as EyeActToolResult,
    };
    return this.call("phone_run", async () => {
      if (this.latestState() === null) await this.state();
      return executePhoneRun(bridge, { script });
    }, {
      summary: `phone_run script ${scriptBytes} byte(s) (script redacted)`,
      extra: (value) => ({
        summary: `phone_run script ${scriptBytes} byte(s) (script redacted), ${value.stepsRun} step(s) run${value.ok ? "" : `, failed step ${value.failedStep ?? "?"}`}`,
        ...(value.error !== undefined ? { errorCode: value.error.code } : {}),
      }),
    });
  }
}

async function selectNode(tools: BenchmarkTools, selector: Parameters<typeof findNode>[1], label: string): Promise<string> {
  const state = await tools.state();
  const node = findNode(state, selector);
  if (node === undefined) {
    throw new BenchmarkFailure("perception", `${label} not found: ${describeSelector(selector)}`);
  }
  return node.ref;
}

function settleOrDefault(value: number | undefined): number {
  return value ?? DEFAULT_SETTLE_TIMEOUT_MS;
}

async function executeStep(step: BenchmarkStep, tools: BenchmarkTools): Promise<void> {
  switch (step.kind) {
    case "observe":
      await tools.state();
      return;
    case "wait": {
      const state = tools.latestState() ?? (await tools.state());
      const result = await tools.watch({
        sinceRevision: state.revision,
        timeoutMs: step.timeoutMs ?? 2_000,
      });
      if (step.required === true && result.timedOut) {
        throw new BenchmarkFailure("settle", `wait timed out after ${step.timeoutMs ?? 2_000} ms`);
      }
      return;
    }
    case "key":
      await tools.act({ action: step.key, settleTimeoutMs: settleOrDefault(step.settleTimeoutMs) });
      return;
    case "tap": {
      const ref = await selectNode(tools, step.target, "tap target");
      await tools.act({ action: "tap", ref, settleTimeoutMs: settleOrDefault(step.settleTimeoutMs) });
      return;
    }
    case "longPress": {
      const ref = await selectNode(tools, step.target, "longPress target");
      await tools.act({
        action: "longPress",
        ref,
        durationMs: step.durationMs ?? 500,
        settleTimeoutMs: settleOrDefault(step.settleTimeoutMs),
      });
      return;
    }
    case "type": {
      if (step.target !== undefined) {
        const ref = await selectNode(tools, step.target, "type target");
        await tools.act({
          action: "type",
          text: step.text,
          ref,
          settleTimeoutMs: settleOrDefault(step.settleTimeoutMs),
        });
      } else {
        await tools.act({
          action: "type",
          text: step.text,
          settleTimeoutMs: settleOrDefault(step.settleTimeoutMs),
        });
      }
      return;
    }
    case "swipe": {
      const state = tools.latestState() ?? (await tools.state());
      const coordinates = swipeFractionCoordinates(state, step.from, step.to);
      await tools.act({
        action: "swipe",
        ...coordinates,
        durationMs: step.durationMs ?? 300,
        settleTimeoutMs: settleOrDefault(step.settleTimeoutMs),
      });
      return;
    }
    case "scroll": {
      if (step.target !== undefined) {
        const ref = await selectNode(tools, step.target, "scroll target");
        await tools.act({
          action: "scroll",
          direction: step.direction,
          ref,
          settleTimeoutMs: settleOrDefault(step.settleTimeoutMs),
        });
      } else {
        await tools.act({
          action: "scroll",
          direction: step.direction,
          settleTimeoutMs: settleOrDefault(step.settleTimeoutMs),
        });
      }
      return;
    }
    case "screenshot":
      await tools.screenshot();
      return;
    default: {
      const exhaustive: never = step;
      throw new BenchmarkFailure("setup", `unknown benchmark step ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** Deterministic reference policy. It does not reason; it follows the task plan. */
export class ScriptedPolicy implements BenchmarkPolicy {
  readonly name = "scripted";

  async run(context: PolicyContext): Promise<void> {
    for (const [index, step] of context.task.steps.entries()) {
      context.turn();
      try {
        await executeStep(step, context.tools);
      } catch (error) {
        throw new StepFailure(index, step.kind, error);
      }
    }
  }
}

async function verifyEndState(
  tools: BenchmarkTools,
  task: BenchmarkTask,
  verifyTimeoutMs: number,
  now: () => number,
): Promise<EndStateCheckResult[]> {
  let state = await tools.state();
  let checks = evaluateEndState(state, task.expectedEndState);
  if (endStatePassed(checks) || verifyTimeoutMs <= 0) return checks;
  const deadline = now() + verifyTimeoutMs;
  while (now() < deadline) {
    const remaining = deadline - now();
    const result = await tools.watch({
      sinceRevision: state.revision,
      timeoutMs: Math.max(1, Math.min(remaining, 10_000)),
    });
    state = result.state;
    checks = evaluateEndState(state, task.expectedEndState);
    if (endStatePassed(checks)) return checks;
    if (result.timedOut) break;
  }
  return checks;
}

function finalSummary(state: EyeState | null): TaskResult["finalState"] {
  if (state === null) return undefined;
  return {
    package: state.app.package,
    title: state.app.title,
    revision: state.revision,
    nodeCount: state.nodeCount,
  };
}

function failureRecord(
  taskId: string,
  source: FailureRecord["source"],
  error: unknown,
): FailureRecord {
  const described = describeFailure(error);
  const stepIndex = error instanceof StepFailure ? error.stepIndex : undefined;
  const stepKind = error instanceof StepFailure ? (error.stepKind as BenchmarkStep["kind"]) : undefined;
  return {
    taskId,
    category: described.category,
    source,
    message: described.message,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(stepKind !== undefined ? { stepKind } : {}),
    ...(described.code !== undefined ? { errorCode: described.code } : {}),
  };
}

function skippedResult(task: BenchmarkTask, reason: string, now: () => number): TaskResult {
  return {
    taskId: task.id,
    title: task.title,
    category: task.category,
    status: task.status,
    outcome: "skipped",
    skipReason: reason,
    ...(task.blockedOn !== undefined ? { blockedOn: [...task.blockedOn] } : {}),
    startedAt: now(),
    durationMs: 0,
    toolCalls: 0,
    turns: 0,
    actionLatenciesMs: [],
    calls: [],
    failures: [],
    checks: [],
    settleTimeouts: 0,
  };
}

async function resetHome(
  driver: BenchmarkDriver,
  now: () => number,
): Promise<TaskCleanupResult> {
  const startedAt = now();
  try {
    await withTimeout(
      driver.eyeAct({ action: "home", settleTimeoutMs: RESET_HOME_SETTLE_MS }),
      5_000,
      "reset home",
    );
    return { ok: true, durationMs: Math.max(0, now() - startedAt) };
  } catch (error) {
    const described = describeFailure(error);
    return {
      ok: false,
      durationMs: Math.max(0, now() - startedAt),
      message: `${described.category}: ${described.message}`,
    };
  }
}

interface RunTaskOptions {
  driver: BenchmarkDriver;
  policy: BenchmarkPolicy;
  maxTaskMs: number;
  totalDeadline: number;
  verifyTimeoutMs: number;
  resetHomeBetweenTasks: boolean;
  now: () => number;
}

async function runTask(task: BenchmarkTask, options: RunTaskOptions): Promise<TaskResult> {
  const startedAt = options.now();
  const deadline = Math.min(startedAt + options.maxTaskMs, options.totalDeadline);
  const tools = new RecordedTools(options.driver, options.now, deadline);
  const failures: FailureRecord[] = [];
  let turns = 0;
  let checks: EndStateCheckResult[] = [];
  let verificationRan = false;

  try {
    await options.policy.run({
      task,
      tools,
      turn: () => {
        turns += 1;
      },
    });
  } catch (error) {
    failures.push(failureRecord(task.id, "step", error));
  }
  const model = options.policy.modelMetrics?.();

  if (failures.length === 0) {
    verificationRan = true;
    turns += 1;
    try {
      checks = await verifyEndState(tools, task, options.verifyTimeoutMs, options.now);
    } catch (error) {
      failures.push(failureRecord(task.id, "verify", error));
    }
    if (failures.length === 0 && !endStatePassed(checks)) {
      const failedChecks = checks.filter((entry) => !entry.ok).map((entry) => entry.check);
      failures.push({
        taskId: task.id,
        category: classifyVerificationFailure(checks, { settleTimedOut: tools.lastSettleTimedOut() }),
        source: "verify",
        message:
          failedChecks.length > 0
            ? `end state not reached: ${failedChecks.join("; ")}`
            : "end state verification produced no checks",
      });
    }
  }

  const durationMs = Math.max(0, options.now() - startedAt);
  const outcome = failures.length === 0 ? "passed" : "failed";
  const latestState = tools.latestState();
  const result: TaskResult = {
    taskId: task.id,
    title: task.title,
    category: task.category,
    status: task.status,
    outcome,
    startedAt,
    durationMs,
    toolCalls: tools.calls.length,
    turns,
    actionLatenciesMs: tools.calls
      .filter((call) => call.tool === "eye_act")
      .map((call) => call.durationMs),
    calls: tools.calls,
    failures,
    checks,
    settleTimeouts: tools.calls.filter((call) => call.tool === "eye_act" && call.timedOut === true).length,
    ...(latestState !== null ? { finalState: finalSummary(latestState) } : {}),
    ...(model !== undefined ? { model } : {}),
  };

  if (options.resetHomeBetweenTasks && result.outcome !== "skipped") {
    result.cleanup = await resetHome(options.driver, options.now);
  }

  return result;
}

function latencySummary(values: readonly number[]): LatencySummary {
  if (values.length === 0) {
    return { count: 0, minMs: null, p50Ms: null, p95Ms: null, maxMs: null };
  }
  return {
    count: values.length,
    minMs: Math.min(...values),
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    maxMs: Math.max(...values),
  };
}

function emptyFailureCounts(): FailureCounts {
  const counts = {} as FailureCounts;
  for (const category of FAILURE_TAXONOMY) counts[category] = 0;
  return counts;
}

export function buildSummary(tasks: readonly TaskResult[]): BenchmarkSummary {
  const executed = tasks.filter((task) => task.outcome !== "skipped");
  const passed = tasks.filter((task) => task.outcome === "passed").length;
  const failed = tasks.filter((task) => task.outcome === "failed").length;
  const skipped = tasks.filter((task) => task.outcome === "skipped").length;
  const failureCounts = emptyFailureCounts();
  for (const task of tasks) {
    for (const failure of task.failures) failureCounts[failure.category] += 1;
  }
  return {
    totalTasks: tasks.length,
    readyTasks: tasks.filter((task) => task.status === "ready").length,
    needsSetupTasks: tasks.filter((task) => task.status === "needs_setup").length,
    blockedTasks: tasks.filter((task) => task.status === "blocked").length,
    executed: executed.length,
    passed,
    failed,
    skipped,
    passRate: executed.length > 0 ? passed / executed.length : null,
    toolCalls: tasks.reduce((sum, task) => sum + task.toolCalls, 0),
    turns: tasks.reduce((sum, task) => sum + task.turns, 0),
    settleTimeouts: tasks.reduce((sum, task) => sum + task.settleTimeouts, 0),
    taskDuration: latencySummary(executed.map((task) => task.durationMs)),
    actionLatency: latencySummary(executed.flatMap((task) => task.actionLatenciesMs)),
    failureCounts,
    stoppedEarly: tasks.some((task) => task.outcome === "skipped" && task.skipReason === "max-total-ms reached"),
    modelCalls: tasks.reduce((sum, task) => sum + (task.model?.calls ?? 0), 0),
    inputTokens: tasks.reduce((sum, task) => sum + (task.model?.inputTokens ?? 0), 0),
    outputTokens: tasks.reduce((sum, task) => sum + (task.model?.outputTokens ?? 0), 0),
    totalTokens: tasks.reduce((sum, task) => sum + (task.model?.totalTokens ?? 0), 0),
  };
}

export interface RunBenchmarkOptions {
  driver: BenchmarkDriver;
  tasks?: readonly BenchmarkTask[];
  taskIds?: readonly string[];
  includeSetup?: boolean;
  policy?: BenchmarkPolicy;
  maxTaskMs?: number;
  maxTotalMs?: number;
  verifyTimeoutMs?: number;
  resetHomeBetweenTasks?: boolean;
  device?: string;
  transport?: string;
  stateDir?: string;
  now?: () => number;
}

export async function runBenchmark(options: RunBenchmarkOptions): Promise<BenchmarkRunResult> {
  const now = options.now ?? Date.now;
  const policy = options.policy ?? new ScriptedPolicy();
  const maxTaskMs = options.maxTaskMs ?? DEFAULT_MAX_TASK_MS;
  const maxTotalMs = options.maxTotalMs ?? DEFAULT_MAX_TOTAL_MS;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const resetHomeBetweenTasks = options.resetHomeBetweenTasks ?? true;
  if (!Number.isSafeInteger(maxTaskMs) || maxTaskMs < 50) throw new RangeError("maxTaskMs must be at least 50");
  if (!Number.isSafeInteger(maxTotalMs) || maxTotalMs < 50) throw new RangeError("maxTotalMs must be at least 50");
  if (!Number.isSafeInteger(verifyTimeoutMs) || verifyTimeoutMs < 0) {
    throw new RangeError("verifyTimeoutMs must be a non-negative integer");
  }

  const catalog = options.tasks ?? benchmarkTasks;
  const selectedIds = options.taskIds === undefined ? null : [...options.taskIds];
  let tasks = selectedIds === null ? [...catalog] : catalog.filter((task) => selectedIds.includes(task.id));
  if (selectedIds !== null) {
    const missing = selectedIds.filter((id) => !catalog.some((task) => task.id === id));
    if (missing.length > 0) throw new RangeError(`unknown benchmark task id(s): ${missing.join(", ")}`);
    tasks = selectedIds.map((id) => catalog.find((task) => task.id === id) as BenchmarkTask);
  }
  assertValidTaskCatalog(tasks);

  const startedAtMs = now();
  const totalDeadline = startedAtMs + maxTotalMs;
  const startedAt = new Date(startedAtMs).toISOString();
  const session = {
    connectMs: 0,
    eyeStartMs: 0,
    teardownMs: 0,
  } as BenchmarkRunResult["session"];
  const notes: string[] = [];

  try {
    const connectStart = now();
    await withTimeout(options.driver.connect(), Math.min(maxTotalMs, 60_000), "bridge connect");
    session.connectMs = Math.max(0, now() - connectStart);
    const eyeStartStart = now();
    await withTimeout(options.driver.eyeStart(), Math.min(maxTotalMs, 60_000), "eye start");
    session.eyeStartMs = Math.max(0, now() - eyeStartStart);
    try {
      const status = options.driver.status();
      session.sensitivePackages = [...status.sensitivePackages];
      session.killSwitchEngaged = status.killSwitchEngaged;
      const waiverTasks = tasks.filter((task) => task.requiresSensitivePackageWaiver === true);
      if (waiverTasks.length > 0 && status.sensitivePackages.length > 0) {
        notes.push(
          `PC sensitive-package guard is active (${status.sensitivePackages.join(", ")}). ` +
            `${waiverTasks.map((task) => task.id).join(", ")} need the documented benchmark waiver or they will fail with permission.`,
        );
      }
    } catch (error) {
      notes.push(`driver.status() failed: ${describeFailure(error).message}`);
    }
  } catch (error) {
    session.error = failureRecord("SESSION", "session", error);
    try {
      await withTimeout(options.driver.stop(), 10_000, "session teardown");
    } catch {
      // The session failure is the primary result.
    }
    const tasksSkipped = tasks.map((task) => skippedResult(task, "session setup failed", now));
    return finishRun({
      startedAt,
      now,
      policy,
      options,
      tasksSkipped,
      session,
      notes,
      maxTaskMs,
      maxTotalMs,
      verifyTimeoutMs,
      selectedIds,
    });
  }

  const results: TaskResult[] = [];
  try {
    for (const task of tasks) {
      if (now() >= totalDeadline) {
        results.push(skippedResult(task, "max-total-ms reached", now));
        continue;
      }
      if (task.status === "blocked") {
        results.push(skippedResult(task, `blocked: ${(task.blockedOn ?? []).join(", ") || task.status}`, now));
        continue;
      }
      if (task.status === "needs_setup" && options.includeSetup !== true) {
        results.push(skippedResult(task, "needs human setup; rerun with --include-setup", now));
        continue;
      }
      results.push(
        await runTask(task, {
          driver: options.driver,
          policy,
          maxTaskMs,
          totalDeadline,
          verifyTimeoutMs,
          resetHomeBetweenTasks,
          now,
        }),
      );
    }
  } finally {
    const teardownStart = now();
    try {
      await withTimeout(options.driver.stop(), 15_000, "session teardown");
    } catch (error) {
      session.teardownError = describeFailure(error).message;
      notes.push(`teardown failed: ${session.teardownError}`);
    }
    session.teardownMs = Math.max(0, now() - teardownStart);
  }

  if (results.some((task) => task.outcome === "skipped" && task.skipReason === "needs human setup; rerun with --include-setup")) {
    notes.push("Some needs_setup tasks were skipped. Perform their documented setup, then rerun with --include-setup.");
  }
  if (results.some((task) => task.status === "blocked")) {
    notes.push("Blocked tasks are reported but never executed; see blockedOn for the dependency.");
  }

  return finishRun({
    startedAt,
    now,
    policy,
    options,
    tasksSkipped: results,
    session,
    notes,
    maxTaskMs,
    maxTotalMs,
    verifyTimeoutMs,
    selectedIds,
  });
}

function finishRun(input: {
  startedAt: string;
  now: () => number;
  policy: BenchmarkPolicy;
  options: RunBenchmarkOptions;
  tasksSkipped: TaskResult[];
  session: BenchmarkRunResult["session"];
  notes: string[];
  maxTaskMs: number;
  maxTotalMs: number;
  verifyTimeoutMs: number;
  selectedIds: string[] | null;
}): BenchmarkRunResult {
  const finishedAtMs = input.now();
  return {
    schemaVersion: 1,
    mode: "live",
    startedAt: input.startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: Math.max(0, finishedAtMs - Date.parse(input.startedAt)),
    policy: input.policy.name,
    ...(input.options.device !== undefined ? { device: input.options.device } : {}),
    ...(input.options.transport !== undefined ? { transport: input.options.transport } : {}),
    ...(input.options.stateDir !== undefined ? { stateDir: input.options.stateDir } : {}),
    selection: {
      taskIds: input.selectedIds,
      includeSetup: input.options.includeSetup === true,
      maxTaskMs: input.maxTaskMs,
      maxTotalMs: input.maxTotalMs,
      verifyTimeoutMs: input.verifyTimeoutMs,
    },
    session: input.session,
    tasks: input.tasksSkipped,
    summary: buildSummary(input.tasksSkipped),
    notes: input.notes,
  };
}

export { DEFAULT_MAX_TASK_MS, DEFAULT_MAX_TOTAL_MS, DEFAULT_VERIFY_TIMEOUT_MS };