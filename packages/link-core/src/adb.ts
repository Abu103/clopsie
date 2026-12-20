/** ADB discovery and loopback tunnel allocation using node:child_process only. */

import { execFile } from "node:child_process";
import { LinkError } from "./errors.js";
import { LINK_ADB_REVERSE_PORT, LINK_DEFAULT_PORT } from "./protocol.js";

export interface AdbCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface AdbRunner {
  run(args: string[], options?: { timeoutMs?: number }): Promise<AdbCommandResult>;
}

/** Default runner executing the `adb` binary from PATH. */
export class NodeAdbRunner implements AdbRunner {
  readonly adbPath: string;

  constructor(adbPath = "adb") {
    this.adbPath = adbPath;
  }

  run(args: string[], options: { timeoutMs?: number } = {}): Promise<AdbCommandResult> {
    return new Promise((resolvePromise) => {
      execFile(
        this.adbPath,
        args,
        { timeout: options.timeoutMs ?? 10_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          let exitCode = 0;
          if (error) {
            const rawCode = (error as NodeJS.ErrnoException & { status?: number }).code;
            if (typeof (error as { status?: number }).status === "number") {
              exitCode = (error as { status?: number }).status as number;
            } else if (rawCode === "ENOENT") {
              exitCode = 127;
            } else {
              exitCode = 1;
            }
          }
          resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode });
        },
      );
    });
  }
}

export interface AdbDevice {
  serial: string;
  state: string;
  authorized: boolean;
  wireless: boolean;
  model?: string;
  product?: string;
  device?: string;
  transportId?: string;
}

export interface AdbProbeResult {
  adbAvailable: boolean;
  devices: AdbDevice[];
  error?: string;
}

export async function isAdbAvailable(runner: AdbRunner = new NodeAdbRunner()): Promise<boolean> {
  const result = await runner.run(["version"]);
  return result.exitCode === 0;
}

export function parseAdbDevices(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^List of devices/i.test(line)) continue;
    if (line.startsWith("*")) continue;
    if (/^adb server/i.test(line)) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length < 2) continue;
    const serial = tokens[0];
    const state = tokens[1];
    if (state === "no") {
      devices.push({ serial, state: "no permissions", authorized: false, wireless: isWirelessSerial(serial) });
      continue;
    }
    const fields: Record<string, string> = {};
    for (const token of tokens.slice(2)) {
      const separator = token.indexOf(":");
      if (separator > 0) fields[token.slice(0, separator)] = token.slice(separator + 1);
    }
    const device: AdbDevice = {
      serial,
      state,
      authorized: state === "device",
      wireless: isWirelessSerial(serial),
    };
    if (fields.model) device.model = fields.model.replace(/_/g, " ");
    if (fields.product) device.product = fields.product;
    if (fields.device) device.device = fields.device;
    if (fields.transport_id) device.transportId = fields.transport_id;
    devices.push(device);
  }
  return devices;
}

function isWirelessSerial(serial: string): boolean {
  return /:\d+$/.test(serial);
}

export async function probeAdb(runner: AdbRunner = new NodeAdbRunner()): Promise<AdbProbeResult> {
  const available = await runner.run(["version"]);
  if (available.exitCode !== 0) {
    return { adbAvailable: false, devices: [], error: (available.stderr || available.stdout || "adb not found").trim() };
  }
  const listed = await runner.run(["devices", "-l"]);
  if (listed.exitCode !== 0) {
    return { adbAvailable: true, devices: [], error: (listed.stderr || listed.stdout || "adb devices failed").trim() };
  }
  return { adbAvailable: true, devices: parseAdbDevices(listed.stdout) };
}

