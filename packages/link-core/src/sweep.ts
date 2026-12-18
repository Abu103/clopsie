/** Bounded IPv4 subnet sweep with concurrency limit and a short TLS probe. */

import { connect as tlsConnect } from "node:tls";
import { fingerprintOfDer } from "./cert.js";
import type { DiscoveredPeer, LocalInterfaceInfo } from "./discovery.js";
import { LinkError } from "./errors.js";
import { isValidFingerprint, normalizeFingerprint } from "./fingerprint.js";
import {
  intToIpv4,
  ipv4ToInt,
  isTailscaleAddress,
  listLocalInterfaces,
  parseIpv4,
} from "./network.js";
import { LINK_DEFAULT_PORT } from "./protocol.js";

export const LINK_SWEEP_CONCURRENCY = 32;
export const LINK_SWEEP_PROBE_TIMEOUT_MS = 250;
export const LINK_SWEEP_MAX_HOSTS = 1024;

export interface ParsedIpv4Cidr {
  cidr: string;
  network: string;
  prefix: number;
  hosts: string[];
}

export function parseIpv4Cidr(cidr: string, maxHosts = LINK_SWEEP_MAX_HOSTS): ParsedIpv4Cidr {
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) {
    throw new LinkError("sweep_invalid_cidr", `CIDR must be in a.b.c.d/prefix form: ${cidr}`);
  }
  const address = trimmed.slice(0, slash);
  const prefixRaw = trimmed.slice(slash + 1);
  if (!parseIpv4(address) || !/^\d{1,2}$/.test(prefixRaw)) {
    throw new LinkError("sweep_invalid_cidr", `invalid IPv4 CIDR: ${cidr}`);
  }
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > 32) throw new LinkError("sweep_invalid_cidr", `CIDR prefix out of range: ${cidr}`);
  if (!Number.isInteger(maxHosts) || maxHosts < 1) {
    throw new LinkError("sweep_invalid_cidr", "maxHosts must be a positive integer");
  }
  const addrInt = ipv4ToInt(address);
  if (addrInt === null) throw new LinkError("sweep_invalid_cidr", `invalid IPv4 address: ${address}`);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const networkInt = (addrInt & mask) >>> 0;
  const broadcastInt = (networkInt | (~mask >>> 0)) >>> 0;
  const network = intToIpv4(networkInt);
  const hosts: string[] = [];
  if (prefix === 32) {
    hosts.push(network);
  } else if (prefix === 31) {
    hosts.push(intToIpv4(networkInt), intToIpv4(broadcastInt));
  } else {
    const total = 2 ** (32 - prefix);
    const usable = total - 2;
    if (usable > maxHosts) {
      throw new LinkError(
        "sweep_range_too_large",
        `subnet ${cidr} range is too large: ${usable} hosts exceeds limit ${maxHosts} (use a smaller CIDR)`,
      );
    }
    for (let value = networkInt + 1; value < broadcastInt; value += 1) hosts.push(intToIpv4(value));
  }
  if (hosts.length > maxHosts) {
    throw new LinkError(
      "sweep_range_too_large",
      `subnet ${cidr} range is too large: ${hosts.length} hosts exceeds limit ${maxHosts}`,
    );
  }
  return { cidr: `${network}/${prefix}`, network, prefix, hosts };
}

