/** Shared types for the `clopsie bridge` command group. */

import type { AdbRunner } from "@clopsie/link-core";
import type { LinkCommand } from "../args.js";
import type { LinkCommandContext } from "../link/commands.js";

export type StepStatus = "ok" | "changed" | "skipped" | "planned" | "warning" | "failed";

/**
 * One observable outcome of setup or a health check. `human` holds the exact
 * steps a person must take when the CLI cannot finish the action itself.
 */
export interface StepResult {
  id: string;
  title: string;
  status: StepStatus;
  detail?: string;
  human?: string[];
  /** Captured Link output for pairing, kept out of text mode. */
  output?: string[];
}

export interface DeviceInfo {
  serial: string;
  model?: string;
  android: string;
  sdk: number;
  abi: string;
}

export interface BridgeEndpoints {
  /** PC loopback port forwarded to the phone Agent Bridge port. */
  bridgeForwardPort?: number;
  bridgePort: number;
  linkPort: number;
  reversePort: number;
}

export interface HealthReport {
  /** True when every required check passed. */
  ok: boolean;
  checks: StepResult[];
  humanSteps: string[];
}

export interface SetupReport {
  ok: boolean;
  /** False when setup completed but the phone is not serving the bridge yet. */
  ready: boolean;
  dryRun: boolean;
  serial: string;
  device?: DeviceInfo;
  endpoints?: BridgeEndpoints;
  steps: StepResult[];
  health?: HealthReport;
  humanSteps: string[];
  /** Commands a dry run would have executed. */
  plan?: string[];
}

/** Failure carrying the step it belongs to and any human follow-up. */
export class BridgeSetupError extends Error {
  readonly step: string;
  readonly human: string[];

  constructor(message: string, step: string, human: string[] = []) {
    super(message);
    this.name = "BridgeSetupError";
    this.step = step;
    this.human = human;
  }
}

/** Injected seams so unit tests never touch a real device or network. */
export interface BridgeContext {
  adb?: AdbRunner;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Runs the existing `clopsie link pair` client flow (injectable for tests). */
  runLink?: (command: LinkCommand, context: LinkCommandContext) => Promise<number>;
  /** Extra Link context handed to `runLink`, such as a fake node factory. */
  linkContext?: LinkCommandContext;
  /** TCP reachability probe for the forwarded bridge port. */
  probeTcp?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
}