/**
 * Multi-run LLM benchmark orchestration on top of the existing runner.
 *
 * Fairness: both arms use the same task catalog order, the same driver factory
 * (fresh session per repeat), the same per-task/total deadlines, and the same
 * end-state verifier in runBenchmark. Blocked and needs_setup tasks keep the
 * runner's skipped semantics and are never scored as model failures.
 *
 * Persisted output is usage totals and verifier outcomes only. Raw scripts,
 * model messages, and typed text are never written to the result.
 */

import type {
  BenchmarkDriver,
  BenchmarkRunResult,
  BenchmarkTask,
  LlmArm,
  TaskCapability,
  TaskCategory,
  TaskStatus,
} from "./types.js";
import { LLM_ARMS, TASK_CAPABILITIES } from "./types.js";
import type { BenchModelClient } from "./model-client.js";
import { ObserveActPolicy, PhoneRunPolicy } from "./llm-policy.js";
import { runBenchmark, type BenchmarkPolicy } from "./runner.js";
import { percentile } from "./report.js";

export const DEFAULT_LLM_CAPABILITIES: readonly TaskCapability[] = [...TASK_CAPABILITIES];

/** Tasks tagged with any of the requested capabilities, in catalog order. */
export function selectLlmTasks(
  tasks: readonly BenchmarkTask[],
  capabilities: readonly TaskCapability[] = DEFAULT_LLM_CAPABILITIES,
): BenchmarkTask[] {
  const wanted = new Set<TaskCapability>(capabilities);
  return tasks.filter((task) => (task.capabilities ?? []).some((capability) => wanted.has(capability)));
}

export interface LlmTaskAggregate {
  taskId: string;
  title: string;
  category: TaskCategory;
  status: TaskStatus;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  blocked: number;
  passRate: number | null;
  durationMsMedian: number | null;
  durationMsMin: number | null;
  durationMsMax: number | null;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
  turns: number;
}

export interface LlmArmAggregate {
  arm: LlmArm;
  model: string;
  runs: number;
  tasks: LlmTaskAggregate[];
  totals: {
    executed: number;
    passed: number;
    failed: number;
    skipped: number;
    blocked: number;
    passRate: number | null;
    modelCalls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    toolCalls: number;
    turns: number;
  };
}

export interface LlmAggregateReport {
  arms: LlmArmAggregate[];
}

export interface LlmBenchmarkOutcome {
  schemaVersion: 1;
  kind: "llm-benchmark";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  model: string;
  arms: LlmArm[];
  runsPerArm: number;
  maxTurns: number;
  runs: BenchmarkRunResult[];
  aggregate: LlmAggregateReport;
  notes: string[];
}

interface TaskAccumulator {
  taskId: string;
  title: string;
  category: TaskCategory;
  status: TaskStatus;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  blocked: number;
  durations: number[];
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
  turns: number;
}

function finishTask(acc: TaskAccumulator): LlmTaskAggregate {
  return {
    taskId: acc.taskId,
    title: acc.title,
    category: acc.category,
    status: acc.status,
    executed: acc.executed,
    passed: acc.passed,
    failed: acc.failed,
    skipped: acc.skipped,
    blocked: acc.blocked,
    passRate: acc.executed > 0 ? acc.passed / acc.executed : null,
    durationMsMedian: percentile(acc.durations, 50),
    durationMsMin: acc.durations.length > 0 ? Math.min(...acc.durations) : null,
    durationMsMax: acc.durations.length > 0 ? Math.max(...acc.durations) : null,
    modelCalls: acc.modelCalls,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    totalTokens: acc.totalTokens,
    toolCalls: acc.toolCalls,
    turns: acc.turns,
  };
}