export async function listAdbDevices(runner: AdbRunner = new NodeAdbRunner()): Promise<AdbDevice[]> {
  const result = await runner.run(["devices", "-l"]);
  if (result.exitCode !== 0) {
    throw new LinkError("adb_failed", `adb devices failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return parseAdbDevices(result.stdout);
}

export type AdbTunnelDirection = "forward" | "reverse";

export interface AdbTunnel {
  serial: string;
  direction: AdbTunnelDirection;
  /**
   * Forward: PC loopback port allocated by `tcp:0`. Reverse: phone-side port
   * (`reversePort`, default LINK_ADB_REVERSE_PORT = 47925) that the Android app
   * connects to; it is distinct from the phone's 47923 Link listener.
   */
  allocatedPort: number;
  /** Peer-side target port: phone Link port for forward, PC listener port for reverse. */
  targetPort: number;
  /** Cleanup spec, e.g. tcp:12345. */
  spec: string;
}

function validatePort(port: number, field: string): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LinkError("adb_invalid_port", `${field} must be an integer between 1 and 65535`);
  }
}

export const ADB_SERIAL_MAX_LENGTH = 128;

/**
 * Validate an ADB serial before it is passed as the token after `-s`.
 *
 * adb parses that token itself, so a serial starting with `-` (for example
 * `-s` or `--help`) would be read as another adb option instead of a device.
 * Control characters are also rejected so a serial cannot forge terminal
 * output, and the length is bounded.
 */
function validateSerial(serial: string): void {
  if (typeof serial !== "string" || serial.length === 0 || serial.length > ADB_SERIAL_MAX_LENGTH) {
    throw new LinkError(
      "adb_invalid_serial",
      `ADB device serial must be a non-empty string of at most ${ADB_SERIAL_MAX_LENGTH} characters`,
    );
  }
  if (serial.startsWith("-")) {
    throw new LinkError("adb_invalid_serial", "ADB device serial must not start with '-' (it would parse as an adb option)");
  }
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(serial)) {
    throw new LinkError("adb_invalid_serial", "ADB device serial must not contain whitespace or control characters");
  }
}

function parseAllocatedPort(output: string): number {
  for (const token of output.trim().split(/\s+/)) {
    if (/^\d+$/.test(token)) {
      const port = Number(token);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    }
  }
  throw new LinkError("adb_port_alloc_failed", `could not parse allocated port from adb output: ${output.trim()}`);
}

export async function allocateAdbForward(
  runner: AdbRunner,
  serial: string,
  devicePort: number = LINK_DEFAULT_PORT,
): Promise<AdbTunnel> {
  validateSerial(serial);
  validatePort(devicePort, "devicePort");
  const result = await runner.run(["-s", serial, "forward", "tcp:0", `tcp:${devicePort}`]);
  if (result.exitCode !== 0) {
    throw new LinkError(
      "adb_forward_failed",
      `adb forward failed for ${serial}: ${(result.stderr || result.stdout).trim()}`,
    );
  }
  const allocatedPort = parseAllocatedPort(result.stdout);
  return {
    serial,
    direction: "forward",
    allocatedPort,
    targetPort: devicePort,
    spec: `tcp:${allocatedPort}`,
  };
}

export async function allocateAdbReverse(
  runner: AdbRunner,
  serial: string,
  pcPort: number = LINK_DEFAULT_PORT,
  reversePort: number = LINK_ADB_REVERSE_PORT,
): Promise<AdbTunnel> {
  validateSerial(serial);
  validatePort(pcPort, "pcPort");
  validatePort(reversePort, "reversePort");
  const result = await runner.run(["-s", serial, "reverse", `tcp:${reversePort}`, `tcp:${pcPort}`]);
  if (result.exitCode !== 0) {
    const raw = (result.stderr || result.stdout || "adb reverse failed").trim();
    const bindConflict = /address already in use|cannot bind listener/i.test(raw);
    const hint = bindConflict
      ? `; phone port ${reversePort} is busy (the phone's Link server uses ${LINK_DEFAULT_PORT}); pick another phone-side port with --reverse-port`
      : "";
    throw new LinkError(
      "adb_reverse_failed",
      `adb reverse failed for ${serial} (phone tcp:${reversePort} -> PC tcp:${pcPort}): ${raw}${hint}`,
    );
  }
  return {
    serial,
    direction: "reverse",
    allocatedPort: reversePort,
    targetPort: pcPort,
    spec: `tcp:${reversePort}`,
  };
}

export async function removeAdbTunnel(runner: AdbRunner, tunnel: AdbTunnel): Promise<void> {
  validateSerial(tunnel.serial);
  const result = await runner.run(["-s", tunnel.serial, tunnel.direction, "--remove", tunnel.spec]);
  if (result.exitCode !== 0) {
    throw new LinkError(
      "adb_cleanup_failed",
      `adb ${tunnel.direction} cleanup failed for ${tunnel.serial}: ${(result.stderr || result.stdout).trim()}`,
    );
  }
}

/** Tracks allocated ADB tunnels and guarantees cleanup on release/close. */
export class AdbTunnelManager {
  readonly runner: AdbRunner;
  readonly devicePort: number;
  /** Phone-side port for reverse (phone-to-PC) tunnels; distinct from devicePort. */
  readonly reversePort: number;
  private readonly tunnels = new Set<AdbTunnel>();

  constructor(
    runner: AdbRunner = new NodeAdbRunner(),
    devicePort: number = LINK_DEFAULT_PORT,
    reversePort: number = LINK_ADB_REVERSE_PORT,
  ) {
    validatePort(devicePort, "devicePort");
    validatePort(reversePort, "reversePort");
    this.runner = runner;
    this.devicePort = devicePort;
    this.reversePort = reversePort;
  }

  list(): AdbTunnel[] {
    return [...this.tunnels];
  }

  async allocateForward(serial: string, devicePort: number = this.devicePort): Promise<AdbTunnel> {
    const tunnel = await allocateAdbForward(this.runner, serial, devicePort);
    this.tunnels.add(tunnel);
    return tunnel;
  }

  async allocateReverse(
    serial: string,
    pcPort: number = LINK_DEFAULT_PORT,
    reversePort: number = this.reversePort,
  ): Promise<AdbTunnel> {
    const tunnel = await allocateAdbReverse(this.runner, serial, pcPort, reversePort);
    this.tunnels.add(tunnel);
    return tunnel;
  }

  async release(tunnel: AdbTunnel): Promise<void> {
    if (!this.tunnels.has(tunnel)) return;
    try {
      await removeAdbTunnel(this.runner, tunnel);
    } finally {
      this.tunnels.delete(tunnel);
    }
  }

  async releaseAll(): Promise<void> {
    const all = [...this.tunnels];
    const errors: unknown[] = [];
    for (const tunnel of all) {
      try {
        await removeAdbTunnel(this.runner, tunnel);
      } catch (error) {
        errors.push(error);
      } finally {
        this.tunnels.delete(tunnel);
      }
    }
    if (errors.length > 0) {
      throw new LinkError("adb_cleanup_failed", `failed to clean up ${errors.length} ADB tunnel(s)`, {
        cause: errors[0],
      });
    }
  }
}

export interface AdbDiscoveredEndpoint {
  serial: string;
  host: string;
  port: number;
  tunnel: AdbTunnel;
  device: AdbDevice;
}

/** Allocate a forward tunnel for every authorized ADB device. */
export async function discoverAdbEndpoints(
  manager: AdbTunnelManager,
): Promise<{ adbAvailable: boolean; endpoints: AdbDiscoveredEndpoint[]; error?: string }> {
  const probe = await probeAdb(manager.runner);
  if (!probe.adbAvailable) {
    return { adbAvailable: false, endpoints: [], error: probe.error };
  }
  const endpoints: AdbDiscoveredEndpoint[] = [];
  for (const device of probe.devices) {
    if (!device.authorized) continue;
    try {
      const tunnel = await manager.allocateForward(device.serial);
      endpoints.push({ serial: device.serial, host: "127.0.0.1", port: tunnel.allocatedPort, tunnel, device });
    } catch {
      // Skip devices whose tunnel allocation fails, e.g. offline transports.
    }
  }
  return { adbAvailable: true, endpoints };
}