export function deriveLocal24Cidr(interfaces: readonly LocalInterfaceInfo[]): string | null {
  const candidates = interfaces.filter((entry) => {
    if (entry.internal) return false;
    if (entry.family && entry.family !== "IPv4" && entry.family !== "4") return false;
    const parsed = parseIpv4(entry.address);
    if (!parsed) return false;
    if (entry.address.startsWith("169.254.")) return false;
    if (isTailscaleAddress(entry.address)) return false;
    return true;
  });
  const preferred =
    candidates.find((entry) => {
      const parts = entry.address.split(".").map(Number);
      return parts[0] === 192 && parts[1] === 168;
    }) ??
    candidates.find((entry) => entry.address.startsWith("10.")) ??
    candidates.find((entry) => {
      const parts = entry.address.split(".").map(Number);
      return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
    }) ??
    candidates[0];
  if (!preferred) return null;
  const parts = preferred.address.split(".");
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

export interface SweepProbeResult {
  reachable?: boolean;
  latencyMs?: number;
  fingerprint?: string;
}

export type SweepProbe = (
  host: string,
  port: number,
  timeoutMs: number,
) => Promise<SweepProbeResult | boolean | null | undefined>;

/** Short TLS 1.3 handshake probe used by the default subnet sweep. */
export async function probeTlsEndpoint(host: string, port: number, timeoutMs: number): Promise<SweepProbeResult> {
  const started = Date.now();
  return new Promise<SweepProbeResult>((resolvePromise) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: SweepProbeResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        tlsSocket.destroy();
      } catch {
        // ignore destroy races
      }
      resolvePromise(result);
    };
    timer = setTimeout(() => finish({ reachable: false }), Math.max(1, timeoutMs));
    const tlsSocket = tlsConnect(
      {
        host,
        port,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
      },
      () => {
        const elapsed = Math.max(1, Date.now() - started);
        let fingerprint: string | undefined;
        try {
          const certificate = tlsSocket.getPeerCertificate(true);
          if (certificate && certificate.raw && certificate.raw.length > 0) {
            fingerprint = fingerprintOfDer(certificate.raw);
          }
        } catch {
          // certificate is only a hint; reachability is still useful
        }
        finish({
          reachable: true,
          latencyMs: elapsed,
          ...(fingerprint ? { fingerprint } : {}),
        });
      },
    );
    tlsSocket.once("error", () => finish({ reachable: false }));
    tlsSocket.once("timeout", () => finish({ reachable: false }));
    tlsSocket.setTimeout(Math.max(1, timeoutMs), () => {
      finish({ reachable: false });
    });
  });
}

export interface SubnetSweepOptions {
  /** Explicit CIDR (default: the local non-VPN IPv4 /24). */
  cidr?: string;
  interfaces?: () => LocalInterfaceInfo[];
  /** Maximum simultaneous TLS probes (default 32). */
  concurrency?: number;
  /** TCP Link port to probe (default 47923). */
  port?: number;
  /** Per-host TLS probe timeout (default 250 ms). */
  timeoutMs?: number;
  maxHosts?: number;
  probe?: SweepProbe;
  now?: () => number;
}

export interface SubnetSweepResult {
  cidr: string | null;
  hostsProbed: number;
  concurrency: number;
  probeTimeoutMs: number;
  durationMs: number;
  peers: DiscoveredPeer[];
}

function normalizeProbeOutcome(
  outcome: SweepProbeResult | boolean | null | undefined,
  elapsedMs: number,
): { reachable: boolean; latencyMs?: number; fingerprint?: string } {
  if (outcome === false || outcome === null || outcome === undefined) return { reachable: false };
  if (outcome === true) return { reachable: true, latencyMs: elapsedMs };
  if (outcome.reachable === false) return { reachable: false };
  const result: { reachable: boolean; latencyMs?: number; fingerprint?: string } = { reachable: true };
  if (typeof outcome.latencyMs === "number" && Number.isFinite(outcome.latencyMs)) {
    result.latencyMs = Math.max(0, outcome.latencyMs);
  } else {
    result.latencyMs = elapsedMs;
  }
  if (typeof outcome.fingerprint === "string" && isValidFingerprint(outcome.fingerprint)) {
    result.fingerprint = normalizeFingerprint(outcome.fingerprint);
  }
  return result;
}

export class SubnetSweepDiscovery {
  private readonly options: SubnetSweepOptions;
  private readonly probe: SweepProbe;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly port: number;
  private readonly probeTimeoutMs: number;
  private readonly maxHosts: number;
  private lastCidr: string | null = null;

