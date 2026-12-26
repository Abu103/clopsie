/**
 * Types for the A03 Agent Bridge benchmark harness (issue #68).
 *
 * The harness is deliberately model-agnostic: a policy drives the existing PC
 * Agent Bridge surface through {@link BenchmarkDriver}, while the runner records
 * wall time, tool calls, turns, per-action latency, and a fixed failure taxonomy.
 * The built-in scripted policy is a reproducible baseline policy, not a claim
 * that a model achieved a score.
 */

import type { EyeActInput, EyeActResult, EyeState, EyeWatchResult } from "../src/index.js";

export const FAILURE_TAXONOMY = [
  "stale_ref",
  "wrong_tap",
  "timeout",
  "permission",
  "perception",
  "setup",
  "settle",
  "other",
] as const;

export type FailureCategory = (typeof FAILURE_TAXONOMY)[number];

export const TASK_STATUSES = ["ready", "needs_setup", "blocked"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_CATEGORIES = [
  "settings",
  "apps",
  "text",
  "navigation",
  "notifications",
  "dialogs",
  "lists",
  "url",
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const TASK_CAPABILITIES = ["typing", "multi-screen", "failure-recovery"] as const;
export type TaskCapability = (typeof TASK_CAPABILITIES)[number];

/** LLM benchmark arms: one YAML script tool, or observe/act as separate tools. */
export const LLM_ARMS = ["phone_run", "phone_observe_act"] as const;
export type LlmArm = (typeof LLM_ARMS)[number];

/** Token and call totals from the model provider API usage fields (never estimated). */
export interface ModelMetrics {
  arm: LlmArm;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** Flags that are safe for every benchmark task. */
export interface TaskRisk {
  personalData: false;
  messaging: false;
  calls: false;
  payments: false;
  destructive: false;
  network: boolean;
  settingsMutation: boolean;
}

export type SelectorMatch = "exact" | "contains";

/** A target selected from the live Eye interactive node list. */
export interface NodeSelector {
  /** Label or text candidates. Exact matching is normalized (trim, collapse, lower case). */
  names?: string[];
  /** exact (default) or contains. */
  match?: SelectorMatch;
  /** Allowed roles, for example switch, button, edit, item. */
  roles?: string[];
  /** All of these flags must be present. */
  requireFlags?: string[];
  /** When any candidate also has all of these flags, prefer it. */
  preferFlags?: string[];
  /** Shorthand for requireFlags: ["editable"]. */
  requireEditable?: boolean;
}

export interface ExpectedInteractiveCheck extends NodeSelector {
  /** All of these flags must be absent. */
  forbidFlags?: string[];
}

/** Structured end state the task must reach. At least one check is required. */
export interface ExpectedEndState {
  description: string;
  packageAnyOf?: string[];
  packageNotAnyOf?: string[];
  visibleTextIncludes?: string[];
  visibleTextExcludes?: string[];
  interactiveIncludes?: string[];
  interactiveChecks?: ExpectedInteractiveCheck[];
  focusedEditable?: boolean;
  focusedTextIncludes?: string;
  appTitleIncludes?: string;
}

export type BenchmarkStep =
  | { kind: "observe"; label?: string }
  | { kind: "wait"; timeoutMs?: number; required?: boolean }
  | { kind: "key"; key: "back" | "home" | "recents"; settleTimeoutMs?: number }
  | {
      kind: "tap";
      target: NodeSelector;
      settleTimeoutMs?: number;
    }
  | {
      kind: "longPress";
      target: NodeSelector;
      durationMs?: number;
      settleTimeoutMs?: number;
    }
  | {
      kind: "type";
      text: string;
      target?: NodeSelector;
      settleTimeoutMs?: number;
    }
  | {
      kind: "swipe";
      /** Fractions of screen width/height, 0 to 1. */
      from: readonly [number, number];
      /** Fractions of screen width/height, 0 to 1. */
      to: readonly [number, number];
      durationMs?: number;
      settleTimeoutMs?: number;
    }
  | {
      kind: "scroll";
      direction: "forward" | "backward" | "left" | "right";
      target?: NodeSelector;
      settleTimeoutMs?: number;
    }
  | { kind: "screenshot"; label?: string };

export interface BenchmarkTask {
  id: string;
  title: string;
  category: TaskCategory;
  /** Plain-language goal for a model or operator. */
  goal: string;
  status: TaskStatus;
  /** Required when status is blocked. For example ["#59"] or ["#62"]. */
  blockedOn?: string[];
  /** Required when status is needs_setup. */
  needsSetupReason?: string;
  /** Human/device setup that must be true before the task is scored. */
  setup: string[];
  /** Human cleanup or state restoration after the task. */
  cleanup: string[];
  expectedEndState: ExpectedEndState;
  passCriteria: string[];
  failCriteria: string[];
  risk: TaskRisk;
  /** True when the PC sensitive-package guard must be waived for this task (Settings, permission controller). */
  requiresSensitivePackageWaiver?: boolean;
  /** Reference plan executed by the scripted policy. */
  steps: BenchmarkStep[];
  /** LLM benchmark capabilities this task exercises (typing, multi-screen, failure-recovery). */
  capabilities?: readonly TaskCapability[];
  notes?: string;
}

export type ToolName =
  | "eye_state"
  | "eye_watch"
  | "eye_act"
  | "screenshot"
  | "phone_run";

export interface ToolCallRecord {
  seq: number;
  tool: ToolName;
  action?: string;
  /** Safe action summary; typed text is never stored, only its byte count. */
  summary?: string;
  startedAt: number;
  durationMs: number;
  ok: boolean;
  errorCode?: string;
  failureCategory?: FailureCategory;
  timedOut?: boolean;
  settled?: boolean;
  changed?: boolean;
  revision?: number;
  phoneElapsedMs?: number;
}

export type FailureSource = "step" | "verify" | "session" | "cleanup";

export interface FailureRecord {
  taskId: string;
  category: FailureCategory;
  source: FailureSource;
  message: string;
  stepIndex?: number;
  stepKind?: BenchmarkStep["kind"];
  toolCallSeq?: number;
  errorCode?: string;
}

export type EndStateCheckScope = "package" | "text" | "interactive" | "focus" | "title";

export interface EndStateCheckResult {
  scope: EndStateCheckScope;
  check: string;
  ok: boolean;
  detail: string;
}

export type TaskOutcome = "passed" | "failed" | "skipped";

export interface FinalStateSummary {
  package: string;
  title: string | null;
  revision: number;
  nodeCount: number;
}

export interface TaskCleanupResult {
  ok: boolean;
  durationMs: number;
  message?: string;
}

export interface TaskResult {
  taskId: string;
  title: string;
  category: TaskCategory;
  status: TaskStatus;
  outcome: TaskOutcome;
  skipReason?: string;
  blockedOn?: string[];
  startedAt: number;
  durationMs: number;
  toolCalls: number;
  turns: number;
  /** Wall time for each successful or failed eye_act call. */
  actionLatenciesMs: number[];
  calls: ToolCallRecord[];
  failures: FailureRecord[];
  checks: EndStateCheckResult[];
  settleTimeouts: number;
  finalState?: FinalStateSummary;
  cleanup?: TaskCleanupResult;
  /** Model API usage for LLM policies; absent for the scripted policy. */
  model?: ModelMetrics;
}

export interface FailureCounts extends Record<FailureCategory, number> {}

export interface LatencySummary {
  count: number;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

export interface BenchmarkSummary {
  totalTasks: number;
  readyTasks: number;
  needsSetupTasks: number;
  blockedTasks: number;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  passRate: number | null;
  toolCalls: number;
  turns: number;
  settleTimeouts: number;
  taskDuration: LatencySummary;
  actionLatency: LatencySummary;
  failureCounts: FailureCounts;
  stoppedEarly: boolean;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface SessionResult {
  connectMs: number;
  eyeStartMs: number;
  teardownMs: number;
  error?: FailureRecord;
  sensitivePackages?: string[];
  killSwitchEngaged?: boolean;
  teardownError?: string;
}

export interface BenchmarkRunResult {
  schemaVersion: 1;
  mode: "live";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  policy: string;
  device?: string;
  transport?: string;
  stateDir?: string;
  selection: {
    taskIds: string[] | null;
    includeSetup: boolean;
    maxTaskMs: number;
    maxTotalMs: number;
    verifyTimeoutMs: number;
  };
  session: SessionResult;
  tasks: TaskResult[];
  summary: BenchmarkSummary;
  notes: string[];
  /** Set by the LLM orchestrator to link a run to its arm and repeat index. */
  llm?: { arm: LlmArm; model: string; runIndex: number; runs: number };
}

export interface TaskValidationIssue {
  taskId: string;
  field: string;
  message: string;
}

export interface TaskPreview {
  id: string;
  title: string;
  category: TaskCategory;
  status: TaskStatus;
  blockedOn?: string[];
  needsSetupReason?: string;
  stepCount: number;
  estimatedToolCalls: number;
  goal: string;
  expectedEndState: string;
  passCriteria: string[];
  setup: string[];
  cleanup: string[];
  requiresSensitivePackageWaiver: boolean;
  capabilities?: readonly TaskCapability[];
}

export interface DryRunResult {
  schemaVersion: 1;
  mode: "dry-run";
  generatedAt: string;
  policy: string;
  llmPlan?: { arms: LlmArm[]; runsPerArm: number; tasks: number; totalTaskRuns: number };
  totalTasks: number;
  statusCounts: {
    ready: number;
    needs_setup: number;
    blocked: number;
  };
  validation: {
    ok: boolean;
    issues: TaskValidationIssue[];
  };
  tasks: TaskPreview[];
  notes: string[];
}

export interface BenchmarkDriverStatus {
  sensitivePackages: string[];
  killSwitchEngaged: boolean;
}

export interface BenchmarkScreenshot {
  width: number;
  height: number;
  bytes: number;
  seq: number;
}

/** The narrow bridge surface the runner is allowed to use. */
export interface BenchmarkDriver {
  readonly name: string;
  connect(): Promise<void>;
  eyeStart(): Promise<void>;
  eyeState(): Promise<EyeState>;
  eyeWatch(options: { sinceRevision?: number; timeoutMs?: number }): Promise<EyeWatchResult>;
  eyeAct(input: EyeActInput): Promise<EyeActResult>;
  screenshot(): Promise<BenchmarkScreenshot>;
  stop(): Promise<void>;
  status(): BenchmarkDriverStatus;
}