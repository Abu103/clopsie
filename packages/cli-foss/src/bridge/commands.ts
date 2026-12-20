/** `clopsie bridge setup` and `clopsie bridge status` entry points. */

import { NodeAdbRunner } from "@clopsie/link-core";
import { rememberSecret } from "../ai/redact.js";
import type { BridgeCommand, BridgeSetupCommand } from "../args.js";
import { BridgeAdb } from "./adb.js";
import { checkBridgeHealth } from "./health.js";
import { probeDevice } from "./device.js";
import { resolveBridgeStateDir, runBridgeSetup } from "./setup.js";
import type { BridgeContext, HealthReport, SetupReport, StepResult } from "./types.js";
import { BridgeSetupError } from "./types.js";

function resolveStateDir(explicit: string | undefined, context: BridgeContext): string {
  return resolveBridgeStateDir(explicit, context);
}

function write(context: BridgeContext, text: string): void {
  if (context.write) context.write(text);
  else process.stdout.write(text);
}

function writeError(context: BridgeContext, text: string): void {
  if (context.writeError) context.writeError(text);
  else process.stderr.write(text);
}

function statusLabel(step: StepResult): string {
  return step.status.padEnd(7, " ");
}

function renderStep(step: StepResult): string {
  const detail = step.detail === undefined ? "" : `: ${step.detail}`;
  return `  ${statusLabel(step)} ${step.title}${detail}\n`;
}

function renderNextSteps(humanSteps: readonly string[]): string {
  if (humanSteps.length === 0) return "";
  return `Next steps:\n${humanSteps.map((step, index) => `  ${index + 1}. ${step}`).join("\n")}\n`;
}

export function renderSetupReport(report: SetupReport): string {
  const mode = report.dryRun ? " (dry run: no changes made)" : "";
  let out = `Bridge setup for ${report.serial}${mode}\n`;
  for (const step of report.steps) out += renderStep(step);
  if (report.endpoints) {
    const forward =
      report.endpoints.bridgeForwardPort === undefined
        ? `bridge forward pending (phone tcp:${report.endpoints.bridgePort})`
        : `bridge 127.0.0.1:${report.endpoints.bridgeForwardPort} -> phone tcp:${report.endpoints.bridgePort}`;
    out += `Endpoints: ${forward}; reverse phone tcp:${report.endpoints.reversePort} -> PC tcp:${report.endpoints.linkPort}\n`;
  }
  if (report.plan && report.plan.length > 0) {
    out += `Planned commands:\n${report.plan.map((line) => `  ${line}`).join("\n")}\n`;
  }
  if (report.health) {
    out += `Health:\n`;
    for (const check of report.health.checks) out += renderStep(check);
  }
  out += report.dryRun
    ? "Dry run finished; nothing was changed.\n"
    : report.ready
      ? "Bridge is ready.\n"
      : "Setup finished, but the bridge is not ready yet.\n";
  out += renderNextSteps(report.humanSteps);
  return out;
}

export function renderHealthReport(serial: string, health: HealthReport): string {
  let out = `Bridge status for ${serial}\n`;
  for (const check of health.checks) out += renderStep(check);
  const failed = health.checks.filter((check) => check.status === "failed").length;
  out += health.ok ? "Bridge is ready.\n" : `Bridge is not ready: ${failed} check(s) failed.\n`;
  out += renderNextSteps(health.humanSteps);
  return out;
}

function printFailure(context: BridgeContext, error: BridgeSetupError): number {
  writeError(context, `clopsie: ${error.message}\n`);
  for (const step of error.human) writeError(context, `Next: ${step}\n`);
  return 1;
}

async function runSetup(command: BridgeSetupCommand, context: BridgeContext): Promise<number> {
  const outcome = await runBridgeSetup(command, context);
  if (command.json) write(context, `${JSON.stringify(outcome.report)}\n`);
  else write(context, renderSetupReport(outcome.report));
  return outcome.exitCode;
}

async function runStatus(
  command: Extract<BridgeCommand, { action: "status" }>,
  context: BridgeContext,
): Promise<number> {
  const adb = new BridgeAdb(context.adb ?? new NodeAdbRunner(), {
    ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
  });
  const stateDir = resolveStateDir(command.stateDir, context);
  const device = await probeDevice(adb, command.serial);
  const health = await checkBridgeHealth({
    adb,
    serial: command.serial,
    bridgePort: command.bridgePort,
    linkPort: command.linkPort,
    reversePort: command.reversePort,
    stateDir,
    ...(context.probeTcp === undefined ? {} : { probeTcp: context.probeTcp }),
  });
  if (command.json) {
    write(context, `${JSON.stringify({ serial: command.serial, device, ...health })}\n`);
  } else {
    write(context, renderHealthReport(command.serial, health));
  }
  return health.ok ? 0 : 2;
}

/**
 * Never let a pairing code or QR secret reach output: they are remembered as
 * secrets so the top-level redactor also scrubs them from error text.
 */
function hideSecrets(command: BridgeCommand): void {
  if (command.kind !== "bridge" || command.action !== "setup") return;
  if (command.pairCode !== undefined) rememberSecret(command.pairCode);
  if (command.qr !== undefined) rememberSecret(command.qr);
}

export async function runBridgeCommand(command: BridgeCommand, context: BridgeContext = {}): Promise<number> {
  hideSecrets(command);
  try {
    if (command.action === "setup") return await runSetup(command, context);
    return await runStatus(command, context);
  } catch (error) {
    if (error instanceof BridgeSetupError) return printFailure(context, error);
    throw error;
  }
}