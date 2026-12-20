/** UDP broadcast beacon discovery (directed subnet broadcasts and 255.255.255.255). */

import { createSocket, type Socket as DgramSocket } from "node:dgram";
import type { DiscoveredPeer, LocalInterfaceInfo } from "./discovery.js";
import { LinkError } from "./errors.js";
import { isValidFingerprint, normalizeFingerprint } from "./fingerprint.js";
import { computeBroadcastAddresses, listLocalInterfaces, LIMITED_BROADCAST_ADDRESS } from "./network.js";
import { LINK_DEFAULT_PORT, LINK_PROTOCOL_VERSION, LINK_UDP_BEACON_PORT } from "./protocol.js";
import { hasControlChars, sanitizeDisplayText } from "./text.js";

export const BEACON_PROTOCOL_MAGIC = "clopsie-link-beacon";
export const BEACON_MAX_BYTES = 4096;

export interface BeaconAdvertisement {
  id: string;
  name: string;
  port: number;
  fingerprint?: string;
  protocolVersion?: number;
}

export type BeaconMessage =
  | { type: "query"; version: 1 }
  | {
      type: "announce";
      version: 1;
      id: string;
      name: string;
      port: number;
      fingerprint?: string;
      protocolVersion?: number;
    };

export function encodeBeaconMessage(message: BeaconMessage): Uint8Array {
  const payload: Record<string, unknown> = {
    magic: BEACON_PROTOCOL_MAGIC,
    v: 1,
    type: message.type,
  };
  if (message.type === "announce") {
    if (hasControlChars(message.id) || hasControlChars(message.name)) {
      throw new LinkError("beacon_invalid", "beacon announcement id and name must not contain control characters");
    }
    payload.id = message.id;
    payload.name = message.name;
    payload.port = message.port;
    if (message.fingerprint) payload.fp = normalizeFingerprint(message.fingerprint);
    if (message.protocolVersion !== undefined) payload.proto = message.protocolVersion;
  }
  return Buffer.from(JSON.stringify(payload), "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodeBeaconMessage(bytes: Uint8Array | string): BeaconMessage {
  if (bytes.length === 0) throw new LinkError("beacon_invalid", "empty beacon packet");
  if (bytes.length > BEACON_MAX_BYTES) throw new LinkError("beacon_invalid", "beacon packet is too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new LinkError("beacon_invalid", "beacon packet is not valid JSON");
  }
  if (!isRecord(parsed)) throw new LinkError("beacon_invalid", "beacon packet must be a JSON object");
  if (parsed.magic !== BEACON_PROTOCOL_MAGIC) throw new LinkError("beacon_invalid", "unknown beacon magic");
  if (parsed.v !== 1) throw new LinkError("beacon_invalid", "unsupported beacon version");
  if (parsed.type === "query") return { type: "query", version: 1 };
  if (parsed.type !== "announce") throw new LinkError("beacon_invalid", "unknown beacon message type");
  if (typeof parsed.id !== "string" || parsed.id.length === 0 || parsed.id.length > 128) {
    throw new LinkError("beacon_invalid", "beacon announce id is invalid");
  }
  if (typeof parsed.name !== "string" || parsed.name.length === 0 || parsed.name.length > 256) {
    throw new LinkError("beacon_invalid", "beacon announce name is invalid");
  }
  // Remote identity text is printed to terminals and used in discovery keys:
  // reject control characters instead of passing escape sequences through.
  if (hasControlChars(parsed.id)) {
    throw new LinkError("beacon_invalid", "beacon announce id contains control characters");
  }
  if (hasControlChars(parsed.name)) {
    throw new LinkError("beacon_invalid", "beacon announce name contains control characters");
  }
  if (
    typeof parsed.port !== "number" ||
    !Number.isInteger(parsed.port) ||
    parsed.port < 1 ||
    parsed.port > 65535
  ) {
    throw new LinkError("beacon_invalid", "beacon announce port is invalid");
  }
  const message: BeaconMessage = {
    type: "announce",
    version: 1,
    id: parsed.id,
    name: parsed.name,
    port: parsed.port,
  };
  if (typeof parsed.fp === "string" && isValidFingerprint(parsed.fp)) {
    message.fingerprint = normalizeFingerprint(parsed.fp);
  }
  if (typeof parsed.proto === "number" && Number.isFinite(parsed.proto)) {
    message.protocolVersion = parsed.proto;
  }
  return message;
}

export interface BroadcastTransportMessageInfo {
  address: string;
  port: number;
}

export interface BroadcastTransport {
  start(onMessage: (message: Uint8Array, info: BroadcastTransportMessageInfo) => void): Promise<void> | void;
  send(message: Uint8Array, address: string, port: number): Promise<void> | void;
  stop(): Promise<void> | void;
}

/** Default UDP4 broadcast transport bound to the Link beacon port. */
export class UdpBroadcastTransport implements BroadcastTransport {
  readonly port: number;
  private socket: DgramSocket | null = null;

  constructor(options: { port?: number } = {}) {
    this.port = options.port ?? LINK_UDP_BEACON_PORT;
  }

  async start(onMessage: (message: Uint8Array, info: BroadcastTransportMessageInfo) => void): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const cleanup = () => {
        socket.off("listening", onListening);
        socket.off("error", onError);
      };
      const onError = (error: Error) => {
        cleanup();
        try {
          socket.close();
        } catch {
          // ignore close races
        }
        rejectPromise(error);
      };
      const onListening = () => {
        cleanup();
        try {
          socket.setBroadcast(true);
          socket.setMulticastLoopback(true);
        } catch {
          // setBroadcast may be unavailable on restricted interfaces
        }
        socket.on("error", () => {});
        socket.on("message", (raw, rinfo) => {
          onMessage(raw, { address: rinfo.address, port: rinfo.port });
        });
        resolvePromise();
      };
      socket.once("error", onError);
      socket.once("listening", onListening);
      socket.bind(this.port);
    });
    this.socket = socket;
  }

  async send(message: Uint8Array, address: string, port: number): Promise<void> {
    const socket = this.socket;
    if (!socket) throw new LinkError("beacon_not_started", "broadcast transport has not been started");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.send(Buffer.from(message), port, address, (error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });
  }

  async stop(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    await new Promise<void>((resolvePromise) => {
      try {
        socket.close(() => resolvePromise());
      } catch {
        resolvePromise();
      }
    });
  }
}

