/** High-level Clopsie Link node API for the Windows CLI and tests. */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { TLSSocket } from "node:tls";
import { AdbTunnelManager, NodeAdbRunner, probeAdb, type AdbRunner, type AdbTunnel } from "./adb.js";
import { withTimeout } from "./async.js";
import { loadOrCreateIdentity, type DeviceIdentity } from "./cert.js";
import { isUuidString } from "./control.js";
import { manualPeersFromSpecs, type DiscoveredPeer, type ManualPeerInput } from "./discovery.js";
import { ConnectionError, LinkError, PairingError } from "./errors.js";
import type { LinkFrame } from "./frames.js";
import { fingerprintMatches, normalizeFingerprint } from "./fingerprint.js";
import { measureThroughputMbps, StickyTransportSelector, TransportHealthTracker } from "./health.js";
import type { MdnsDiscoveryService } from "./mdns.js";
import { resolvePathWithin, validateBundleMemberName } from "./paths.js";
import { FilePairedPeerStore, PairingManager, type PairedPeerRecord, type PairingCode } from "./pairing.js";
import {
  LINK_DEFAULT_PORT,
  type LinkDevice,
  type OfferMessage,
  type PairRequestMessage,
  type TextMessage,
  type TransportCandidate,
  type TransportKind,
  type TransportPreference,
  type TransportSelection,
} from "./protocol.js";
import {
  exchangeHello,
  FrameStream,
  hashFileSha256,
  SyncSession,
  TransferLedger,
  type CancelEvent,
  type CompletedTransferEvent,
  type SendTransferResult,
} from "./sync.js";
import { connectTlsPinned, createLinkTlsServer, peerFingerprintOfSocket } from "./tls.js";

export const LINK_RECORDING_BUNDLE_FILES = [
  "recording.mp4",
  "recording.arec",
  "interactions.json",
  "capture.json",
] as const;

export type PeerTarget =
  | string
  | {
      id?: string;
      name?: string;
      host?: string;
      port?: number;
      serial?: string;
      fingerprint?: string;
    };

export interface LinkNodeCallbacks {
  onText?: (event: LinkTextEvent) => void;
  onTransfer?: (event: LinkTransferEvent) => void;
  onCancel?: (event: LinkCancelEvent) => void;
  onError?: (error: Error, context?: { peerId?: string; transport?: TransportKind }) => void;
  onPaired?: (peer: PairedPeerRecord) => void;
}

export interface LinkTextEvent {
  message: TextMessage;
  peerId?: string;
  transport?: TransportKind;
  direction: "incoming" | "outgoing";
}

export interface LinkTransferEvent extends CompletedTransferEvent {
  peerId?: string;
  transport?: TransportKind;
  direction: "incoming" | "outgoing";
}

export interface LinkCancelEvent extends CancelEvent {
  peerId?: string;
  transport?: TransportKind;
  direction: "incoming" | "outgoing";
}

export interface LinkNodeOptions {
  device: LinkDevice;
  stateDir?: string;
  destinationDir?: string;
  port?: number;
  identity?: DeviceIdentity;
  peerStore?: FilePairedPeerStore;
  pairingManager?: PairingManager;
  mdns?: MdnsDiscoveryService;
  adb?: { runner?: AdbRunner; devicePort?: number; enabled?: boolean };
  autoAccept?: boolean | ((offer: OfferMessage, remoteDevice?: LinkDevice) => boolean | Promise<boolean>);
  maxTransferBytes?: number;
  ledger?: TransferLedger;
  chunkSize?: number;
  controlTimeoutMs?: number;
  connectTimeoutMs?: number;
  pairingTimeoutMs?: number;
  callbacks?: LinkNodeCallbacks;
  onText?: (event: LinkTextEvent) => void;
  onTransfer?: (event: LinkTransferEvent) => void;
  onCancel?: (event: LinkCancelEvent) => void;
  onError?: (error: Error, context?: { peerId?: string; transport?: TransportKind }) => void;
  onPaired?: (peer: PairedPeerRecord) => void;
}

export interface LinkNodeResolvedOptions extends LinkNodeOptions {
  stateDir: string;
  destinationDir: string;
  identity: DeviceIdentity;
  peerStore: FilePairedPeerStore;
  pairingManager: PairingManager;
  ledger: TransferLedger;
}

export interface LinkListenOptions {
  host?: string;
  port?: number;
  mdns?: boolean;
}

export interface LinkListenHandle {
  host: string;
  port: number;
  close(): Promise<void>;
}

export interface PairWithPeerOptions {
  code: string;
  host?: string;
  port?: number;
  serial?: string;
  devicePort?: number;
  fingerprint?: string;
  timeoutMs?: number;
}

export interface DiscoverOptions {
  timeoutMs?: number;
  manual?: (string | ManualPeerInput)[];
  includeMdns?: boolean;
  includeAdb?: boolean;
}

export interface SendOptions {
  preference?: TransportPreference;
}

export interface SendFileOptions extends SendOptions {
  name?: string;
  transferId?: string;
  chunkSize?: number;
}

export interface SendBundleOptions extends SendOptions {
  bundleId?: string;
  files?: string[];
  extraFiles?: string[];
  chunkSize?: number;
}