/** Aggregate repeated runs per arm and task. Reads task results only, never summaries. */
export function aggregateLlmRuns(runs: readonly BenchmarkRunResult[]): LlmAggregateReport {
  const byArm = new Map<LlmArm, { model: string; runs: number; tasks: Map<string, TaskAccumulator> }>();
  for (const run of runs) {
    if (run.llm === undefined) continue;
    let arm = byArm.get(run.llm.arm);
    if (arm === undefined) {
      arm = { model: run.llm.model, runs: 0, tasks: new Map() };
      byArm.set(run.llm.arm, arm);
    }
    arm.runs += 1;
    for (const task of run.tasks) {
      let acc = arm.tasks.get(task.taskId);
      if (acc === undefined) {
        acc = {
          taskId: task.taskId,
          title: task.title,
          category: task.category,
          status: task.status,
          executed: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          blocked: 0,
          durations: [],
          modelCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          toolCalls: 0,
          turns: 0,
        };
        arm.tasks.set(task.taskId, acc);
      }
      if (task.status === "blocked") acc.blocked += 1;
      if (task.outcome === "skipped") {
        acc.skipped += 1;
        continue;
      }
      acc.executed += 1;
      if (task.outcome === "passed") acc.passed += 1;
      else acc.failed += 1;
      acc.durations.push(task.durationMs);
      acc.modelCalls += task.model?.calls ?? 0;
      acc.inputTokens += task.model?.inputTokens ?? 0;
      acc.outputTokens += task.model?.outputTokens ?? 0;
      acc.totalTokens += task.model?.totalTokens ?? 0;
      acc.toolCalls += task.toolCalls;
      acc.turns += task.turns;
    }
  }
  return {
    arms: [...byArm.entries()].map(([armId, arm]) => {
      const tasks = [...arm.tasks.values()].map(finishTask);
      const totals = tasks.reduce(
        (sum, task) => ({
          executed: sum.executed + task.executed,
          passed: sum.passed + task.passed,
          failed: sum.failed + task.failed,
          skipped: sum.skipped + task.skipped,
          blocked: sum.blocked + task.blocked,
          modelCalls: sum.modelCalls + task.modelCalls,
          inputTokens: sum.inputTokens + task.inputTokens,
          outputTokens: sum.outputTokens + task.outputTokens,
          totalTokens: sum.totalTokens + task.totalTokens,
          toolCalls: sum.toolCalls + task.toolCalls,
          turns: sum.turns + task.turns,
        }),
        {
          executed: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          blocked: 0,
          modelCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          toolCalls: 0,
          turns: 0,
        },
      );
      const armTotals: LlmArmAggregate["totals"] = {
        ...totals,
        passRate: totals.executed > 0 ? totals.passed / totals.executed : null,
      };
      return { arm: armId, model: arm.model, runs: arm.runs, tasks, totals: armTotals };
    }),
  };
}

export interface RunLlmBenchmarkOptions {
  driverFactory: () => Promise<BenchmarkDriver>;
  client: BenchModelClient;
  tasks?: readonly BenchmarkTask[];
  arms?: readonly LlmArm[];
  runs?: number;
  maxTurns?: number;
  includeSetup?: boolean;
  maxTaskMs?: number;
  maxTotalMs?: number;
  verifyTimeoutMs?: number;
  resetHomeBetweenTasks?: boolean;
  device?: string;
  transport?: string;
  stateDir?: string;
  now?: () => number;
}

function policyForArm(arm: LlmArm, client: BenchModelClient, maxTurns: number): BenchmarkPolicy {
  return arm === "phone_run"
    ? new PhoneRunPolicy(client, { maxTurns })
    : new ObserveActPolicy(client, { maxTurns });
}

/**
 * Run each arm for the requested repeats. A fresh driver session is created per
 * repeat through the factory; catalog order and deadlines are identical per arm.
 */
