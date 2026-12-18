/** Tailscale peer discovery and MagicDNS name resolution using `tailscale status --json`. */

import { execFile } from "node:child_process";
import type { DiscoveredPeer } from "./discovery.js";
import { LinkError } from "./errors.js";
import { parseIpv4 } from "./network.js";
import { LINK_DEFAULT_PORT } from "./protocol.js";

export interface TailscaleCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface TailscaleRunner {
  run(args: string[], options?: { timeoutMs?: number }): Promise<TailscaleCommandResult>;
}

export class NodeTailscaleRunner implements TailscaleRunner {
  readonly tailscalePath: string;

  constructor(tailscalePath = "tailscale") {
    this.tailscalePath = tailscalePath;
  }

  run(args: string[], options: { timeoutMs?: number } = {}): Promise<TailscaleCommandResult> {
    return new Promise((resolvePromise) => {
      execFile(
        this.tailscalePath,
        args,
        { timeout: options.timeoutMs ?? 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          let exitCode = 0;
          if (error) {
            const status = (error as { status?: number }).status;
            if (typeof status === "number") exitCode = status;
            else if ((error as NodeJS.ErrnoException).code === "ENOENT") exitCode = 127;
            else exitCode = 1;
          }
          resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode });
        },
      );
    });
  }
}

export interface TailscalePeerInfo {
  id?: string;
  hostName: string;
  dnsName?: string;
  ips: string[];
  online: boolean;
  os?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePeerEntry(key: string, value: unknown): TailscalePeerInfo | null {
  if (!isRecord(value)) return null;
  const hostName =
    typeof value.HostName === "string" && value.HostName.trim().length > 0
      ? value.HostName.trim()
      : typeof value.DNSName === "string" && value.DNSName.trim().length > 0
        ? value.DNSName.trim().replace(/\.$/, "").split(".")[0]
        : "";
  if (!hostName) return null;
  const ips: string[] = [];
  if (Array.isArray(value.TailscaleIPs)) {
    for (const raw of value.TailscaleIPs) {
      if (typeof raw !== "string") continue;
      if (parseIpv4(raw)) ips.push(raw);
    }
  }
  if (ips.length === 0) return null;
  const dnsName =
    typeof value.DNSName === "string" && value.DNSName.trim().length > 0
      ? value.DNSName.trim().replace(/\.$/, "")
      : undefined;
  const peer: TailscalePeerInfo = {
    hostName,
    ips,
    online: value.Online !== false,
  };
  if (typeof value.ID === "string" && value.ID.length > 0) peer.id = value.ID;
  else if (key.length > 0) peer.id = key;
  if (dnsName) peer.dnsName = dnsName;
  if (typeof value.OS === "string" && value.OS.length > 0) peer.os = value.OS;
  return peer;
}

export function parseTailscaleStatus(output: string): TailscalePeerInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new LinkError("tailscale_invalid", "tailscale status output is not valid JSON");
  }
  if (!isRecord(parsed)) throw new LinkError("tailscale_invalid", "tailscale status output must be a JSON object");
  const peers: TailscalePeerInfo[] = [];
  if (isRecord(parsed.Peer)) {
    for (const [key, value] of Object.entries(parsed.Peer)) {
      const peer = parsePeerEntry(key, value);
      if (peer) peers.push(peer);
    }
  }
  return peers;
}

export interface TailscaleDiscoveryOptions {
  runner?: TailscaleRunner;
  port?: number;
  now?: () => number;
  timeoutMs?: number;
}

export class TailscaleDiscovery {
  readonly runner: TailscaleRunner;
  readonly port: number;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(options: TailscaleDiscoveryOptions = {}) {
    this.runner = options.runner ?? new NodeTailscaleRunner();
    this.port = options.port ?? LINK_DEFAULT_PORT;
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new LinkError("tailscale_invalid_port", "Tailscale discovery port must be 1..65535");
    }
    this.now = options.now ?? (() => Date.now());
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  private async status(): Promise<TailscalePeerInfo[]> {
    const result = await this.runner.run(["status", "--json"], { timeoutMs: this.timeoutMs });
    if (result.exitCode !== 0) {
      throw new LinkError(
        "tailscale_unavailable",
        `tailscale status failed: ${(result.stderr || result.stdout || "tailscale not available").trim()}`,
      );
    }
    return parseTailscaleStatus(result.stdout);
  }

  async discover(options: { includeOffline?: boolean } = {}): Promise<DiscoveredPeer[]> {
    const peers = await this.status();
    const now = this.now();
    const results: DiscoveredPeer[] = [];
    for (const peer of peers) {
      if (!peer.online && !options.includeOffline) continue;
      const ipv4 = peer.ips[0];
      if (!ipv4) continue;
      const discovered: DiscoveredPeer = {
        transport: "lan",
        host: ipv4,
        port: this.port,
        name: peer.hostName,
        lastSeenAt: now,
        source: "tailscale",
        hint: true,
        identityVerified: false,
      };
      if (peer.dnsName) discovered.tailscaleName = peer.dnsName;
      results.push(discovered);
    }
    results.sort((left, right) => (left.name ?? left.host).localeCompare(right.name ?? right.host));
    return results;
  }

  async resolveName(name: string): Promise<string> {
    return resolveTailscaleName(name, this.runner, this.timeoutMs);
  }
}

export async function resolveTailscaleName(
  name: string,
  runner: TailscaleRunner = new NodeTailscaleRunner(),
  timeoutMs = 5000,
): Promise<string> {
  const wanted = name.trim().replace(/\.$/, "").toLowerCase();
  if (wanted.length === 0) throw new LinkError("tailscale_invalid_name", "Tailscale name must not be empty");
  if (parseIpv4(wanted)) return wanted;
  if (/^[0-9a-f:]+$/i.test(wanted) && wanted.includes(":")) return name.trim();
  const result = await runner.run(["status", "--json"], { timeoutMs });
  if (result.exitCode !== 0) {
    throw new LinkError(
      "tailscale_unavailable",
      `tailscale status failed: ${(result.stderr || result.stdout || "tailscale not available").trim()}`,
    );
  }
  const peers = parseTailscaleStatus(result.stdout);
  for (const peer of peers) {
    const dns = peer.dnsName?.toLowerCase();
    const short = dns?.split(".")[0];
    if (
      peer.hostName.toLowerCase() === wanted ||
      dns === wanted ||
      short === wanted ||
      (peer.id && peer.id.toLowerCase() === wanted) ||
      peer.ips.includes(name.trim())
    ) {
      return peer.ips[0];
    }
  }
  // MagicDNS names (foo.tailnet.ts.net) may resolve through the OS resolver without
  // appearing in `tailscale status` under the exact short name.
  if (wanted.includes(".") && wanted.endsWith(".ts.net")) return name.trim().replace(/\.$/, "");
  throw new LinkError("tailscale_peer_not_found", `no Tailscale peer matches ${name}`);
}