export interface SendBundleResult {
  bundleId: string;
  directory: string;
  members: SendTransferResult[];
}

export interface PullOptions {
  preference?: TransportPreference;
  timeoutMs?: number;
  maxItems?: number;
}

export interface PullResult {
  peerId: string;
  texts: LinkTextEvent[];
  transfers: LinkTransferEvent[];
}

export interface LinkSelectionStatus {
  peerId: string;
  kind: TransportKind;
  reason: string;
  sticky: boolean;
}

export interface LinkStatus {
  device: LinkDevice;
  fingerprint: string;
  listening: { host: string; port: number } | null;
  pairedPeers: PairedPeerRecord[];
  chosenTransport: TransportKind | null;
  reason: string | null;
  lastSelection: LinkSelectionStatus | null;
  activeClientSessions: number;
  activeServerSessions: number;
  adbAvailable: boolean | null;
  adbError: string | null;
}

interface Endpoint {
  host: string;
  port: number;
  serial?: string;
}

interface SessionObserver {
  onText?: (event: LinkTextEvent) => void;
  onTransfer?: (event: LinkTransferEvent) => void;
}

interface ProbedConnection {
  kind: TransportKind;
  endpoint: Endpoint;
  session: SyncSession;
  stream: FrameStream;
  latencyMs: number;
  observers: Set<SessionObserver>;
}

interface ClientSessionHandle {
  peerId: string;
  kind: TransportKind;
  endpoint: Endpoint;
  selection: TransportSelection;
  session: SyncSession;
  stream: FrameStream;
  latencyMs: number;
  observers: Set<SessionObserver>;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new LinkError("unknown_error", String(value));
}

function isBenignClose(error: Error): boolean {
  return error instanceof LinkError && (error.code === "connection_closed" || error.code === "closed");
}

export function defaultLinkStateDir(): string {
  const fromEnv = process.env.CLOPSIE_LINK_STATE_DIR;
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv;
  return join(homedir(), ".clopsie", "link");
}

/**
 * Create a Link node, loading or generating the per-device TLS identity and
 * loading the paired-peer store from the state directory.
 */
export async function createLinkNode(options: LinkNodeOptions): Promise<LinkNode> {
  const stateDir = resolve(options.stateDir ?? defaultLinkStateDir());
  const destinationDir = resolve(options.destinationDir ?? join(homedir(), "Clopsie", "incoming"));
  const identity =
    options.identity ??
    (await loadOrCreateIdentity(stateDir, { commonName: `clopsie-${options.device.id.slice(0, 8)}` }));
  const peerStore = options.peerStore ?? new FilePairedPeerStore(join(stateDir, "peers.json"));
  await peerStore.load();
  const pairingManager = options.pairingManager ?? new PairingManager();
  const ledger = options.ledger ?? new TransferLedger();
  return new LinkNode({
    ...options,
    stateDir,
    destinationDir,
    identity,
    peerStore,
    pairingManager,
    ledger,
  });
}

export class LinkNode extends EventEmitter {
  readonly device: LinkDevice;
  readonly identity: DeviceIdentity;
  readonly fingerprint: string;
  readonly stateDir: string;
  readonly destinationDir: string;
  readonly peerStore: FilePairedPeerStore;
  pairingManager: PairingManager;
  readonly ledger: TransferLedger;
  readonly adbManager: AdbTunnelManager;
  private readonly adbRunner: AdbRunner;
  private readonly adbEnabled: boolean;
  private readonly mdns?: MdnsDiscoveryService;
  private readonly autoAccept: boolean | ((offer: OfferMessage, remoteDevice?: LinkDevice) => boolean | Promise<boolean>);
  private readonly maxTransferBytes?: number;
  private readonly chunkSize?: number;
  private readonly controlTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly pairingTimeoutMs: number;
  private readonly defaultPort: number;
  private readonly callbacks: LinkNodeCallbacks;
  private readonly sticky = new Map<string, ClientSessionHandle>();
  private readonly selectors = new Map<string, StickyTransportSelector>();
  private readonly lanCache = new Map<string, { host: string; port: number }>();
  private readonly adbCache = new Map<string, AdbTunnel>();
  private readonly activeSockets = new Set<TLSSocket>();
  private readonly serverSessions = new Map<SyncSession, { peerId?: string }>();
  private listenHandle: LinkListenHandle | null = null;
  private lastSelection: LinkSelectionStatus | null = null;
  private lastAdbAvailable: boolean | null = null;
  private lastAdbError: string | null = null;