export async function runLlmBenchmark(options: RunLlmBenchmarkOptions): Promise<LlmBenchmarkOutcome> {
  const now = options.now ?? Date.now;
  const arms = options.arms ?? [...LLM_ARMS];
  const runsPerArm = options.runs ?? 3;
  const maxTurns = options.maxTurns ?? 30;
  if (arms.length === 0) throw new RangeError("at least one LLM arm is required");
  for (const arm of arms) {
    if (!(LLM_ARMS as readonly string[]).includes(arm)) throw new RangeError(`unknown LLM arm "${String(arm)}"`);
  }
  if (!Number.isSafeInteger(runsPerArm) || runsPerArm < 1 || runsPerArm > 10) {
    throw new RangeError("runs must be an integer between 1 and 10");
  }
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 500) {
    throw new RangeError("maxTurns must be an integer between 1 and 500");
  }
  const startedAtMs = now();
  const runs: BenchmarkRunResult[] = [];
  for (const arm of arms) {
    for (let runIndex = 1; runIndex <= runsPerArm; runIndex += 1) {
      const driver = await options.driverFactory();
      const result = await runBenchmark({
        driver,
        ...(options.tasks !== undefined ? { tasks: options.tasks } : {}),
        policy: policyForArm(arm, options.client, maxTurns),
        ...(options.includeSetup !== undefined ? { includeSetup: options.includeSetup } : {}),
        ...(options.maxTaskMs !== undefined ? { maxTaskMs: options.maxTaskMs } : {}),
        ...(options.maxTotalMs !== undefined ? { maxTotalMs: options.maxTotalMs } : {}),
        ...(options.verifyTimeoutMs !== undefined ? { verifyTimeoutMs: options.verifyTimeoutMs } : {}),
        ...(options.resetHomeBetweenTasks !== undefined ? { resetHomeBetweenTasks: options.resetHomeBetweenTasks } : {}),
        ...(options.device !== undefined ? { device: options.device } : {}),
        ...(options.transport !== undefined ? { transport: options.transport } : {}),
        ...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
        now,
      });
      result.llm = { arm, model: options.client.model, runIndex, runs: runsPerArm };
      runs.push(result);
    }
  }
  const finishedAtMs = now();
  return {
    schemaVersion: 1,
    kind: "llm-benchmark",
    startedAt: new Date(startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: Math.max(0, finishedAtMs - startedAtMs),
    model: options.client.model,
    arms: [...arms],
    runsPerArm,
    maxTurns,
    runs,
    aggregate: aggregateLlmRuns(runs),
    notes: [
      "Same task catalog order, deadlines, reset, and end-state verifier for every arm and repeat.",
      "Blocked and needs_setup tasks are skipped by the runner and never scored as model failures.",
      "Token totals come from provider API usage fields; scripts and typed text are not persisted.",
    ],
  };
}

function formatMs(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(1)} ms`;
}

function formatPassRate(value: number | null): string {
  return value === null ? "-" : `${(value * 100).toFixed(1)}%`;
}

export function formatLlmHumanReport(outcome: LlmBenchmarkOutcome): string {
  const lines = [
    "# A03 Agent Bridge LLM benchmark",
    "",
    `Started: ${outcome.startedAt}`,
    `Finished: ${outcome.finishedAt}`,
    `Wall time: ${formatMs(outcome.durationMs)}`,
    `Model: ${outcome.model}`,
    `Arms: ${outcome.arms.join(", ")}; repeats per arm: ${outcome.runsPerArm}; max turns per task: ${outcome.maxTurns}`,
    "",
  ];
  for (const arm of outcome.aggregate.arms) {
    const totals = arm.totals;
    lines.push(
      `## ${arm.arm} (${arm.model}, ${arm.runs} run(s))`,
      "",
      `- Executed: ${totals.executed}, passed: ${totals.passed}, failed: ${totals.failed}, skipped: ${totals.skipped} (blocked: ${totals.blocked})`,
      `- Pass rate: ${formatPassRate(totals.passRate)}`,
      `- Model calls: ${totals.modelCalls}; input tokens: ${totals.inputTokens}; output tokens: ${totals.outputTokens}; total tokens: ${totals.totalTokens}`,
      `- Tool calls: ${totals.toolCalls}; turns: ${totals.turns}`,
      "",
      "| Task | Passed/executed | Pass rate | Median wall | Model calls | Input tok | Output tok | Tool calls |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const task of arm.tasks) {
      lines.push(
        `| ${task.taskId} ${task.title.replace(/\|/g, "\\|")} | ${task.passed}/${task.executed} | ${formatPassRate(task.passRate)} | ${formatMs(task.durationMsMedian)} | ${task.modelCalls} | ${task.inputTokens} | ${task.outputTokens} | ${task.toolCalls} |`,
      );
    }
    lines.push("");
  }
  lines.push("## Notes", "");
  for (const note of outcome.notes) lines.push(`- ${note}`);
  return `${lines.join("\n")}\n`;
}
