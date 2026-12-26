/** Percentiles, dry-run previews, and human/JSON report formatting. */

import type {
  BenchmarkRunResult,
  BenchmarkStep,
  BenchmarkTask,
  DryRunResult,
  LlmArm,
  TaskPreview,
  TaskValidationIssue,
} from "./types.js";
import { validateTaskCatalog } from "./validate.js";

/** Nearest-rank percentile. Returns null for an empty sample. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  if (!Number.isFinite(p) || p < 0 || p > 100) {
    throw new RangeError("percentile must be between 0 and 100");
  }
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? null;
}

export function estimateToolCalls(task: BenchmarkTask): number {
  return task.steps.reduce((sum, step) => sum + estimateStepCalls(step), 0);
}

function estimateStepCalls(step: BenchmarkStep): number {
  switch (step.kind) {
    case "observe":
    case "wait":
    case "key":
    case "screenshot":
      return 1;
    case "scroll":
      return step.target === undefined ? 1 : 2;
    case "type":
      return step.target === undefined ? 1 : 2;
    case "tap":
    case "longPress":
    case "swipe":
      return 2;
    default:
      return 1;
  }
}

export function buildTaskPreview(task: BenchmarkTask): TaskPreview {
  return {
    id: task.id,
    title: task.title,
    category: task.category,
    status: task.status,
    ...(task.blockedOn !== undefined ? { blockedOn: [...task.blockedOn] } : {}),
    ...(task.needsSetupReason !== undefined ? { needsSetupReason: task.needsSetupReason } : {}),
    stepCount: task.steps.length,
    estimatedToolCalls: estimateToolCalls(task),
    goal: task.goal,
    expectedEndState: task.expectedEndState.description,
    passCriteria: [...task.passCriteria],
    setup: [...task.setup],
    cleanup: [...task.cleanup],
    requiresSensitivePackageWaiver: task.requiresSensitivePackageWaiver === true,
    ...(task.capabilities !== undefined ? { capabilities: [...task.capabilities] } : {}),
  };
}

export function buildDryRun(
  tasks: readonly BenchmarkTask[],
  options: {
    policyName?: string;
    now?: () => number;
    llmPlan?: { arms: LlmArm[]; runsPerArm: number; tasks: number; totalTaskRuns: number };
  } = {},
): DryRunResult {
  const issues = validateTaskCatalog(tasks);
  const counts = { ready: 0, needs_setup: 0, blocked: 0 };
  for (const task of tasks) counts[task.status] += 1;
  const notes: string[] = [];
  if (issues.length === 0) {
    notes.push("Task catalog validation passed.");
  } else {
    notes.push(`Task catalog validation found ${issues.length} issue(s); fix them before a live run.`);
  }
  notes.push("Dry run only: no phone, bridge, or ADB call was made.");
  if (counts.needs_setup > 0) {
    notes.push(`${counts.needs_setup} task(s) need human setup and are skipped unless --include-setup is passed.`);
  }
  if (counts.blocked > 0) {
    notes.push(`${counts.blocked} task(s) are blocked and are never executed.`);
  }
  notes.push("A baseline is meaningful only after #58 and #59 land; see docs/benchmarks/README.md.");
  if (options.llmPlan !== undefined) {
    notes.push(
      `LLM plan: arms ${options.llmPlan.arms.join(", ")}, ${options.llmPlan.runsPerArm} run(s) per arm, ${options.llmPlan.tasks} task(s), ${options.llmPlan.totalTaskRuns} task runs. No model or phone call was made.`,
    );
  }
  return {
    schemaVersion: 1,
    mode: "dry-run",
    generatedAt: new Date((options.now ?? Date.now)()).toISOString(),
    policy: options.policyName ?? "scripted",
    ...(options.llmPlan !== undefined ? { llmPlan: options.llmPlan } : {}),
    totalTasks: tasks.length,
    statusCounts: counts,
    validation: { ok: issues.length === 0, issues },
    tasks: tasks.map((task) => buildTaskPreview(task)),
    notes,
  };
}

export function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function formatMs(value: number | null): string {
  return value === null ? "-" : `${value.toFixed(1)} ms`;
}

function formatPercent(value: number | null): string {
  return value === null ? "-" : `${(value * 100).toFixed(1)}%`;
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatIssues(issues: readonly TaskValidationIssue[]): string {
  if (issues.length === 0) return "Validation: OK\n";
  return ["Validation: FAILED", ...issues.map((issue) => `- ${issue.taskId}.${issue.field}: ${issue.message}`), ""].join(
    "\n",
  );
}

export function formatTaskList(tasks: readonly BenchmarkTask[]): string {
  const lines = [
    `A03 benchmark tasks (${tasks.length})`,
    "",
    "| ID | Status | Category | Steps | Est. calls | Title |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const task of tasks) {
    lines.push(
      `| ${task.id} | ${task.status} | ${task.category} | ${task.steps.length} | ${estimateToolCalls(task)} | ${escapeCell(task.title)} |`,
    );
  }
  const blocked = tasks.filter((task) => task.status === "blocked");
  if (blocked.length > 0) {
    lines.push("", "Blocked:");
    for (const task of blocked) {
      lines.push(`- ${task.id}: ${(task.blockedOn ?? []).join(", ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatHumanReport(result: BenchmarkRunResult | DryRunResult): string {
  if (result.mode === "dry-run") return formatDryRunReport(result);
  return formatLiveReport(result);
}

function formatDryRunReport(result: DryRunResult): string {
  const lines = [
    "# A03 Agent Bridge benchmark (dry run)",
    "",
    `Generated: ${result.generatedAt}`,
    `Policy: ${result.policy}`,
    `Tasks: ${result.totalTasks} (${result.statusCounts.ready} ready, ${result.statusCounts.needs_setup} needs setup, ${result.statusCounts.blocked} blocked)`,
    "",
    formatIssues(result.validation.issues).trimEnd(),
    "",
    "| ID | Status | Category | Steps | Est. calls | Expected end state |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const task of result.tasks) {
    lines.push(
      `| ${task.id} | ${task.status} | ${task.category} | ${task.stepCount} | ${task.estimatedToolCalls} | ${escapeCell(task.expectedEndState)} |`,
    );
  }
  lines.push("", "## Notes", "");
  for (const note of result.notes) lines.push(`- ${note}`);
  return `${lines.join("\n")}\n`;
}

function formatLiveReport(result: BenchmarkRunResult): string {
  const summary = result.summary;
  const lines = [
    "# A03 Agent Bridge benchmark",
    "",
    `Started: ${result.startedAt}`,
    `Finished: ${result.finishedAt}`,
    `Wall time: ${formatMs(result.durationMs)}`,
    `Policy: ${result.policy}`,
    `Device: ${result.device ?? "(default paired phone)"}`,
    `Transport: ${result.transport ?? "(auto)"}`,
    "",
    "## Summary",
    "",
    `- Tasks: ${summary.totalTasks} (${summary.readyTasks} ready, ${summary.needsSetupTasks} needs setup, ${summary.blockedTasks} blocked)`,
    `- Executed: ${summary.executed}, passed: ${summary.passed}, failed: ${summary.failed}, skipped: ${summary.skipped}`,
    `- Pass rate: ${formatPercent(summary.passRate)}`,
    `- Tool calls: ${summary.toolCalls}; turns: ${summary.turns}`,
    ...(summary.modelCalls > 0
      ? [`- Model calls: ${summary.modelCalls}; input tokens: ${summary.inputTokens}; output tokens: ${summary.outputTokens}`]
      : []),
    `- Task wall time: p50 ${formatMs(summary.taskDuration.p50Ms)}, p95 ${formatMs(summary.taskDuration.p95Ms)}`,
    `- Action wall time: p50 ${formatMs(summary.actionLatency.p50Ms)}, p95 ${formatMs(summary.actionLatency.p95Ms)} (n=${summary.actionLatency.count})`,
    `- Settle timeouts observed: ${summary.settleTimeouts}`,
    `- Stopped early by max-total-ms: ${summary.stoppedEarly ? "yes" : "no"}`,
  ];
  if (result.session.error !== undefined) {
    lines.push(
      "",
      "Session setup failed:",
      `- ${result.session.error.category}: ${result.session.error.message}`,
    );
  }
  lines.push(
    "",
    "## Tasks",
    "",
    "| ID | Task | Status | Outcome | Wall | Calls | Turns | Primary failure |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  for (const task of result.tasks) {
    const primary = task.failures[0];
    lines.push(
      `| ${task.taskId} | ${escapeCell(task.title)} | ${task.status} | ${task.outcome} | ${formatMs(task.durationMs)} | ${task.toolCalls} | ${task.turns} | ${primary?.category ?? "-"} |`,
    );
  }

  const failedTasks = result.tasks.filter((task) => task.outcome === "failed");
  if (failedTasks.length > 0) {
    lines.push("", "## Failures", "");
    for (const task of failedTasks) {
      lines.push(`### ${task.taskId} ${task.title}`, "");
      for (const failure of task.failures) {
        const where = failure.stepIndex !== undefined ? ` step ${failure.stepIndex + 1}` : "";
        lines.push(`- ${failure.category}${where}: ${failure.message}`);
      }
      const failedChecks = task.checks.filter((entry) => !entry.ok);
      if (failedChecks.length > 0) {
        lines.push("- failed checks:");
        for (const entry of failedChecks) lines.push(`  - ${entry.check}: ${entry.detail}`);
      }
      lines.push("");
    }
  }

  const notRun = result.tasks.filter((task) => task.outcome === "skipped");
  if (notRun.length > 0) {
    lines.push("## Skipped and blocked", "");
    for (const task of notRun) {
      lines.push(`- ${task.taskId} (${task.status}): ${task.skipReason ?? "skipped"}`);
    }
    lines.push("");
  }

  lines.push("## Failure taxonomy", "", "| Category | Count |", "| --- | --- |");
  for (const category of Object.keys(summary.failureCounts) as Array<keyof typeof summary.failureCounts>) {
    lines.push(`| ${category} | ${summary.failureCounts[category]} |`);
  }

  if (result.notes.length > 0) {
    lines.push("", "## Notes", "");
    for (const note of result.notes) lines.push(`- ${note}`);
  }
  lines.push(
    "",
    "Device baseline reminder: this report is only a baseline after #58 and #59 have landed on the measured build.",
  );
  return `${lines.join("\n")}\n`;
}