  constructor(options: LinkNodeResolvedOptions) {
    super();
    this.device = { ...options.device };
    this.identity = options.identity;
    this.fingerprint = normalizeFingerprint(options.identity.fingerprint);
    this.stateDir = options.stateDir;
    this.destinationDir = options.destinationDir;
    this.peerStore = options.peerStore;
    this.pairingManager = options.pairingManager;
    this.ledger = options.ledger;
    this.mdns = options.mdns;
    this.adbRunner = options.adb?.runner ?? new NodeAdbRunner();
    this.adbEnabled = options.adb?.enabled !== false;
    this.adbManager = new AdbTunnelManager(this.adbRunner, options.adb?.devicePort ?? LINK_DEFAULT_PORT);
    this.autoAccept = options.autoAccept ?? true;
    this.maxTransferBytes = options.maxTransferBytes;
    this.chunkSize = options.chunkSize;
    this.controlTimeoutMs = options.controlTimeoutMs ?? 60_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    this.pairingTimeoutMs = options.pairingTimeoutMs ?? 15_000;
    this.defaultPort = options.port ?? LINK_DEFAULT_PORT;
    this.callbacks = {
      ...options.callbacks,
      ...(options.onText ? { onText: options.onText } : {}),
      ...(options.onTransfer ? { onTransfer: options.onTransfer } : {}),
      ...(options.onCancel ? { onCancel: options.onCancel } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      ...(options.onPaired ? { onPaired: options.onPaired } : {}),
    };
  }

  /** Generate a one-time pairing code for a host-side pairing session. */
  beginPairing(options: { ttlMs?: number; maxAttempts?: number; codeLength?: number } = {}): PairingCode & {
    fingerprint: string;
  } {
    if (options.ttlMs !== undefined || options.maxAttempts !== undefined || options.codeLength !== undefined) {
      const manager = new PairingManager({
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
        ...(options.codeLength !== undefined ? { codeLength: options.codeLength } : {}),
      });
      const code = manager.begin();
      this.pairingManager = manager;
      return { ...code, fingerprint: this.fingerprint };
    }
    const code = this.pairingManager.begin();
    return { ...code, fingerprint: this.fingerprint };
  }

  private dispatchText(event: LinkTextEvent): void {
    this.callbacks.onText?.(event);
    this.emit("text", event);
  }

  private dispatchTransfer(event: LinkTransferEvent): void {
    this.callbacks.onTransfer?.(event);
    this.emit("transfer", event);
  }

  private dispatchCancel(event: LinkCancelEvent): void {
    this.callbacks.onCancel?.(event);
    this.emit("cancel", event);
  }

  private dispatchPaired(peer: PairedPeerRecord): void {
    this.callbacks.onPaired?.(peer);
  }

  private dispatchError(error: Error, context: { peerId?: string; transport?: TransportKind }): void {
    if (isBenignClose(error)) return;
    this.callbacks.onError?.(error, context);
    this.emit("linkError", error, context);
  }

  private selectorFor(peerId: string): StickyTransportSelector {
    let selector = this.selectors.get(peerId);
    if (!selector) {
      selector = new StickyTransportSelector(new TransportHealthTracker());
      this.selectors.set(peerId, selector);
    }
    return selector;
  }

  private cacheLanPeer(peer: DiscoveredPeer): void {
    if (peer.transport !== "lan") return;
    if (!peer.host || !peer.port) return;
    const entry = { host: peer.host, port: peer.port };
    if (peer.id) this.lanCache.set(`id:${peer.id.toLowerCase()}`, entry);
    if (peer.name) this.lanCache.set(`name:${peer.name.toLowerCase()}`, entry);
  }

  async discover(options: DiscoverOptions = {}): Promise<DiscoveredPeer[]> {
    const peers: DiscoveredPeer[] = [];
    if (this.mdns && options.includeMdns !== false) {
      try {
        const found = await this.mdns.discover({ timeoutMs: options.timeoutMs ?? 1500 });
        for (const peer of found) {
          peers.push(peer);
          this.cacheLanPeer(peer);
        }
      } catch (error) {
        this.dispatchError(toError(error), {});
      }
    }
    if (options.manual && options.manual.length > 0) {
      for (const peer of manualPeersFromSpecs(options.manual)) {
        peers.push(peer);
        this.cacheLanPeer(peer);
      }
    }
    if (options.includeAdb !== false && this.adbEnabled) {
      const probe = await probeAdb(this.adbRunner);
      this.lastAdbAvailable = probe.adbAvailable;
      if (probe.adbAvailable) {
        this.lastAdbError = null;
        for (const device of probe.devices) {
          if (!device.authorized) continue;
          try {
            let tunnel = this.adbCache.get(device.serial);
            if (!tunnel) {
              tunnel = await this.adbManager.allocateForward(device.serial);
              this.adbCache.set(device.serial, tunnel);
            }
            const peer: DiscoveredPeer = {
              transport: "adb",
              serial: device.serial,
              host: "127.0.0.1",
              port: tunnel.allocatedPort,
              lastSeenAt: Date.now(),
            };
            if (device.model) peer.name = device.model;
            peers.push(peer);
          } catch (error) {
            this.dispatchError(toError(error), { transport: "adb" });
          }
        }
      } else {
        this.lastAdbError = probe.error ?? "adb not available";
      }
    }
    return peers;
  }

  async listen(options: LinkListenOptions = {}): Promise<LinkListenHandle> {
    if (this.listenHandle) throw new LinkError("already_listening", "Link node is already listening");
    const host = options.host ?? "0.0.0.0";
    const port = options.port ?? this.defaultPort;
    const server = createLinkTlsServer(this.identity, (socket) => {
      void this.handleServerConnection(socket);
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        rejectPromise(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolvePromise();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    let advertised = false;
    if (this.mdns && options.mdns !== false) {
      try {
        await this.mdns.advertise({
          id: this.device.id,
          name: this.device.name,
          port: actualPort,
          fingerprint: this.fingerprint,
        });
        advertised = true;
      } catch (error) {
        this.dispatchError(toError(error), {});
      }
    }
    let closed = false;
    const handle: LinkListenHandle = {
      host,
      port: actualPort,
      close: async () => {
        if (closed) return;
        closed = true;
        if (this.listenHandle === handle) this.listenHandle = null;
        const closePromise = new Promise<void>((resolvePromise) => {
          server.close(() => resolvePromise());
        });
        for (const session of [...this.serverSessions.keys()]) {
          await session.close().catch(() => {});
        }
        this.serverSessions.clear();
        for (const socket of [...this.activeSockets]) {
          try {
            socket.destroy();
          } catch {
            // ignore destroy races
          }
        }
        this.activeSockets.clear();
        await closePromise;
        if (advertised) {
          advertised = false;
          try {
            await this.mdns?.stop();
          } catch {
            // ignore mDNS shutdown errors
          }
        }
      },
    };
    this.listenHandle = handle;
    this.emit("listening", { host, port: actualPort });
    return handle;
  }

  private scheduleDestroy(socket: TLSSocket): void {
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }, 2000);
    timer.unref?.();
  }

  private async handleServerConnection(socket: TLSSocket): Promise<void> {
    this.activeSockets.add(socket);
    socket.on("close", () => this.activeSockets.delete(socket));
    let stream: FrameStream | null = null;
    try {
      stream = new FrameStream(socket, socket);
      const hello = await exchangeHello(stream, this.device, { timeoutMs: this.connectTimeoutMs });
      const peerFingerprint = normalizeFingerprint(peerFingerprintOfSocket(socket));
      const record = this.peerStore.findByFingerprint(peerFingerprint);
      if (record) {
        if (hello.device.id !== record.device.id) {
          await stream
            .sendControl({
              type: "error",
              code: "device_mismatch",
              message: "hello device does not match paired certificate",
            })
            .catch(() => {});
          await stream.end();
          this.scheduleDestroy(socket);
          return;
        }
        void this.peerStore.update(record.device.id, { lastSeenAt: Date.now() }).catch(() => {});
        const session = this.createServerSyncSession(stream, record);
        this.serverSessions.set(session, { peerId: record.device.id });
        session.start();
        this.emit("session", { peerId: record.device.id, direction: "incoming" });
        return;
      }

      let frame: LinkFrame;
      try {
        frame = await withTimeout(
          stream.nextFrame(),
          this.pairingTimeoutMs,
          "timed out waiting for pairing request",
        );
      } catch {
        stream.close();
        return;
      }
      if (frame.kind !== "J" || frame.message.type !== "pair.request") {
        await stream
          .sendControl({ type: "error", code: "unpaired", message: "pairing required before Link data" })
          .catch(() => {});
        await stream.end();
        this.scheduleDestroy(socket);
        return;
      }
      const request = frame.message as PairRequestMessage;
      if (!fingerprintMatches(request.fingerprint, peerFingerprint)) {
        await stream
          .sendControl({
            type: "pair.reject",
            device: this.device,
            fingerprint: this.fingerprint,
            reason: "client certificate fingerprint mismatch",
          })
          .catch(() => {});
        await stream.end();
        this.scheduleDestroy(socket);
        return;
      }
      const result = this.pairingManager.verify(request.code, request.device, peerFingerprint);
      if (!result.ok) {
        await stream
          .sendControl({
            type: "pair.reject",
            device: this.device,
            fingerprint: this.fingerprint,
            reason: result.reason,
          })
          .catch(() => {});
        await stream.end();
        this.scheduleDestroy(socket);
        return;
      }
      const stored = await this.peerStore.add({
        device: result.device,
        fingerprint: result.fingerprint,
        pairedAt: Date.now(),
        lastSeenAt: Date.now(),
      });
      this.emit("paired", stored);
      this.dispatchPaired(stored);
      await stream.sendControl({
        type: "pair.accept",
        device: this.device,
        fingerprint: this.fingerprint,
      });
      await stream.end();
      this.scheduleDestroy(socket);
    } catch (error) {
      if (stream) stream.close();
      else socket.destroy();
      this.dispatchError(toError(error), {});
    }
  }

  async pairWithPeer(options: PairWithPeerOptions): Promise<PairedPeerRecord> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    if (typeof options.code !== "string" || options.code.length === 0) {
      throw new PairingError("invalid_code", "a pairing code is required");
    }
    let tunnel: AdbTunnel | null = null;
    try {
      let host = options.host;
      let port = options.port;
      if (!host || !port) {
        if (!options.serial) {
          throw new PairingError("invalid_endpoint", "provide host and port or an ADB serial");
        }
        tunnel = await this.adbManager.allocateForward(
          options.serial,
          options.devicePort ?? this.adbManager.devicePort,
        );
        host = "127.0.0.1";
        port = tunnel.allocatedPort;
      }
      const { socket, peerFingerprint } = await connectTlsPinned({
        host,
        port,
        identity: this.identity,
        expectedFingerprint: options.fingerprint,
        timeoutMs,
      });
      const stream = new FrameStream(socket, socket);
      try {
        const hello = await exchangeHello(stream, this.device, { timeoutMs });
        await stream.sendControl({
          type: "pair.request",
          code: options.code,
          device: this.device,
          fingerprint: this.fingerprint,
        });
        const frame = await withTimeout(stream.nextFrame(), timeoutMs, "timed out waiting for pairing response");
        if (frame.kind !== "J") throw new PairingError("pair_protocol_error", "expected a JSON pairing response");
        if (frame.message.type === "pair.reject") {
          throw new PairingError("pair_rejected", frame.message.reason ?? "pairing rejected by host");
        }
        if (frame.message.type !== "pair.accept") {
          throw new PairingError("pair_protocol_error", `unexpected pairing response ${frame.message.type}`);
        }
        const accept = frame.message;
        if (!fingerprintMatches(accept.fingerprint, peerFingerprint)) {
          throw new PairingError(
            "fingerprint_mismatch",
            "pair.accept fingerprint does not match the host TLS certificate",
          );
        }
        if (accept.device.id !== hello.device.id) {
          throw new PairingError("device_mismatch", "pair.accept device does not match the host hello");
        }
        const record: PairedPeerRecord = {
          device: { ...accept.device },
          fingerprint: normalizeFingerprint(peerFingerprint),
          pairedAt: Date.now(),
          lastSeenAt: Date.now(),
        };
        if (tunnel && options.serial) {
          record.adbSerial = options.serial;
        } else if (options.host && options.port) {
          record.lastLan = { host: options.host, port: options.port };
        }
        const stored = await this.peerStore.add(record);
        this.emit("paired", stored);
        this.dispatchPaired(stored);
        await stream.end();
        await new Promise<void>((resolvePromise) => {
          if (socket.destroyed) {
            resolvePromise();
            return;
          }
          const timer = setTimeout(() => {
            socket.destroy();
            resolvePromise();
          }, 500);
          socket.once("close", () => {
            clearTimeout(timer);
            resolvePromise();
          });
        });
        return stored;
      } finally {
        stream.close();
      }
    } finally {
      if (tunnel) await this.adbManager.release(tunnel).catch(() => {});
    }
  }

  private resolvePeerRecord(target: PeerTarget): PairedPeerRecord {
    if (typeof target === "string") {
      const record = this.peerStore.get(target) ?? this.peerStore.findByName(target);
      if (!record) throw new PairingError("not_paired", `no paired peer matches ${target}`);
      return record;
    }
    if (target.id) {
      const record = this.peerStore.get(target.id);
      if (record) return record;
    }
    if (target.name) {
      const record = this.peerStore.findByName(target.name);
      if (record) return record;
    }
    if (target.fingerprint) {
      const record = this.peerStore.findByFingerprint(target.fingerprint);
      if (record) return record;
    }
    throw new PairingError("not_paired", "target peer is not paired");
  }

  private async buildEndpoints(
    record: PairedPeerRecord,
    target: PeerTarget,
    preference: TransportPreference,
    avoid: Set<TransportKind>,
  ): Promise<Map<TransportKind, Endpoint[]>> {
    const spec: { id?: string; name?: string; host?: string; port?: number; serial?: string; fingerprint?: string } =
      typeof target === "string" ? {} : target;
    const kinds: TransportKind[] = preference === "auto" ? ["adb", "lan"] : [preference];
    const result = new Map<TransportKind, Endpoint[]>();

    if (kinds.includes("lan") && !avoid.has("lan")) {
      const endpoints: Endpoint[] = [];
      const seen = new Set<string>();
      const add = (host?: string, port?: number) => {
        if (!host || !port || !Number.isInteger(port) || port < 1 || port > 65535) return;
        const key = `${host}:${port}`;
        if (seen.has(key)) return;
        seen.add(key);
        endpoints.push({ host, port });
      };
      if (spec.host && spec.port) add(spec.host, spec.port);
      if (record.lastLan) add(record.lastLan.host, record.lastLan.port);
      const cached =
        this.lanCache.get(`id:${record.device.id.toLowerCase()}`) ??
        this.lanCache.get(`name:${record.device.name.toLowerCase()}`);
      if (cached) add(cached.host, cached.port);
      result.set("lan", endpoints);
    }

    if (kinds.includes("adb") && !avoid.has("adb")) {
      const explicitSerial = spec.serial ?? record.adbSerial;
      if (explicitSerial || this.adbEnabled) {
        const endpoints: Endpoint[] = [];
        let serials: string[] = [];
        if (explicitSerial) {
          serials = [explicitSerial];
        } else {
          const probe = await probeAdb(this.adbRunner);
          this.lastAdbAvailable = probe.adbAvailable;
          if (probe.adbAvailable) {
            this.lastAdbError = null;
            serials = probe.devices.filter((device) => device.authorized).map((device) => device.serial);
          } else {
            this.lastAdbError = probe.error ?? "adb not available";
          }
        }
        for (const serial of serials) {
          try {
            let tunnel = this.adbCache.get(serial);
            if (!tunnel) {
              tunnel = await this.adbManager.allocateForward(serial);
              this.adbCache.set(serial, tunnel);
            }
            endpoints.push({ host: "127.0.0.1", port: tunnel.allocatedPort, serial });
          } catch (error) {
            this.lastAdbError = toError(error).message;
          }
        }
        result.set("adb", endpoints);
      }
    }
    return result;
  }

  private createClientSyncSession(
    stream: FrameStream,
    record: PairedPeerRecord,
    kind: TransportKind,
    observers: Set<SessionObserver>,
  ): SyncSession {
    const peerId = record.device.id;
    return new SyncSession(stream, {
      destinationDir: this.destinationDir,
      remoteDevice: record.device,
      autoAccept: this.autoAccept,
      ...(this.maxTransferBytes !== undefined ? { maxTransferBytes: this.maxTransferBytes } : {}),
      ledger: this.ledger,
      ...(this.chunkSize !== undefined ? { chunkSize: this.chunkSize } : {}),
      controlTimeoutMs: this.controlTimeoutMs,
      onText: (message) => {
        const event: LinkTextEvent = { message, peerId, transport: kind, direction: "outgoing" };
        this.dispatchText(event);
        for (const observer of observers) observer.onText?.(event);
      },
      onTransfer: (completed) => {
        const event: LinkTransferEvent = {
          ...completed,
          peerId,
          transport: kind,
          direction: "outgoing",
        };
        this.dispatchTransfer(event);
        for (const observer of observers) observer.onTransfer?.(event);
      },
      onCancel: (cancel) => {
        this.dispatchCancel({ ...cancel, peerId, transport: kind, direction: "outgoing" });
      },
      onError: (error) => this.dispatchError(error, { peerId, transport: kind }),
    });
  }

  private createServerSyncSession(stream: FrameStream, record: PairedPeerRecord): SyncSession {
    const peerId = record.device.id;
    return new SyncSession(stream, {
      destinationDir: this.destinationDir,
      remoteDevice: record.device,
      autoAccept: this.autoAccept,
      ...(this.maxTransferBytes !== undefined ? { maxTransferBytes: this.maxTransferBytes } : {}),
      ledger: this.ledger,
      ...(this.chunkSize !== undefined ? { chunkSize: this.chunkSize } : {}),
      controlTimeoutMs: this.controlTimeoutMs,
      onText: (message) => {
        this.dispatchText({ message, peerId, direction: "incoming" });
      },
      onTransfer: (completed) => {
        this.dispatchTransfer({ ...completed, peerId, direction: "incoming" });
      },
      onCancel: (cancel) => {
        this.dispatchCancel({ ...cancel, peerId, direction: "incoming" });
      },
      onError: (error) => this.dispatchError(error, { peerId }),
    });
  }

  private async probeEndpoint(
    endpoint: Endpoint,
    kind: TransportKind,
    record: PairedPeerRecord,
  ): Promise<ProbedConnection> {
    const { socket } = await connectTlsPinned({
      host: endpoint.host,
      port: endpoint.port,
      identity: this.identity,
      pinnedFingerprint: record.fingerprint,
      timeoutMs: this.connectTimeoutMs,
    });
    const stream = new FrameStream(socket, socket);
    let session: SyncSession | null = null;
    try {
      const hello = await exchangeHello(stream, this.device, { timeoutMs: this.connectTimeoutMs });
      if (hello.device.id !== record.device.id) {
        throw new PairingError(
          "device_mismatch",
          `peer at ${endpoint.host}:${endpoint.port} is ${hello.device.id}, expected ${record.device.id}`,
        );
      }
      const observers = new Set<SessionObserver>();
      session = this.createClientSyncSession(stream, record, kind, observers);
      session.start();
      const ping = await session.ping(Math.min(5000, Math.max(1000, this.connectTimeoutMs)));
      return {
        kind,
        endpoint,
        session,
        stream,
        latencyMs: ping.rttMs,
        observers,
      };
    } catch (error) {
      if (session) await session.close().catch(() => {});
      stream.close();
      throw toError(error);
    }
  }

  private async openStickySession(
    record: PairedPeerRecord,
    target: PeerTarget,
    payloadBytes: number,
    preference: TransportPreference,
    avoid: Set<TransportKind>,
  ): Promise<ClientSessionHandle> {
    const peerId = record.device.id;
    const selector = this.selectorFor(peerId);
    const existing = this.sticky.get(peerId);
    if (existing) {
      if (existing.session.isClosed) {
        this.sticky.delete(peerId);
        selector.clearSticky();
      } else if ((preference === "auto" || preference === existing.kind) && !avoid.has(existing.kind)) {
        this.lastSelection = {
          peerId,
          kind: existing.kind,
          reason: `sticky ${existing.selection.reason}`,
          sticky: true,
        };
        return existing;
      } else {
        this.sticky.delete(peerId);
        await existing.session.close().catch(() => {});
        if (avoid.has(existing.kind) || (preference !== "auto" && preference !== existing.kind)) {
          selector.clearSticky();
        }
      }
    }

    const endpointsByKind = await this.buildEndpoints(record, target, preference, avoid);
    const kindsToProbe: TransportKind[] = preference === "auto" ? ["adb", "lan"] : [preference];
    const live = new Map<TransportKind, ProbedConnection>();
    const probeErrors: Error[] = [];
    for (const kind of kindsToProbe) {
      if (avoid.has(kind)) continue;
      const endpoints = endpointsByKind.get(kind) ?? [];
      let connected: ProbedConnection | null = null;
      for (const endpoint of endpoints) {
        try {
          connected = await this.probeEndpoint(endpoint, kind, record);
          break;
        } catch (error) {
          probeErrors.push(toError(error));
        }
      }
      if (connected) {
        live.set(kind, connected);
      } else if (endpoints.length > 0) {
        selector.markFailure(kind);
      }
    }

    const candidates: TransportCandidate[] = [];
    for (const kind of ["adb", "lan"] as TransportKind[]) {
      const connection = live.get(kind);
      const candidate: TransportCandidate = {
        kind,
        available: connection !== undefined,
        recentFailures: selector.health.recentFailures(kind),
      };
      if (connection) {
        candidate.latencyMs = connection.latencyMs;
        const throughput = selector.health.lastMetrics(kind).throughputMbps;
        if (throughput !== undefined) candidate.throughputMbps = throughput;
      }
      candidates.push(candidate);
    }
    const selection = selector.choose(candidates, payloadBytes, preference);
    if (!selection) {
      for (const connection of live.values()) await connection.session.close().catch(() => {});
      if (probeErrors.length > 0) throw probeErrors[probeErrors.length - 1];
      throw new LinkError("transport_unavailable", `requested transport ${preference} is not available`);
    }
    const chosen = live.get(selection.kind);
    if (!chosen) {
      for (const connection of live.values()) await connection.session.close().catch(() => {});
      throw new LinkError("transport_unavailable", `no ${selection.kind} transport connection is available`);
    }
    for (const [kind, connection] of live) {
      if (kind !== selection.kind) await connection.session.close().catch(() => {});
    }
    selector.markSuccess(selection.kind, { latencyMs: chosen.latencyMs });
    const handle: ClientSessionHandle = {
      peerId,
      kind: selection.kind,
      endpoint: chosen.endpoint,
      selection,
      session: chosen.session,
      stream: chosen.stream,
      latencyMs: chosen.latencyMs,
      observers: chosen.observers,
    };
    this.sticky.set(peerId, handle);
    this.lastSelection = {
      peerId,
      kind: selection.kind,
      reason: selection.reason,
      sticky: false,
    };
    return handle;
  }

  private markThroughput(handle: ClientSessionHandle, bytes: number, elapsedMs: number): void {
    const throughputMbps = measureThroughputMbps(bytes, elapsedMs);
    if (throughputMbps > 0) {
      this.selectorFor(handle.peerId).markSuccess(handle.kind, { throughputMbps });
    }
  }

  private async withFailover<T>(
    target: PeerTarget,
    payloadBytes: number,
    preference: TransportPreference,
    operation: (handle: ClientSessionHandle) => Promise<T>,
  ): Promise<T> {
    const record = this.resolvePeerRecord(target);
    const avoid = new Set<TransportKind>();
    let lastError: Error | null = null;
    const maxAttempts = preference === "auto" ? 3 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let handle: ClientSessionHandle;
      try {
        handle = await this.openStickySession(record, target, payloadBytes, preference, avoid);
      } catch (error) {
        lastError = toError(error);
        break;
      }
      try {
        return await operation(handle);
      } catch (error) {
        lastError = toError(error);
        this.sticky.delete(record.device.id);
        await handle.session.close().catch(() => {});
        this.selectorFor(record.device.id).markFailure(handle.kind);
        avoid.add(handle.kind);
        if (preference !== "auto") break;
      }
    }
    throw lastError ?? new LinkError("transport_unavailable", "no transport available for peer");
  }

