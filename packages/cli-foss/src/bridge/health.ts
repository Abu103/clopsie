/** Read-only bridge health checks shared by `setup` (verify) and `status`. */

import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { CLOPSIE_ACCESSIBILITY_SERVICE, CLOPSIE_PACKAGE } from "./constants.js";
import { hasClopsieService, readAccessibility } from "./accessibility.js";
import type { BridgeAdb } from "./adb.js";
import { readInstalledPackage, readInstalledVersion } from "./device.js";
import { listForwards, listReverses } from "./tunnel.js";
import type { HealthReport, StepResult } from "./types.js";

/** Default TCP reachability probe: resolve within the timeout, then close. */
export function probeTcpPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = createConnection({ host, port });
    const finish = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(reachable);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    // Keep listening after the first error: destroying the socket can emit another.
    socket.on("error", () => finish(false));
  });
}

interface PeerSummary {
  name: string;
  adbSerial?: string;
}

/**
 * Read paired peers without creating a Link node. The file is written by
 * link-core; invalid or missing content means "not paired" rather than an error.
 */
export async function readPairedPeers(stateDir: string): Promise<PeerSummary[]> {
  let raw: string;
  try {
    raw = await readFile(join(stateDir, "peers.json"), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const peers = (parsed as { peers?: unknown }).peers;
  if (!Array.isArray(peers)) return [];
  const summaries: PeerSummary[] = [];
  for (const entry of peers) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { device?: unknown; adbSerial?: unknown };
    const device = record.device as { name?: unknown } | undefined;
    const name = typeof device?.name === "string" ? device.name : "unnamed peer";
    summaries.push({
      name,
      ...(typeof record.adbSerial === "string" ? { adbSerial: record.adbSerial } : {}),
    });
  }
  return summaries;
}

const SERVICE_RUNNING = /org\.clopsie\.app\/[^\s{}]*AgentBridgeService/;

export async function isBridgeServiceRunning(adb: BridgeAdb, serial: string): Promise<boolean> {
  const call = await adb.shell(serial, ["dumpsys", "activity", "services", CLOPSIE_PACKAGE]);
  const result = call.result;
  if (!result || result.exitCode !== 0) return false;
  return SERVICE_RUNNING.test(result.stdout);
}

export interface HealthOptions {
  adb: BridgeAdb;
  serial: string;
  bridgePort: number;
  linkPort: number;
  reversePort: number;
  stateDir: string;
  /** Known forward port from setup; status looks it up when omitted. */
  forwardPort?: number;
  probeTcp?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  probeTimeoutMs?: number;
}

export async function checkBridgeHealth(options: HealthOptions): Promise<HealthReport> {
  const { adb, serial, bridgePort, linkPort, reversePort, stateDir } = options;
  const probe = options.probeTcp ?? probeTcpPort;
  const probeTimeoutMs = options.probeTimeoutMs ?? 2000;
  const checks: StepResult[] = [];
  const humanSteps: string[] = [];

  const installed = await readInstalledPackage(adb, serial, CLOPSIE_PACKAGE);
  if (!installed) {
    humanSteps.push(
      `Install the Clopsie APK: \`clopsie bridge setup --serial ${serial} --apk <path-to-apk>\`.`,
    );
    checks.push({
      id: "package",
      title: "Clopsie package",
      status: "failed",
      detail: `${CLOPSIE_PACKAGE} is not installed`,
      human: humanSteps.slice(-1),
    });
  } else {
    const version = await readInstalledVersion(adb, serial, CLOPSIE_PACKAGE);
    checks.push({
      id: "package",
      title: "Clopsie package",
      status: "ok",
      detail: version === undefined ? `${CLOPSIE_PACKAGE} installed` : `${CLOPSIE_PACKAGE} (${version})`,
    });
  }

  const accessibility = await readAccessibility(adb, serial);
  const serviceEnabled = hasClopsieService(accessibility, CLOPSIE_ACCESSIBILITY_SERVICE);
  if (serviceEnabled && accessibility.enabled) {
    checks.push({
      id: "accessibility",
      title: "Accessibility service",
      status: "ok",
      detail: `${CLOPSIE_ACCESSIBILITY_SERVICE} enabled`,
    });
  } else {
    humanSteps.push(
      `Enable the accessibility service: \`clopsie bridge setup --serial ${serial} --skip-install\`.`,
      "If the setting does not stick, open Settings > Accessibility > Clopsie interaction capture and enable it once.",
    );
    checks.push({
      id: "accessibility",
      title: "Accessibility service",
      status: "failed",
      detail: serviceEnabled
        ? "the service is listed but accessibility_enabled is not 1"
        : `${CLOPSIE_ACCESSIBILITY_SERVICE} is not in enabled_accessibility_services`,
      human: humanSteps.slice(-2),
    });
  }

  const running = await isBridgeServiceRunning(adb, serial);
  if (running) {
    checks.push({
      id: "service",
      title: "Agent Bridge service",
      status: "ok",
      detail: `AgentBridgeService is running (port ${bridgePort})`,
    });
  } else {
    humanSteps.push(
      "On the phone: open Clopsie > Settings, turn on Agent Bridge, and keep the app open until the notification says the bridge is listening.",
      `Then run \`clopsie bridge status --serial ${serial}\` again.`,
      "The bridge service is not exported, so adb cannot start it; starting it needs the Settings toggle (see issue #63 Android gap).",
    );
    checks.push({
      id: "service",
      title: "Agent Bridge service",
      status: "failed",
      detail: "AgentBridgeService is not running",
      human: humanSteps.slice(-3),
    });
  }

  const forwards = await listForwards(adb, serial);
  const forward = forwards.find((entry) => entry.targetPort === bridgePort);
  const forwardPort = options.forwardPort ?? forward?.localPort;
  if (forwardPort === undefined) {
    humanSteps.push(
      `Create the loopback tunnel: \`clopsie bridge setup --serial ${serial} --skip-install\`.`,
    );
    checks.push({
      id: "forward",
      title: "Loopback forward",
      status: "failed",
      detail: `no adb forward to phone tcp:${bridgePort}`,
      human: humanSteps.slice(-1),
    });
  } else {
    checks.push({
      id: "forward",
      title: "Loopback forward",
      status: "ok",
      detail: `127.0.0.1:${forwardPort} -> phone tcp:${bridgePort}`,
    });
  }

  if (forwardPort !== undefined && running) {
    const reachable = await probe("127.0.0.1", forwardPort, probeTimeoutMs);
    if (reachable) {
      checks.push({
        id: "listener",
        title: "Bridge listener",
        status: "ok",
        detail: `TCP 127.0.0.1:${forwardPort} accepts connections (TLS and pinning are checked by the agent bridge client)`,
      });
    } else {
      humanSteps.push(
        `Nothing accepted a TCP connection on 127.0.0.1:${forwardPort}. Start the bridge on the phone, then re-run \`clopsie bridge status --serial ${serial}\`.`,
      );
      checks.push({
        id: "listener",
        title: "Bridge listener",
        status: "failed",
        detail: `TCP 127.0.0.1:${forwardPort} did not accept a connection within ${probeTimeoutMs} ms`,
        human: humanSteps.slice(-1),
      });
    }
  } else {
    checks.push({
      id: "listener",
      title: "Bridge listener",
      status: "skipped",
      detail: "not probed until the service is running and a forward exists",
    });
  }

  const peers = await readPairedPeers(stateDir);
  const paired = peers.find((peer) => peer.adbSerial === serial);
  if (paired) {
    checks.push({
      id: "pairing",
      title: "Link pairing",
      status: "ok",
      detail: `paired peer ${paired.name}`,
    });
  } else {
    humanSteps.push(
      "Pair this PC with the phone: on the phone open Clopsie > Link, start the Link service, then Pair a device > Create pairing code.",
      `Read the 6-digit code and run \`clopsie bridge setup --serial ${serial} --skip-install --pair-code <code>\`.`,
    );
    checks.push({
      id: "pairing",
      title: "Link pairing",
      status: "failed",
      detail: peers.length === 0 ? "no paired peers in the Link state dir" : "no paired peer records this adb serial",
      human: humanSteps.slice(-2),
    });
  }

  const reverses = await listReverses(adb, serial);
  const reverse = reverses.find((entry) => entry.phonePort === reversePort && entry.pcPort === linkPort);
  checks.push({
    id: "reverse",
    title: "Phone-to-PC reverse tunnel",
    status: reverse ? "ok" : "warning",
    detail: reverse
      ? `phone tcp:${reversePort} -> PC tcp:${linkPort}`
      : `no adb reverse tcp:${reversePort} tcp:${linkPort}; Link phone-to-PC transfers need it`,
    ...(reverse
      ? {}
      : { human: [`Create it: \`clopsie bridge setup --serial ${serial} --skip-install\`.`] }),
  });

  const required = checks.filter((check) => check.id !== "reverse");
  return {
    ok: required.every((check) => check.status === "ok"),
    checks,
    humanSteps: [...new Set(humanSteps)],
  };
}