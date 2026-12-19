/** Discovery ladder merge/dedupe/order and source-report types. */

import type { DiscoveredPeer, DiscoverySource } from "./discovery.js";
import { TransportHealthTracker } from "./health.js";

export interface DiscoverySourceResult {
  source: DiscoverySource;
  ok: boolean;
  count: number;
  durationMs: number;
  error?: string;
  skipped?: boolean;
  detail?: string;
}

export interface DiscoveryDiagnostic {
  code: DiscoveryDiagnosticCode;
  severity: "info" | "warning" | "error";
  message: string;
  hint: string;
  source?: DiscoverySource;
  /** Exact remediation commands to print for actionable Windows diagnostics. */
  commands?: string[];
}

export type DiscoveryDiagnosticCode =
  | "mdns_multicast_blocked"
  | "broadcast_blocked"
  | "ap_isolation"
  | "windows_firewall"
  | "windows_network_profile"
  | "vpn_interface"
  | "android_local_network_permission"
  | "link_service_off"
  | "tailscale_unavailable"
  | "subnet_sweep_failed"
  | "no_peers";

export interface DiscoveryReport {
  peers: DiscoveredPeer[];
  sources: DiscoverySourceResult[];
  diagnostics: DiscoveryDiagnostic[];
  generatedAt: number;
}

const SOURCE_PRIORITY: readonly DiscoverySource[] = [
  "mdns",
  "broadcast",
  "subnet-sweep",
  "tailscale",
  "adb",
  "manual",
];

export function peerEndpointKey(peer: Pick<DiscoveredPeer, "transport" | "host" | "port" | "serial">): string {
  const host = peer.host.toLowerCase();
  if (peer.transport === "adb" && peer.serial) return `adb:${peer.serial}:${host}:${peer.port}`;
  return `${peer.transport}:${host}:${peer.port}`;
}

function mergeSources(existing: DiscoveredPeer, incoming: DiscoveredPeer): DiscoverySource[] {
  const set = new Set<DiscoverySource>();
  for (const source of existing.sources ?? []) set.add(source);
  if (existing.source) set.add(existing.source);
  for (const source of incoming.sources ?? []) set.add(source);
  if (incoming.source) set.add(incoming.source);
  return [...set].sort((left, right) => SOURCE_PRIORITY.indexOf(left) - SOURCE_PRIORITY.indexOf(right));
}

function mergePeerRecords(existing: DiscoveredPeer, incoming: DiscoveredPeer): DiscoveredPeer {
  const sources = mergeSources(existing, incoming);
  const merged: DiscoveredPeer = {
    ...existing,
    sources,
    lastSeenAt: Math.max(existing.lastSeenAt, incoming.lastSeenAt),
    manual: Boolean(existing.manual || incoming.manual),
  };
  if (sources.length > 0) merged.source = sources[0];
  if (existing.id === undefined && incoming.id !== undefined) merged.id = incoming.id;
  if (existing.name === undefined && incoming.name !== undefined) merged.name = incoming.name;
  if (existing.fingerprint === undefined && incoming.fingerprint !== undefined) merged.fingerprint = incoming.fingerprint;
  if (existing.protocolVersion === undefined && incoming.protocolVersion !== undefined) {
    merged.protocolVersion = incoming.protocolVersion;
  }
  if (existing.serial === undefined && incoming.serial !== undefined) merged.serial = incoming.serial;
  if (existing.tailscaleName === undefined && incoming.tailscaleName !== undefined) {
    merged.tailscaleName = incoming.tailscaleName;
  }
  if (incoming.latencyMs !== undefined && (existing.latencyMs === undefined || incoming.latencyMs < existing.latencyMs)) {
    merged.latencyMs = incoming.latencyMs;
  }
  if (
    incoming.recentFailures !== undefined &&
    (existing.recentFailures === undefined || incoming.recentFailures > existing.recentFailures)
  ) {
    merged.recentFailures = incoming.recentFailures;
  }
  const verified = existing.identityVerified === true && incoming.identityVerified === true;
  merged.identityVerified = verified;
  if (!verified) {
    merged.hint = true;
    delete merged.identityVerified;
  } else {
    merged.hint = false;
  }
  return merged;
}