export interface BroadcastBeaconDiscoveryOptions {
  transport?: BroadcastTransport;
  now?: () => number;
  interfaces?: () => LocalInterfaceInfo[];
  /** UDP port used for beacon queries/listener. */
  port?: number;
  /** TCP Link port advertised in announcements. */
  servicePort?: number;
  announcementTtlMs?: number;
  queryTimeoutMs?: number;
  broadcastAddresses?: string[];
}

/** Broadcast beacon browser/responder with an injectable UDP transport. */
export class BroadcastBeaconDiscovery {
  private readonly transport: BroadcastTransport;
  private readonly now: () => number;
  private readonly interfaces: () => LocalInterfaceInfo[];
  private readonly port: number;
  private readonly servicePort: number;
  private readonly announcementTtlMs: number;
  private readonly queryTimeoutMs: number;
  private readonly overrideAddresses?: string[];
  private readonly peersByKey = new Map<string, { peer: DiscoveredPeer; expiresAt: number }>();
  private advertisement: BeaconAdvertisement | null = null;
  private started = false;

  constructor(options: BroadcastBeaconDiscoveryOptions = {}) {
    this.port = options.port ?? LINK_UDP_BEACON_PORT;
    this.transport = options.transport ?? new UdpBroadcastTransport({ port: this.port });
    this.now = options.now ?? (() => Date.now());
    this.interfaces = options.interfaces ?? listLocalInterfaces;
    this.servicePort = options.servicePort ?? LINK_DEFAULT_PORT;
    this.announcementTtlMs = options.announcementTtlMs ?? 120_000;
    this.queryTimeoutMs = options.queryTimeoutMs ?? 600;
    this.overrideAddresses = options.broadcastAddresses;
  }

  get beaconPort(): number {
    return this.port;
  }

  broadcastAddresses(): string[] {
    if (this.overrideAddresses && this.overrideAddresses.length > 0) {
      const set = new Set(this.overrideAddresses);
      set.add(LIMITED_BROADCAST_ADDRESS);
      return [...set];
    }
    return computeBroadcastAddresses(this.interfaces());
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.transport.start((message, info) => {
      void this.handleMessage(message, info).catch(() => {});
    });
    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.advertisement = null;
    this.peersByKey.clear();
    await this.transport.stop();
  }