  constructor(options: SubnetSweepOptions = {}) {
    this.options = options;
    this.probe = options.probe ?? probeTlsEndpoint;
    this.now = options.now ?? (() => Date.now());
    this.concurrency = Math.max(1, Math.min(256, Math.floor(options.concurrency ?? LINK_SWEEP_CONCURRENCY)));
    this.port = options.port ?? LINK_DEFAULT_PORT;
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new LinkError("sweep_invalid_port", "sweep port must be an integer between 1 and 65535");
    }
    this.probeTimeoutMs = Math.max(1, options.timeoutMs ?? LINK_SWEEP_PROBE_TIMEOUT_MS);
    this.maxHosts = Math.max(1, options.maxHosts ?? LINK_SWEEP_MAX_HOSTS);
  }

  get cidr(): string | null {
    return this.lastCidr;
  }

  resolveCidr(): { cidr: string; network: string; hosts: string[] } | null {
    const interfaces = (this.options.interfaces ?? listLocalInterfaces)();
    const requested = this.options.cidr ?? deriveLocal24Cidr(interfaces);
    if (!requested) return null;
    const parsed = parseIpv4Cidr(requested, this.maxHosts);
    return { cidr: parsed.cidr, network: parsed.network, hosts: parsed.hosts };
  }

  async sweep(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<SubnetSweepResult> {
    const started = this.now();
    const target = this.resolveCidr();
    if (!target) {
      this.lastCidr = null;
      return {
        cidr: null,
        hostsProbed: 0,
        concurrency: this.concurrency,
        probeTimeoutMs: this.probeTimeoutMs,
        durationMs: 0,
        peers: [],
      };
    }
    this.lastCidr = target.cidr;
    const deadline = options.timeoutMs !== undefined ? Date.now() + Math.max(0, options.timeoutMs) : undefined;
    const localAddresses = new Set(
      (this.options.interfaces ?? listLocalInterfaces)()
        .filter((entry) => !entry.internal)
        .map((entry) => entry.address),
    );
    const hosts = target.hosts.filter((host) => !localAddresses.has(host));
    const peers: DiscoveredPeer[] = [];
    let cursor = 0;
    let hostsProbed = 0;
    const worker = async () => {
      for (;;) {
        if (options.signal?.aborted) return;
        if (deadline !== undefined && Date.now() >= deadline) return;
        const index = cursor;
        cursor += 1;
        if (index >= hosts.length) return;
        const host = hosts[index];
        const probeBudget = deadline !== undefined ? Math.min(this.probeTimeoutMs, Math.max(1, deadline - Date.now())) : this.probeTimeoutMs;
        const probeStarted = Date.now();
        let outcome: SweepProbeResult | boolean | null | undefined;
        try {
          outcome = await new Promise<SweepProbeResult | boolean | null | undefined>((resolvePromise) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              resolvePromise(null);
            }, probeBudget + 25);
            timer.unref?.();
            Promise.resolve()
              .then(() => this.probe(host, this.port, probeBudget))
              .then(
                (value) => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  resolvePromise(value);
                },
                () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timer);
                  resolvePromise(null);
                },
              );
          });
        } catch {
          outcome = null;
        }
        hostsProbed += 1;
        const normalized = normalizeProbeOutcome(outcome, Math.max(1, Date.now() - probeStarted));
        if (!normalized.reachable) continue;
        const peer: DiscoveredPeer = {
          transport: "lan",
          host,
          port: this.port,
          lastSeenAt: this.now(),
          source: "subnet-sweep",
          hint: true,
          identityVerified: false,
        };
        if (normalized.latencyMs !== undefined) peer.latencyMs = normalized.latencyMs;
        if (normalized.fingerprint) peer.fingerprint = normalized.fingerprint;
        peers.push(peer);
      }
    };
    const workers = Math.min(this.concurrency, Math.max(1, hosts.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));
    peers.sort((left, right) => {
      const leftLatency = left.latencyMs ?? Number.POSITIVE_INFINITY;
      const rightLatency = right.latencyMs ?? Number.POSITIVE_INFINITY;
      if (leftLatency !== rightLatency) return leftLatency - rightLatency;
      const leftInt = ipv4ToInt(left.host) ?? 0;
      const rightInt = ipv4ToInt(right.host) ?? 0;
      return leftInt - rightInt;
    });
    return {
      cidr: target.cidr,
      hostsProbed,
      concurrency: this.concurrency,
      probeTimeoutMs: this.probeTimeoutMs,
      durationMs: Math.max(0, this.now() - started),
      peers,
    };
  }

  async discover(options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<DiscoveredPeer[]> {
    return (await this.sweep(options)).peers;
  }
}
