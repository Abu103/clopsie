/**
 * ADB tunnel setup for the bridge path.
 *
 * PC to phone: `adb forward tcp:0 tcp:<bridgePort>` allocates a loopback port
 * that reaches the phone's Agent Bridge listener (docs/contracts/agent-bridge-v1.md).
 * Phone to PC (used by Link transfers): `adb reverse tcp:<reversePort> tcp:<linkPort>`.
 */

import { requireOk, requireOkOrSkipped, stdoutOf, type BridgeAdb } from "./adb.js";
import { BridgeSetupError } from "./types.js";

const STEP = "tunnel";

export interface ForwardEntry {
  serial: string;
  localPort: number;
  targetPort: number;
}

export interface ReverseEntry {
  serial: string;
  phonePort: number;
  pcPort: number;
}

function parseTcpPort(field: string): number | undefined {
  const match = /^tcp:(\d+)$/.exec(field);
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

export function parseForwardList(output: string): ForwardEntry[] {
  const entries: ForwardEntry[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const localPort = parseTcpPort(fields[1]);
    const targetPort = parseTcpPort(fields[2]);
    if (localPort === undefined || targetPort === undefined) continue;
    entries.push({ serial: fields[0], localPort, targetPort });
  }
  return entries;
}

export function parseReverseList(output: string): ReverseEntry[] {
  const entries: ReverseEntry[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 3) continue;
    const phonePort = parseTcpPort(fields[1]);
    const pcPort = parseTcpPort(fields[2]);
    if (phonePort === undefined || pcPort === undefined) continue;
    entries.push({ serial: fields[0], phonePort, pcPort });
  }
  return entries;
}

export async function listForwards(adb: BridgeAdb, serial: string): Promise<ForwardEntry[]> {
  const call = await adb.serialCall(serial, ["forward", "--list"]);
  requireOk(call.result, STEP, "could not list adb forwards");
  return parseForwardList(stdoutOf(call.result)).filter((entry) => entry.serial === serial);
}

export async function listReverses(adb: BridgeAdb, serial: string): Promise<ReverseEntry[]> {
  const call = await adb.serialCall(serial, ["reverse", "--list"]);
  requireOk(call.result, STEP, "could not list adb reverses");
  return parseReverseList(stdoutOf(call.result)).filter((entry) => entry.serial === serial);
}

function parseAllocatedPort(output: string): number {
  for (const token of output.trim().split(/\s+/)) {
    if (/^\d+$/.test(token)) {
      const port = Number(token);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
  }
  throw new BridgeSetupError(
    `could not read the allocated loopback port from adb forward output: ${output.trim() || "(empty)"}`,
    STEP,
    ["Run `adb kill-server` then retry, and confirm `adb devices -l` still lists the phone."],
  );
}

export interface ForwardOutcome {
  /** Allocated loopback port, or the existing one that was reused. */
  port?: number;
  changed: boolean;
  planned: boolean;
  reused: boolean;
}

/**
 * Reuse an existing forward to the same phone port when one exists so repeated
 * runs do not pile up tunnels; otherwise allocate a fresh loopback port.
 */
export async function ensureForward(
  adb: BridgeAdb,
  serial: string,
  phonePort: number,
): Promise<ForwardOutcome> {
  const existing = (await listForwards(adb, serial)).find((entry) => entry.targetPort === phonePort);
  if (existing) return { port: existing.localPort, changed: false, planned: false, reused: true };

  const call = await adb.serialCall(serial, ["forward", "tcp:0", `tcp:${phonePort}`], {
    mutates: true,
    note: `adb -s ${serial} forward tcp:0 tcp:${phonePort}`,
  });
  if (call.skipped) return { changed: true, planned: true, reused: false };
  requireOkOrSkipped(call, STEP, `adb forward to phone tcp:${phonePort} failed`, [
    "Reconnect the phone or run `adb kill-server` and retry.",
  ]);
  return { port: parseAllocatedPort(stdoutOf(call.result)), changed: true, planned: false, reused: false };
}

export interface ReverseOutcome {
  changed: boolean;
  planned: boolean;
}

/** Reverse tunnels are idempotent; skip the write when the mapping already exists. */
export async function ensureReverse(
  adb: BridgeAdb,
  serial: string,
  phonePort: number,
  pcPort: number,
): Promise<ReverseOutcome> {
  const existing = (await listReverses(adb, serial)).find(
    (entry) => entry.phonePort === phonePort && entry.pcPort === pcPort,
  );
  if (existing) return { changed: false, planned: false };
  const call = await adb.serialCall(serial, ["reverse", `tcp:${phonePort}`, `tcp:${pcPort}`], {
    mutates: true,
    note: `adb -s ${serial} reverse tcp:${phonePort} tcp:${pcPort}`,
  });
  if (call.skipped) return { changed: true, planned: true };
  requireOkOrSkipped(call, STEP, `adb reverse tcp:${phonePort} tcp:${pcPort} failed`, [
    `The phone-side port ${phonePort} may be busy; pick another with --reverse-port.`,
  ]);
  return { changed: true, planned: false };
}