/**
 * Merge duplicate endpoints discovered through multiple paths. Identity is
 * never verified by discovery data: entries stay hints until TLS pinning and
 * pairing/hello confirm them.
 */
export function mergeDiscoveredPeers(peers: readonly DiscoveredPeer[]): DiscoveredPeer[] {
  const merged = new Map<string, DiscoveredPeer>();
  for (const peer of peers) {
    const set = new Set<DiscoverySource>();
    for (const source of peer.sources ?? []) set.add(source);
    if (peer.source) set.add(peer.source);
    const sources = [...set].sort((left, right) => SOURCE_PRIORITY.indexOf(left) - SOURCE_PRIORITY.indexOf(right));
    const annotated: DiscoveredPeer = {
      ...peer,
      sources,
    };
    if (sources.length > 0) annotated.source = sources[0];
    if (annotated.identityVerified !== true) {
      annotated.hint = true;
      delete annotated.identityVerified;
    } else {
      annotated.hint = false;
    }
    const key = peerEndpointKey(annotated);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, annotated);
      continue;
    }
    merged.set(key, mergePeerRecords(existing, annotated));
  }
  return [...merged.values()];
}

export interface OrderPeersOptions {
  failuresByEndpoint?: Record<string, number>;
  health?: TransportHealthTracker;
  defaultLatencyMs?: number;
}

export function peerOrderScore(peer: DiscoveredPeer, options: OrderPeersOptions = {}): number {
  const latency =
    typeof peer.latencyMs === "number" && Number.isFinite(peer.latencyMs)
      ? Math.max(0, peer.latencyMs)
      : (options.defaultLatencyMs ?? 100);
  let failures = peer.recentFailures ?? 0;
  const key = peerEndpointKey(peer);
  if (options.failuresByEndpoint?.[key] !== undefined) {
    failures = Math.max(failures, options.failuresByEndpoint[key]);
  }
  if (options.health) {
    failures = Math.max(failures, options.health.recentFailures(peer.transport));
  }
  return latency + Math.max(0, failures) * 100;
}

/** Order candidates by measured latency plus a penalty for recent failures. */
export function orderDiscoveredPeers(
  peers: readonly DiscoveredPeer[],
  options: OrderPeersOptions = {},
): DiscoveredPeer[] {
  return [...peers]
    .map((peer, index) => ({ peer, index, score: peerOrderScore(peer, options) }))
    .sort((left, right) => {
      if (left.score !== right.score) return left.score - right.score;
      const leftLatency = left.peer.latencyMs ?? Number.POSITIVE_INFINITY;
      const rightLatency = right.peer.latencyMs ?? Number.POSITIVE_INFINITY;
      if (leftLatency !== rightLatency) return leftLatency - rightLatency;
      const leftFailures = left.peer.recentFailures ?? 0;
      const rightFailures = right.peer.recentFailures ?? 0;
      if (leftFailures !== rightFailures) return leftFailures - rightFailures;
      const sourceIndex = (peer: DiscoveredPeer): number => {
        const source = peer.source;
        const index = source ? SOURCE_PRIORITY.indexOf(source) : -1;
        return index < 0 ? SOURCE_PRIORITY.length : index;
      };
      const bySourceOrder = sourceIndex(left.peer) - sourceIndex(right.peer);
      if (bySourceOrder !== 0) return bySourceOrder;
      if (left.peer.lastSeenAt !== right.peer.lastSeenAt) return right.peer.lastSeenAt - left.peer.lastSeenAt;
      const bySource = (left.peer.source ?? "").localeCompare(right.peer.source ?? "");
      if (bySource !== 0) return bySource;
      const byHost = left.peer.host.localeCompare(right.peer.host);
      if (byHost !== 0) return byHost;
      if (left.peer.port !== right.peer.port) return left.peer.port - right.peer.port;
      return left.index - right.index;
    })
    .map((entry) => entry.peer);
}

export function mergeAndOrderPeers(
  peers: readonly DiscoveredPeer[],
  options: OrderPeersOptions = {},
): DiscoveredPeer[] {
  return orderDiscoveredPeers(mergeDiscoveredPeers(peers), options);
}

export function formatDiscoverySources(peer: DiscoveredPeer): string {
  const sources = peer.sources && peer.sources.length > 0 ? peer.sources : peer.source ? [peer.source] : [];
  return sources.join("+");
}
