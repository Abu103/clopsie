/** Failure taxonomy mapping for bridge errors, task failures, and verifier misses. */

import type { FailureCategory } from "./types.js";
import { FAILURE_TAXONOMY } from "./types.js";

const PERMISSION_ACTION_CODES = new Set([
  "password_refused",
  "secure_window",
  "own_app_refused",
  "locked",
]);

const PERMISSION_ERROR_CODES = new Set([
  "permission_denied",
  "package_denied",
  "kill_switch",
]);

const SETUP_ERROR_CODES = new Set([
  "not_paired",
  "unreachable",
  "adb_unavailable",
  "not_connected",
  "connection_closed",
  "fingerprint_mismatch",
  "protocol_error",
  "state_error",
  "no_snapshot",
  "eye_not_started",
  "no_frames",
  "invalid_argument",
]);

interface BridgeLikeError extends Error {
  code: string;
  reason?: string;
  details?: Record<string, unknown>;
}

export class BenchmarkFailure extends Error {
  readonly category: FailureCategory;
  readonly code?: string;

  constructor(category: FailureCategory, message: string, code?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BenchmarkFailure";
    this.category = category;
    if (code !== undefined) this.code = code;
  }
}

export class StepFailure extends Error {
  readonly stepIndex: number;
  readonly stepKind: string;

  constructor(stepIndex: number, stepKind: string, cause: unknown) {
    super(`step ${stepIndex + 1} (${stepKind}) failed`, { cause });
    this.name = "StepFailure";
    this.stepIndex = stepIndex;
    this.stepKind = stepKind;
  }
}

export interface FailureDescription {
  category: FailureCategory;
  message: string;
  code?: string;
}

export function isFailureCategory(value: string): value is FailureCategory {
  return (FAILURE_TAXONOMY as readonly string[]).includes(value);
}

function isBridgeLikeError(value: unknown): value is BridgeLikeError {
  if (!(value instanceof Error)) return false;
  const candidate = value as { code?: unknown };
  return typeof candidate.code === "string" && candidate.code.length > 0;
}

function actionReason(error: BridgeLikeError): string | undefined {
  const detailCode = error.details?.code;
  if (typeof detailCode === "string" && detailCode.length > 0) return detailCode;
  if (typeof error.reason === "string" && error.reason.length > 0) return error.reason;
  return undefined;
}

/** Map one bridge-like error to the fixed taxonomy. */
export function classifyBridgeError(error: BridgeLikeError): FailureCategory {
  const reason = actionReason(error);
  if (error.code === "stale_ref" || reason === "stale_ref") return "stale_ref";
  if (error.code === "timeout") return "timeout";
  if (PERMISSION_ERROR_CODES.has(error.code)) return "permission";
  if (error.code === "rate_limited") return "other";
  if (error.code === "action_failed") {
    if (reason === "stale_ref") return "stale_ref";
    if (reason !== undefined && PERMISSION_ACTION_CODES.has(reason)) return "permission";
    if (reason === "busy") return "other";
    return "other";
  }
  if (SETUP_ERROR_CODES.has(error.code)) return "setup";
  if (error.code === "internal_error" || error.code === "remote_error") return "other";
  return "other";
}

/** Map any thrown value to a description the runner stores in a failure record. */
export function describeFailure(error: unknown): FailureDescription {
  if (error instanceof StepFailure) return describeFailure(error.cause);
  if (error instanceof BenchmarkFailure) {
    return {
      category: error.category,
      message: error.message,
      ...(error.code !== undefined ? { code: error.code } : {}),
    };
  }
  if (isBridgeLikeError(error)) {
    return {
      category: classifyBridgeError(error),
      message: error.message,
      ...(error.code !== undefined ? { code: error.code } : {}),
    };
  }
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return { category: "timeout", message: error.message };
    }
    return { category: "other", message: error.message };
  }
  return { category: "other", message: String(error) };
}