  async advertise(advertisement: BeaconAdvertisement): Promise<void> {
    if (!advertisement.id || !advertisement.name) {
      throw new LinkError("beacon_invalid", "beacon advertisement needs id and name");
    }
    if (hasControlChars(advertisement.id) || advertisement.id.length > 128) {
      throw new LinkError("beacon_invalid", "beacon advertisement id is invalid");
    }
    if (
      !Number.isInteger(advertisement.port) ||
      advertisement.port < 1 ||
      advertisement.port > 65535
    ) {
      throw new LinkError("beacon_invalid", "beacon advertisement port is invalid");
    }
    this.advertisement = {
      ...advertisement,
      name: sanitizeDisplayText(advertisement.name, 128) || "clopsie",
      ...(advertisement.fingerprint ? { fingerprint: normalizeFingerprint(advertisement.fingerprint) } : {}),
      protocolVersion: advertisement.protocolVersion ?? LINK_PROTOCOL_VERSION,
    };
    await this.start();
    const announce = encodeBeaconMessage({
      type: "announce",
      version: 1,
      id: this.advertisement.id,
      name: this.advertisement.name,
      port: this.advertisement.port,
      ...(this.advertisement.fingerprint ? { fingerprint: this.advertisement.fingerprint } : {}),
      protocolVersion: this.advertisement.protocolVersion,
    });
    let sent = 0;
    let lastError: unknown;
    for (const address of this.broadcastAddresses()) {
      try {
        await this.transport.send(announce, address, this.port);
        sent += 1;
      } catch (error) {
        lastError = error;
      }
    }
    if (sent === 0 && lastError) throw lastError;
  }

  async query(): Promise<number> {
    await this.start();
    const message = encodeBeaconMessage({ type: "query", version: 1 });
    const addresses = this.broadcastAddresses();
    let sent = 0;
    let lastError: unknown;
    for (const address of addresses) {
      try {
        await this.transport.send(message, address, this.port);
        sent += 1;
      } catch (error) {
        lastError = error;
      }
    }
    if (sent === 0) {
      if (lastError) throw lastError;
      throw new LinkError("beacon_send_failed", "no broadcast addresses were available");
    }
    return sent;
  }

  async discover(options: { timeoutMs?: number } = {}): Promise<DiscoveredPeer[]> {
    await this.query();
    const timeoutMs = options.timeoutMs ?? this.queryTimeoutMs;
    if (timeoutMs > 0) {
      await new Promise<void>((resolvePromise) => {
        setTimeout(resolvePromise, timeoutMs);
      });
    }
    return this.peers();
  }

  peers(): DiscoveredPeer[] {
    const now = this.now();
    const results: DiscoveredPeer[] = [];
    for (const [key, entry] of [...this.peersByKey]) {
      if (entry.expiresAt <= now) {
        this.peersByKey.delete(key);
        continue;
      }
      results.push({ ...entry.peer });
    }
    results.sort((left, right) => {
      const byId = (left.id ?? "").localeCompare(right.id ?? "");
      if (byId !== 0) return byId;
      const byHost = left.host.localeCompare(right.host);
      if (byHost !== 0) return byHost;
      return left.port - right.port;
    });
    return results;
  }

  private async handleMessage(message: Uint8Array, info: BroadcastTransportMessageInfo): Promise<void> {
    let decoded: BeaconMessage;
    try {
      decoded = decodeBeaconMessage(message);
    } catch {
      return;
    }
    if (decoded.type === "query") {
      if (!this.advertisement) return;
      const response = encodeBeaconMessage({
        type: "announce",
        version: 1,
        id: this.advertisement.id,
        name: this.advertisement.name,
        port: this.advertisement.port,
        ...(this.advertisement.fingerprint ? { fingerprint: this.advertisement.fingerprint } : {}),
        protocolVersion: this.advertisement.protocolVersion,
      });
      const replyPort = info.port > 0 ? info.port : this.port;
      try {
        await this.transport.send(response, info.address, replyPort);
      } catch {
        // ignore individual response failures
      }
      return;
    }
    const host = info.address;
    if (!host) return;
    const now = this.now();
    const peer: DiscoveredPeer = {
      transport: "lan",
      id: decoded.id,
      name: decoded.name,
      host,
      port: decoded.port,
      protocolVersion: decoded.protocolVersion ?? LINK_PROTOCOL_VERSION,
      lastSeenAt: now,
      source: "broadcast",
      hint: true,
      identityVerified: false,
    };
    if (decoded.fingerprint) peer.fingerprint = decoded.fingerprint;
    const key = `${decoded.id}\u0000${host}\u0000${decoded.port}`;
    this.peersByKey.set(key, { peer, expiresAt: now + this.announcementTtlMs });
  }
}

export function defaultBeaconServicePort(): number {
  return LINK_DEFAULT_PORT;
}
