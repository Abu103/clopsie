/** ADB execution for bridge setup: read versus change, plus dry-run planning. */

import type { AdbCommandResult, AdbRunner } from "@clopsie/link-core";
import { BridgeSetupError } from "./types.js";

export interface AdbCallOptions {
  /** True when the command changes device or adb server state. */
  mutates?: boolean;
  /** Human-readable plan line recorded instead of running during `--dry-run`. */
  note?: string;
}

export interface AdbCall {
  skipped: boolean;
  result?: AdbCommandResult;
}

export const DEFAULT_ADB_TIMEOUT_MS = 180_000;

/**
 * Thin wrapper over the link-core AdbRunner. Every command goes through
 * `call` so a dry run can record the planned command instead of executing a
 * state change, and every failure can be reported with the step that caused it.
 */
export class BridgeAdb {
  readonly runner: AdbRunner;
  readonly timeoutMs: number;
  readonly dryRun: boolean;
  readonly plan: string[] = [];

  constructor(runner: AdbRunner, options: { dryRun?: boolean; timeoutMs?: number } = {}) {
    this.runner = runner;
    this.dryRun = options.dryRun === true;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ADB_TIMEOUT_MS;
  }

  async call(args: string[], options: AdbCallOptions = {}): Promise<AdbCall> {
    if (this.dryRun && options.mutates) {
      this.plan.push(options.note ?? `adb ${args.join(" ")}`);
      return { skipped: true };
    }
    const result = await this.runner.run(args, { timeoutMs: this.timeoutMs });
    return { skipped: false, result };
  }

  async serialCall(serial: string, args: string[], options: AdbCallOptions = {}): Promise<AdbCall> {
    return this.call(["-s", serial, ...args], options);
  }

  /** Run a command inside `adb -s <serial> shell`. */
  async shell(serial: string, command: string[], options: AdbCallOptions = {}): Promise<AdbCall> {
    return this.serialCall(serial, ["shell", ...command], options);
  }
}

export function stdoutOf(result: AdbCommandResult | undefined): string {
  return (result?.stdout ?? "").trim();
}

/** Failure text that is safe to show: adb stderr, else stdout, else the exit code. */
export function failureDetail(result: AdbCommandResult | undefined): string {
  if (!result) return "command was not run";
  const detail = (result.stderr || result.stdout).trim().replace(/\s+/g, " ");
  return detail === "" ? `adb exited with code ${result.exitCode}` : detail;
}

/** Throw a step-scoped error unless adb exited 0. */
export function requireOk(
  result: AdbCommandResult | undefined,
  step: string,
  description: string,
  human: string[] = [],
): AdbCommandResult {
  if (!result) throw new BridgeSetupError(`${description}: command was not run`, step, human);
  if (result.exitCode !== 0) {
    throw new BridgeSetupError(`${description}: ${failureDetail(result)}`, step, human);
  }
  return result;
}

/** Throw unless the dry run skipped the call or adb exited 0. */
export function requireOkOrSkipped(
  call: AdbCall,
  step: string,
  description: string,
  human: string[] = [],
): AdbCall {
  if (call.skipped) return call;
  requireOk(call.result, step, description, human);
  return call;
}

/** Reject values that would be re-parsed by the phone's shell after `adb shell`. */
export function isShellSafeValue(value: string): boolean {
  return /^[A-Za-z0-9._:/-]*$/.test(value);
}