  async sendText(target: PeerTarget, body: string, options: SendOptions = {}): Promise<TextMessage> {
    const preference = options.preference ?? "auto";
    return this.withFailover(target, Buffer.byteLength(body, "utf8"), preference, (handle) =>
      handle.session.sendText(body),
    );
  }

  async sendFile(target: PeerTarget, filePath: string, options: SendFileOptions = {}): Promise<SendTransferResult> {
    const source = resolve(filePath);
    const info = await stat(source);
    if (!info.isFile()) throw new LinkError("invalid_source", `not a regular file: ${filePath}`);
    const sha256 = await hashFileSha256(source);
    const name = options.name ?? basename(source);
    const transferId = options.transferId ?? randomUUID();
    const preference = options.preference ?? "auto";
    return this.withFailover(target, info.size, preference, async (handle) => {
      const started = Date.now();
      const result = await handle.session.sendFile({
        transferId,
        path: source,
        name,
        sha256,
        kind: "file",
        ...(options.chunkSize !== undefined ? { chunkSize: options.chunkSize } : {}),
      });
      const elapsed = Math.max(1, Date.now() - started);
      if (result.bytesSent > 0) this.markThroughput(handle, result.bytesSent, elapsed);
      return result;
    });
  }

  async sendBundle(
    target: PeerTarget,
    directoryPath: string,
    options: SendBundleOptions = {},
  ): Promise<SendBundleResult> {
    const directory = resolve(directoryPath);
    const explicit = options.files !== undefined || options.extraFiles !== undefined;
    const requested = [
      ...(options.files ?? [...LINK_RECORDING_BUNDLE_FILES]),
      ...(options.extraFiles ?? []),
    ];
    const seen = new Set<string>();
    const members: { name: string; path: string; size: number; sha256: string }[] = [];
    for (const raw of requested) {
      const normalized = validateBundleMemberName(raw);
      if (seen.has(normalized)) continue;
      const absolute = await resolvePathWithin(directory, normalized);
      let info: Awaited<ReturnType<typeof stat>>;
      try {
        info = await stat(absolute);
      } catch (error) {
        if (!explicit && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new LinkError("missing_bundle_member", `bundle member not found: ${raw}`);
      }
      if (!info.isFile()) throw new LinkError("invalid_bundle_member", `bundle member is not a file: ${raw}`);
      seen.add(normalized);
      members.push({
        name: normalized,
        path: absolute,
        size: info.size,
        sha256: await hashFileSha256(absolute),
      });
    }
    if (members.length === 0) throw new LinkError("empty_bundle", `no bundle members found in ${directory}`);
    const bundleId = options.bundleId ?? randomUUID();
    if (!isUuidString(bundleId)) throw new LinkError("invalid_bundle_id", "bundleId must be a UUID string");
    const preference = options.preference ?? "auto";
    const results: SendTransferResult[] = [];
    for (const member of members) {
      const transferId = randomUUID();
      const result = await this.withFailover(target, member.size, preference, async (handle) => {
        const started = Date.now();
        const sent = await handle.session.sendFile({
          transferId,
          path: member.path,
          name: member.name,
          sha256: member.sha256,
          kind: "bundle-member",
          bundleId,
          ...(options.chunkSize !== undefined ? { chunkSize: options.chunkSize } : {}),
        });
        const elapsed = Math.max(1, Date.now() - started);
        if (sent.bytesSent > 0) this.markThroughput(handle, sent.bytesSent, elapsed);
        return sent;
      });
      results.push(result);
    }
    return { bundleId, directory, members: results };
  }

  /**
   * Pull receives offers pushed by the paired peer during the timeout window.
   * Protocol v1 has no pull-request control message, so the peer must initiate
   * offers (for example Android pushing new recordings); manual host:port
   * fallback and text/transfer collection are handled by the same session.
   */
  async pull(target: PeerTarget, options: PullOptions = {}): Promise<PullResult> {
    const record = this.resolvePeerRecord(target);
    const handle = await this.openStickySession(
      record,
      target,
      512,
      options.preference ?? "auto",
      new Set<TransportKind>(),
    );
    const texts: LinkTextEvent[] = [];
    const transfers: LinkTransferEvent[] = [];
    const timeoutMs = options.timeoutMs ?? 5000;
    const maxItems = options.maxItems;
    return new Promise<PullResult>((resolvePromise) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        handle.observers.delete(observer);
        resolvePromise({ peerId: record.device.id, texts, transfers });
      };
      const observer: SessionObserver = {
        onText: (event) => {
          texts.push(event);
          if (maxItems !== undefined && texts.length + transfers.length >= maxItems) finish();
        },
        onTransfer: (event) => {
          transfers.push(event);
          if (maxItems !== undefined && texts.length + transfers.length >= maxItems) finish();
        },
      };
      handle.observers.add(observer);
      timer = setTimeout(finish, timeoutMs);
      if (maxItems !== undefined && maxItems <= 0) finish();
    });
  }

  status(): LinkStatus {
    for (const [peerId, handle] of [...this.sticky]) {
      if (handle.session.isClosed) {
        this.sticky.delete(peerId);
        this.selectorFor(peerId).clearSticky();
      }
    }
    for (const session of [...this.serverSessions.keys()]) {
      if (session.isClosed) this.serverSessions.delete(session);
    }
    const last = this.lastSelection;
    return {
      device: { ...this.device },
      fingerprint: this.fingerprint,
      listening: this.listenHandle ? { host: this.listenHandle.host, port: this.listenHandle.port } : null,
      pairedPeers: this.peerStore.list(),
      chosenTransport: last?.kind ?? null,
      reason: last?.reason ?? null,
      lastSelection: last ? { ...last } : null,
      activeClientSessions: this.sticky.size,
      activeServerSessions: this.serverSessions.size,
      adbAvailable: this.lastAdbAvailable,
      adbError: this.lastAdbError,
    };
  }

  async revokePeer(identifier: string): Promise<boolean> {
    const record = this.peerStore.get(identifier) ?? this.peerStore.findByFingerprint(identifier);
    if (record) {
      const existing = this.sticky.get(record.device.id);
      if (existing) {
        this.sticky.delete(record.device.id);
        this.selectorFor(record.device.id).clearSticky();
        await existing.session.close().catch(() => {});
      }
      for (const [session, meta] of [...this.serverSessions]) {
        if (meta.peerId === record.device.id) {
          await session.close().catch(() => {});
          this.serverSessions.delete(session);
        }
      }
    }
    return this.peerStore.remove(record?.device.id ?? identifier);
  }

  async close(): Promise<void> {
    if (this.listenHandle) await this.listenHandle.close().catch(() => {});
    for (const handle of [...this.sticky.values()]) {
      await handle.session.close().catch(() => {});
    }
    this.sticky.clear();
    for (const session of [...this.serverSessions.keys()]) {
      await session.close().catch(() => {});
    }
    this.serverSessions.clear();
    for (const socket of [...this.activeSockets]) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    try {
      await this.mdns?.stop();
    } catch {
      // ignore mDNS shutdown errors
    }
    try {
      await this.adbManager.releaseAll();
    } catch (error) {
      this.dispatchError(toError(error), {});
    }
    this.adbCache.clear();
  }
}
