/** Validation for the task catalog and reusable by runner tests. */

import type {
  BenchmarkStep,
  BenchmarkTask,
  ExpectedEndState,
  NodeSelector,
  TaskValidationIssue,
} from "./types.js";
import { TASK_CAPABILITIES, TASK_CATEGORIES, TASK_STATUSES } from "./types.js";
import { selectorHasCriterion } from "./selectors.js";

export const CANONICAL_TASK_COUNT = 21;

const ID_PATTERN = /^[A-Z][A-Z0-9_-]{1,23}$/;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const COMMUNICATION_SCHEME_PATTERN = /\b(?:tel|sms|mailto):/i;
const NON_EXAMPLE_URL_PATTERN = /https?:\/\/(?!example\.com(?:[/:?#]|$))[^\s]+/i;
const SETTLE_MIN_MS = 50;
const SETTLE_MAX_MS = 10_000;
const DURATION_MAX_MS = 60_000;

export interface ValidateTaskOptions {
  /** Require exactly {@link CANONICAL_TASK_COUNT} tasks (canonical catalog). */
  requireCanonicalCount?: boolean;
}

function issue(taskId: string, field: string, message: string): TaskValidationIssue {
  return { taskId, field, message };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.trim().length > 0);
}

function hasExpectedCheck(expected: ExpectedEndState): boolean {
  return (
    (expected.packageAnyOf !== undefined && expected.packageAnyOf.length > 0) ||
    (expected.packageNotAnyOf !== undefined && expected.packageNotAnyOf.length > 0) ||
    (expected.visibleTextIncludes !== undefined && expected.visibleTextIncludes.length > 0) ||
    (expected.visibleTextExcludes !== undefined && expected.visibleTextExcludes.length > 0) ||
    (expected.interactiveIncludes !== undefined && expected.interactiveIncludes.length > 0) ||
    (expected.interactiveChecks !== undefined && expected.interactiveChecks.length > 0) ||
    expected.focusedEditable === true ||
    expected.focusedTextIncludes !== undefined ||
    expected.appTitleIncludes !== undefined
  );
}

function validateSelector(selector: NodeSelector, taskId: string, field: string): TaskValidationIssue[] {
  const issues: TaskValidationIssue[] = [];
  if (!selectorHasCriterion(selector)) {
    issues.push(issue(taskId, field, "selector needs names, roles, requireFlags, or requireEditable"));
  }
  if (selector.names !== undefined && selector.names.length > 8) {
    issues.push(issue(taskId, field, "selector has more than 8 name candidates"));
  }
  if (selector.match !== undefined && selector.match !== "exact" && selector.match !== "contains") {
    issues.push(issue(taskId, field, 'match must be "exact" or "contains"'));
  }
  return issues;
}

function validateStep(step: BenchmarkStep, taskId: string, index: number, textBlob: string[]): TaskValidationIssue[] {
  const field = `steps[${index}]`;
  const issues: TaskValidationIssue[] = [];
  if (typeof step !== "object" || step === null || typeof step.kind !== "string") {
    return [issue(taskId, field, "step must be an object with a kind")];
  }
  const settle = (value: number | undefined): void => {
    if (value === undefined) return;
    if (!Number.isSafeInteger(value) || value < SETTLE_MIN_MS || value > SETTLE_MAX_MS) {
      issues.push(issue(taskId, field, `settleTimeoutMs must be ${SETTLE_MIN_MS}-${SETTLE_MAX_MS}`));
    }
  };
  switch (step.kind) {
    case "observe":
      return issues;
    case "wait": {
      if (step.timeoutMs !== undefined) {
        if (!Number.isSafeInteger(step.timeoutMs) || step.timeoutMs < 1 || step.timeoutMs > 120_000) {
          issues.push(issue(taskId, field, "wait timeoutMs must be 1-120000"));
        }
      }
      if (step.required !== undefined && typeof step.required !== "boolean") {
        issues.push(issue(taskId, field, "wait required must be a boolean"));
      }
      return issues;
    }
    case "key":
      if (step.key !== "back" && step.key !== "home" && step.key !== "recents") {
        issues.push(issue(taskId, field, "key must be back, home, or recents"));
      }
      settle(step.settleTimeoutMs);
      return issues;
    case "tap":
    case "longPress": {
      issues.push(...validateSelector(step.target, taskId, `${field}.target`));
      settle(step.settleTimeoutMs);
      if (step.kind === "longPress" && step.durationMs !== undefined) {
        if (!Number.isSafeInteger(step.durationMs) || step.durationMs < 1 || step.durationMs > DURATION_MAX_MS) {
          issues.push(issue(taskId, field, `durationMs must be 1-${DURATION_MAX_MS}`));
        }
      }
      return issues;
    }
    case "type": {
      if (!isNonEmptyString(step.text)) {
        issues.push(issue(taskId, field, "type text must be a non-empty string"));
      } else if (step.text.length > 1024) {
        issues.push(issue(taskId, field, "type text is longer than 1024 characters"));
      } else {
        textBlob.push(step.text);
      }
      if (step.target !== undefined) {
        issues.push(...validateSelector(step.target, taskId, `${field}.target`));
      }
      settle(step.settleTimeoutMs);
      return issues;
    }
    case "swipe": {
      const checkFractions = (pair: readonly [number, number], label: string): void => {
        if (
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          !pair.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)
        ) {
          issues.push(issue(taskId, field, `${label} must be two fractions between 0 and 1`));
        }
      };
      checkFractions(step.from, "from");
      checkFractions(step.to, "to");
      if (step.durationMs !== undefined) {
        if (!Number.isSafeInteger(step.durationMs) || step.durationMs < 1 || step.durationMs > DURATION_MAX_MS) {
          issues.push(issue(taskId, field, `durationMs must be 1-${DURATION_MAX_MS}`));
        }
      }
      settle(step.settleTimeoutMs);
      return issues;
    }
    case "scroll": {
      if (!["forward", "backward", "left", "right"].includes(step.direction)) {
        issues.push(issue(taskId, field, "scroll direction must be forward, backward, left, or right"));
      }
      if (step.target !== undefined) {
        issues.push(...validateSelector(step.target, taskId, `${field}.target`));
      }
      settle(step.settleTimeoutMs);
      return issues;
    }
    case "screenshot":
      return issues;
    default:
      return [issue(taskId, field, `unknown step kind "${(step as { kind?: unknown }).kind}"`)];
  }
}

function personalDataIssues(taskId: string, field: string, text: string): TaskValidationIssue[] {
  const issues: TaskValidationIssue[] = [];
  if (EMAIL_PATTERN.test(text)) issues.push(issue(taskId, field, "contains an email-like value"));
  if (COMMUNICATION_SCHEME_PATTERN.test(text)) {
    issues.push(issue(taskId, field, "contains tel:, sms:, or mailto: (calls and messages are out of scope)"));
  }
  if (NON_EXAMPLE_URL_PATTERN.test(text)) {
    issues.push(issue(taskId, field, "contains a non-example.com URL"));
  }
  return issues;
}

/** Return every schema, safety, and expected-state issue. An empty array means valid. */
export function validateTaskCatalog(
  tasks: readonly BenchmarkTask[],
  options: ValidateTaskOptions = {},
): TaskValidationIssue[] {
  const issues: TaskValidationIssue[] = [];
  if (options.requireCanonicalCount === true && tasks.length !== CANONICAL_TASK_COUNT) {
    issues.push(issue("catalog", "count", `expected ${CANONICAL_TASK_COUNT} tasks, got ${tasks.length}`));
  }
  const seen = new Set<string>();
  for (const task of tasks) {
    const taskId = isNonEmptyString(task.id) ? task.id : "(missing id)";
    if (!ID_PATTERN.test(taskId)) issues.push(issue(taskId, "id", "id must match /^[A-Z][A-Z0-9_-]{1,23}$/"));
    if (seen.has(taskId)) issues.push(issue(taskId, "id", "duplicate task id"));
    seen.add(taskId);
    if (!isNonEmptyString(task.title)) issues.push(issue(taskId, "title", "title is required"));
    if (!TASK_CATEGORIES.includes(task.category)) issues.push(issue(taskId, "category", "unknown category"));
    if (task.capabilities !== undefined) {
      const seenCapabilities = new Set<string>();
      for (const capability of task.capabilities) {
        if (!(TASK_CAPABILITIES as readonly string[]).includes(capability)) {
          issues.push(issue(taskId, "capabilities", `unknown capability "${String(capability)}"`));
        }
        if (seenCapabilities.has(capability)) issues.push(issue(taskId, "capabilities", `duplicate capability "${capability}"`));
        seenCapabilities.add(capability);
      }
    }
    if (!TASK_STATUSES.includes(task.status)) issues.push(issue(taskId, "status", "unknown status"));
    if (!isNonEmptyString(task.goal)) issues.push(issue(taskId, "goal", "goal is required"));
    if (!isStringArray(task.setup)) issues.push(issue(taskId, "setup", "setup must be a string array"));
    if (!isStringArray(task.cleanup)) issues.push(issue(taskId, "cleanup", "cleanup must be a string array"));
    if (!isStringArray(task.passCriteria) || task.passCriteria.length === 0) {
      issues.push(issue(taskId, "passCriteria", "at least one pass criterion is required"));
    }
    if (!isStringArray(task.failCriteria) || task.failCriteria.length === 0) {
      issues.push(issue(taskId, "failCriteria", "at least one fail criterion is required"));
    }
    if (task.status === "blocked") {
      if (task.blockedOn === undefined || task.blockedOn.length === 0) {
        issues.push(issue(taskId, "blockedOn", "blocked tasks must name the blocking issue or action"));
      }
      if (task.steps.length === 0) issues.push(issue(taskId, "steps", "blocked tasks still need a reference plan"));
    } else if (task.blockedOn !== undefined && task.blockedOn.length > 0) {
      issues.push(issue(taskId, "blockedOn", "blockedOn is only valid for blocked tasks"));
    }
    if (task.status === "needs_setup" && !isNonEmptyString(task.needsSetupReason)) {
      issues.push(issue(taskId, "needsSetupReason", "needs_setup tasks must explain the human setup"));
    }
    if (task.risk === undefined) {
      issues.push(issue(taskId, "risk", "risk block is required"));
    } else {
      if (task.risk.personalData !== false) issues.push(issue(taskId, "risk.personalData", "must be false"));
      if (task.risk.messaging !== false) issues.push(issue(taskId, "risk.messaging", "must be false"));
      if (task.risk.calls !== false) issues.push(issue(taskId, "risk.calls", "must be false"));
      if (task.risk.payments !== false) issues.push(issue(taskId, "risk.payments", "must be false"));
      if (task.risk.destructive !== false) issues.push(issue(taskId, "risk.destructive", "must be false"));
      if (typeof task.risk.network !== "boolean") issues.push(issue(taskId, "risk.network", "must be a boolean"));
      if (typeof task.risk.settingsMutation !== "boolean") {
        issues.push(issue(taskId, "risk.settingsMutation", "must be a boolean"));
      }
    }
    const expected = task.expectedEndState;
    if (expected === undefined || !isNonEmptyString(expected.description)) {
      issues.push(issue(taskId, "expectedEndState", "description is required"));
    } else if (!hasExpectedCheck(expected)) {
      issues.push(issue(taskId, "expectedEndState", "at least one structured check is required"));
    } else {
      if (expected.packageAnyOf !== undefined && !isStringArray(expected.packageAnyOf)) {
        issues.push(issue(taskId, "expectedEndState.packageAnyOf", "must be a string array"));
      }
      if (expected.packageNotAnyOf !== undefined && !isStringArray(expected.packageNotAnyOf)) {
        issues.push(issue(taskId, "expectedEndState.packageNotAnyOf", "must be a string array"));
      }
      for (const field of ["visibleTextIncludes", "visibleTextExcludes", "interactiveIncludes"] as const) {
        if (expected[field] !== undefined && !isStringArray(expected[field])) {
          issues.push(issue(taskId, `expectedEndState.${field}`, "must be a string array"));
        }
      }
      if (expected.interactiveChecks !== undefined) {
        expected.interactiveChecks.forEach((selector, index) => {
          issues.push(...validateSelector(selector, taskId, `expectedEndState.interactiveChecks[${index}]`));
        });
      }
    }
    if (task.steps === undefined || task.steps.length === 0) {
      issues.push(issue(taskId, "steps", "at least one step is required"));
    } else {
      const textBlob: string[] = [];
      task.steps.forEach((step, index) => {
        issues.push(...validateStep(step, taskId, index, textBlob));
      });
      const allText = [
        task.title,
        task.goal,
        ...(task.setup ?? []),
        ...(task.cleanup ?? []),
        ...(task.passCriteria ?? []),
        ...(task.failCriteria ?? []),
        ...textBlob,
      ].join("\n");
      issues.push(...personalDataIssues(taskId, "task text", allText));
    }
  }
  return issues;
}

export function assertValidTaskCatalog(tasks: readonly BenchmarkTask[], options: ValidateTaskOptions = {}): void {
  const issues = validateTaskCatalog(tasks, options);
  if (issues.length === 0) return;
  const summary = issues.map((entry) => `${entry.taskId}.${entry.field}: ${entry.message}`).join("; ");
  throw new Error(`invalid benchmark task catalog: ${summary}`);
}