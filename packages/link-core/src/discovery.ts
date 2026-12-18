/** Manual host:port discovery fallback and shared peer announcement types. */

import { LinkError } from "./errors.js";
import { isValidFingerprint, normalizeFingerprint } from "./fingerprint.js";
import { LINK_DEFAULT_PORT } from "./protocol.js";

export type DiscoverySource = "mdns" | "broadcast" | "subnet-sweep" | "adb" | "tailscale" | "manual";

export interface LocalInterfaceInfo {
  name: string;
  address: string;
  netmask?: string;
  family?: string;
  internal?: boolean;
  mac?: string;
}

export interface DiscoveredPeer {
  transport: "adb" | "lan";
  id?: string;
  name?: string;
  host: string;
  port: number;
  fingerprint?: string;
  protocolVersion?: number;
  serial?: string;
  manual?: boolean;
  lastSeenAt: number;
  /** Primary discovery source label. */
  source?: DiscoverySource;
  /** All discovery sources that reported this endpoint (after ladder merge). */
  sources?: DiscoverySource[];
  /** Measured connection/TLS probe latency when available. */
  latencyMs?: number;
  /** Recent transport failures used for ordering candidates. */
  recentFailures?: number;
  /** True only after TLS certificate pinning + hello/pairing confirmed identity. */
  identityVerified?: boolean;
  /** Discovery records are untrusted hints until pinned pairing/hello succeeds. */
  hint?: boolean;
  /** Tailscale MagicDNS name when discovered through Tailscale. */
  tailscaleName?: string;
}

export interface ManualPeerInput {
  host: string;
  port?: number;
  id?: string;
  name?: string;
  fingerprint?: string;
}

export interface ParsedEndpoint {
  host: string;
  port: number;
}

export function parseManualEndpoint(input: string, defaultPort = LINK_DEFAULT_PORT): ParsedEndpoint {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new LinkError("invalid_endpoint", "endpoint must not be empty");
  let host = trimmed;
  let port = defaultPort;
  if (trimmed.startsWith("[")) {
    const closeIndex = trimmed.indexOf("]");
    if (closeIndex < 0) throw new LinkError("invalid_endpoint", `invalid bracketed IPv6 endpoint: ${trimmed}`);
    host = trimmed.slice(1, closeIndex);
    const rest = trimmed.slice(closeIndex + 1);
    if (rest.startsWith(":")) port = parsePort(rest.slice(1), trimmed);
    else if (rest.length > 0) throw new LinkError("invalid_endpoint", `invalid endpoint: ${trimmed}`);
  } else {
    const colonCount = (trimmed.match(/:/g) ?? []).length;
    if (colonCount === 1) {
      const index = trimmed.lastIndexOf(":");
      host = trimmed.slice(0, index);
      port = parsePort(trimmed.slice(index + 1), trimmed);
    }
  }
  host = host.trim();
  if (host.length === 0) throw new LinkError("invalid_endpoint", `endpoint host is empty: ${input}`);
  if (host.length > 255) throw new LinkError("invalid_endpoint", "endpoint host is too long");
  if (/[\s\u0000]/.test(host)) throw new LinkError("invalid_endpoint", "endpoint host contains invalid characters");
  return { host, port };
}

function parsePort(raw: string, original: string): number {
  if (!/^\d+$/.test(raw)) throw new LinkError("invalid_endpoint", `invalid port in endpoint: ${original}`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LinkError("invalid_endpoint", `port out of range in endpoint: ${original}`);
  }
  return port;
}

export function manualPeer(endpoint: ManualPeerInput, now = Date.now()): DiscoveredPeer {
  const parsed = parseManualEndpoint(
    endpoint.port !== undefined ? `${formatHost(endpoint.host)}:${endpoint.port}` : endpoint.host,
  );
  const peer: DiscoveredPeer = {
    transport: "lan",
    host: parsed.host,
    port: parsed.port,
    manual: true,
    lastSeenAt: now,
  };
  if (endpoint.id) peer.id = endpoint.id;
  if (endpoint.name) peer.name = endpoint.name;
  if (endpoint.fingerprint) {
    if (!isValidFingerprint(endpoint.fingerprint)) {
      throw new LinkError("invalid_endpoint", "manual peer fingerprint must be a 64-character hex SHA-256");
    }
    peer.fingerprint = normalizeFingerprint(endpoint.fingerprint);
  }
  return peer;
}

function formatHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export function manualPeersFromSpecs(specs: readonly (string | ManualPeerInput)[], now = Date.now()): DiscoveredPeer[] {
  return specs.map((spec) => {
    if (typeof spec === "string") {
      const parsed = parseManualEndpoint(spec);
      return { transport: "lan" as const, host: parsed.host, port: parsed.port, manual: true, lastSeenAt: now };
    }
    return manualPeer(spec, now);
  });
}
