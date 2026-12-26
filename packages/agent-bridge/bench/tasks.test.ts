import { describe, expect, it } from "vitest";
import type { BenchmarkTask } from "./types.js";
import { BENCH_NOTE_TEXT, benchmarkTasks } from "./tasks.js";
import { CANONICAL_TASK_COUNT, validateTaskCatalog } from "./validate.js";
import { buildDryRun, estimateToolCalls } from "./report.js";

function cloneTask(task: BenchmarkTask): BenchmarkTask {
  return JSON.parse(JSON.stringify(task)) as BenchmarkTask;
}

describe("A03 benchmark task catalog", () => {
  it("contains exactly the canonical 21 tasks with no validation issues", () => {
    expect(benchmarkTasks).toHaveLength(CANONICAL_TASK_COUNT);
    expect(validateTaskCatalog(benchmarkTasks, { requireCanonicalCount: true })).toEqual([]);
    expect(new Set(benchmarkTasks.map((task) => task.id)).size).toBe(CANONICAL_TASK_COUNT);
  });

  it("marks blocked and setup-dependent tasks honestly", () => {
    const blocked = benchmarkTasks.filter((task) => task.status === "blocked").map((task) => task.id);
    const needsSetup = benchmarkTasks.filter((task) => task.status === "needs_setup").map((task) => task.id);
    expect(blocked).toEqual(["T14", "T17", "T20"]);
    expect(needsSetup).toEqual(["T06", "T09", "T15", "T16"]);
    for (const task of benchmarkTasks) {
      if (task.status === "blocked") {
        expect(task.blockedOn?.length ?? 0).toBeGreaterThan(0);
      }
      if (task.status === "needs_setup") {
        expect(task.needsSetupReason?.length ?? 0).toBeGreaterThan(0);
      }
    }
  });

  it("keeps every task synthetic and non-personal", () => {
    const serialized = JSON.stringify(benchmarkTasks);
    expect(serialized).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
    expect(serialized).not.toMatch(/\b(?:tel|sms|mailto):/i);
    expect(serialized).not.toMatch(/https?:\/\/(?!example\.com(?:[/:?#]|$))/i);
    for (const task of benchmarkTasks) {
      expect(task.risk.personalData).toBe(false);
      expect(task.risk.messaging).toBe(false);
      expect(task.risk.calls).toBe(false);
      expect(task.risk.payments).toBe(false);
      expect(task.risk.destructive).toBe(false);
      expect(task.passCriteria.length).toBeGreaterThan(0);
      expect(task.failCriteria.length).toBeGreaterThan(0);
      expect(task.expectedEndState.description.length).toBeGreaterThan(0);
      expect(task.steps.length).toBeGreaterThan(0);
      expect(estimateToolCalls(task)).toBeGreaterThan(0);
    }
    const noteTask = benchmarkTasks.find((task) => task.id === "T09");
    expect(noteTask?.steps.some((step) => step.kind === "type" && step.text === BENCH_NOTE_TEXT)).toBe(true);
  });

  it("previews all tasks without a bridge", () => {
    const dryRun = buildDryRun(benchmarkTasks, { now: () => 1_700_000_000_000 });
    expect(dryRun.mode).toBe("dry-run");
    expect(dryRun.totalTasks).toBe(21);
    expect(dryRun.validation.ok).toBe(true);
    expect(dryRun.tasks).toHaveLength(21);
    expect(dryRun.statusCounts).toEqual({ ready: 14, needs_setup: 4, blocked: 3 });
    expect(dryRun.notes.join("\n")).toContain("no phone");
  });

  it("tags typing, multi-screen, and failure-recovery tasks for the LLM arms", () => {
    const tagged = (capability: string) =>
      benchmarkTasks.filter((task) => task.capabilities?.includes(capability as never)).map((task) => task.id);
    expect(tagged("typing")).toEqual(["T02", "T09", "T18"]);
    expect(tagged("multi-screen")).toContain("T19");
    expect(tagged("multi-screen")).toContain("T21");
    expect(tagged("failure-recovery")).toEqual(["T21"]);
  });

  it("reports schema, safety, and blocked-reason problems", () => {
    const first = cloneTask(benchmarkTasks[0] as BenchmarkTask);
    first.passCriteria = [];
    first.status = "blocked";
    delete first.blockedOn;
    (first.risk as unknown as { messaging: boolean }).messaging = true;
    first.steps = [{ kind: "type", text: "write to me@example.com" }];
    const second = cloneTask(benchmarkTasks[1] as BenchmarkTask);
    second.id = first.id;
    const issues = validateTaskCatalog([first, second]);
    const fields = issues.map((issue) => issue.field);
    expect(fields).toContain("passCriteria");
    expect(fields).toContain("blockedOn");
    expect(fields).toContain("risk.messaging");
    expect(fields).toContain("id");
    expect(issues.some((issue) => issue.message.includes("email-like"))).toBe(true);
  });
});