/** High-level Clopsie Link node API for the Windows CLI and tests. */

import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { TLSSocket } from "node:tls";
import { AdbTunnelManager, NodeAdbRunner, probeAdb, type AdbRunner, type AdbTunnel } from "./adb.js";
import { withTimeout } from "./async.js";
import {
  BroadcastBeaconDiscovery,
  type BroadcastTransport,
} from "./beacon.js";
import { loadOrCreateIdentity, type DeviceIdentity } from "./cert.js";
import { isUuidString } from "./control.js";
import {
  diagnoseDiscovery,
  inspectWindowsFirewall,
  type DiagnosticCommandRunner,
  type WindowsFirewallInspection,
} from "./diagnostics.js";
import {
  manualPeersFromSpecs,
  parseManualEndpoint,
  type DiscoveredPeer,
  type DiscoverySource,
  type LocalInterfaceInfo,
  type ManualPeerInput,
} from "./discovery.js";
import { ConnectionError, LinkError, PairingError } from "./errors.js";
import type { LinkFrame } from "./frames.js";
import { fingerprintMatches, isValidFingerprint, normalizeFingerprint } from "./fingerprint.js";
import { measureThroughputMbps, StickyTransportSelector, TransportHealthTracker } from "./health.js";
import {
  mergeAndOrderPeers,
  type DiscoveryDiagnostic,
  type DiscoveryReport,
  type DiscoverySourceResult,
} from "./ladder.js";
import type { MdnsDiscoveryService } from "./mdns.js";
import { listLocalInterfaces, normalizeRemoteAddress } from "./network.js";
import { resolvePathWithin, validateBundleMemberName } from "./paths.js";
import {
  FilePairedPeerStore,
  PairingManager,
  type PairedPeerEndpoint,
  type PairedPeerRecord,
  type PairingCode,
} from "./pairing.js";
import {
  LINK_ADB_REVERSE_PORT,
  LINK_DEFAULT_PORT,
  type LinkDevice,
  type OfferMessage,
  type PairConfirmMessage,
  type PairRequestMessage,
  type PairSpake2Message,
  type PairSpake2ReplyMessage,
  type PairingPasswordKind,
  type TextMessage,
  type TransportCandidate,
  type TransportKind,
  type TransportPreference,
  type TransportSelection,
} from "./protocol.js";
import {
  createPairingSecret,
  encodePairingQr,
  parsePairingQr,
  type PairingQrPayload,
} from "./qr.js";
import { Spake2Session } from "./spake2.js";
import {
  exchangeHello,
  FrameStream,
  hashFileSha256,
  LINK_DEFAULT_MAX_PENDING_OFFERS,
  LINK_DEFAULT_MAX_TRANSFER_BYTES,
  SyncSession,
  TransferLedger,
  type CancelEvent,
  type CompletedTransferEvent,
  type SendTransferResult,
} from "./sync.js";
import {
  SubnetSweepDiscovery,
  type SubnetSweepOptions,
} from "./sweep.js";
import {
  NodeTailscaleRunner,
  TailscaleDiscovery,
  resolveTailscaleName,
  type TailscaleRunner,
} from "./tailscale.js";
import { connectTlsPinned, createLinkTlsServer, peerFingerprintOfSocket } from "./tls.js";

export const LINK_RECORDING_BUNDLE_FILES = [
  "recording.mp4",
  "recording.arec",
  "interactions.json",
  "capture.json",
] as const;

/**
 * Default pairing windows (#40).
 *
 * `LINK_PAIRING_TIMEOUT_MS` is the pre-existing 15 s budget. When an
 * interactive `confirmSas` is configured on a side and no explicit timeout
 * was given, that side's post-confirm wait rises to
 * `LINK_INTERACTIVE_PAIRING_TIMEOUT_MS` (120 s) so a human can compare the
 * six-digit SAS (including with assistive tech) without racing the peer.
 * An explicit `pairingTimeoutMs` / `timeoutMs` always wins for the whole
 * pairing attempt; `expectedSas`-only (non-interactive) pairing keeps 15 s.
 *
 * Security: the longer window only bounds how long a half-open pairing
 * attempt may sit awaiting a human. Pairing still requires the single-use
 * invite (PairingManager TTL/attempt budget) and SAS confirmation before
 * either side persists, and expiry declines unconfirmed attempts exactly as
 * before (host confirm-wait timeout still routes through
 * `failSpake2Attempt`). Budgets are split so the stretch applies only to the
 * wait that spans the peer's confirmation prompt: pre-confirm network waits
 * (connect, hello, SPAKE2 exchange, host's first-frame wait) keep the base
 * budget, so a silent or stalled peer still fails at 15 s (or the explicit
 * value) instead of holding a socket for two minutes.
 */
export const LINK_PAIRING_TIMEOUT_MS = 15_000;
export const LINK_INTERACTIVE_PAIRING_TIMEOUT_MS = 120_000;

export interface PairingTimeoutBudgets {
  /** Pre-confirm network waits (connect, hello, SPAKE2 round-trips). */
  networkMs: number;
  /**
   * Wait spanning the peer's interactive SAS confirmation: host waiting for
   * `pair.confirm`, client waiting for `pair.accept`.
   */
  postConfirmMs: number;
}

export function resolvePairingTimeouts(options: {
  explicitTimeoutMs?: number;
  interactive?: boolean;
}): PairingTimeoutBudgets {
  if (options.explicitTimeoutMs !== undefined) {
    return { networkMs: options.explicitTimeoutMs, postConfirmMs: options.explicitTimeoutMs };
  }
  return {
    networkMs: LINK_PAIRING_TIMEOUT_MS,
    postConfirmMs: options.interactive ? LINK_INTERACTIVE_PAIRING_TIMEOUT_MS : LINK_PAIRING_TIMEOUT_MS,
  };
}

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

export interface LinkPairingSasEvent {
  sas: string;
  peerId?: string;
  fingerprint?: string;
}

export interface LinkNodeCallbacks {
  onText?: (event: LinkTextEvent) => void;
  onTransfer?: (event: LinkTransferEvent) => void;
  onCancel?: (event: LinkCancelEvent) => void;
  onError?: (error: Error, context?: { peerId?: string; transport?: TransportKind }) => void;
  onPaired?: (peer: PairedPeerRecord) => void;
  onPairingSas?: (event: LinkPairingSasEvent) => void;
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

export interface LinkDiscoveryDiagnosticsOptions {
  platform?: NodeJS.Platform;
  interfaces?: () => LocalInterfaceInfo[];
  firewall?: WindowsFirewallInspection | null;
  firewallCheck?: () => Promise<WindowsFirewallInspection | null> | WindowsFirewallInspection | null;
  firewallRunner?: DiagnosticCommandRunner;
  executablePath?: string;
}

export interface LinkDiscoveryOptions {
  broadcast?: BroadcastBeaconDiscovery | false;
  sweep?: SubnetSweepDiscovery | false;
  tailscale?: TailscaleDiscovery | false;
  diagnostics?: LinkDiscoveryDiagnosticsOptions;
  /** Optional custom Tailscale runner used to resolve `--tailscale` names. */
  tailscaleRunner?: TailscaleRunner;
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
  adb?: { runner?: AdbRunner; devicePort?: number; reversePort?: number; enabled?: boolean };
  discovery?: LinkDiscoveryOptions;
  tailscale?: { runner?: TailscaleRunner };
  autoAccept?: boolean | ((offer: OfferMessage, remoteDevice?: LinkDevice) => boolean | Promise<boolean>);
  maxTransferBytes?: number;
  maxPendingOffers?: number;
  minFreeDiskBytes?: number;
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
  onPairingSas?: (event: LinkPairingSasEvent) => void;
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
  code?: string;
  /** High-entropy secret from a QR payload (alternative to numeric code). */
  secret?: string;
  /** Pairing QR URI/JSON emitted by the host; supplies host, port, fingerprint, and secret. */
  qr?: string | PairingQrPayload;
  /** Manual host:port fallback. */
  manual?: string;
  /** Tailscale MagicDNS name resolved via `tailscale status --json`. */
  tailscale?: string;
  host?: string;
  port?: number;
  serial?: string;
  devicePort?: number;
  fingerprint?: string;
  timeoutMs?: number;
  /** Transport preference for the pairing endpoint (auto|adb|lan). */
  transport?: TransportPreference;
  /** Optional expected numeric SAS; mismatch aborts before persisting. */
  expectedSas?: string;
  /** Receives the derived numeric SAS for out-of-band comparison. */
  onSas?: (sas: string) => void;
  /**
   * Optional interactive SAS confirmation hook called after the SAS is derived
   * and before pair.confirm is sent. Return false (or throw) to abort before
   * either peer persists the pairing.
   */
  confirmSas?: (sas: string) => boolean | Promise<boolean>;
  /**
   * Explicit opt-in for unattended QR/secret pairing without SAS confirmation.
   * Without it, pairing with a QR payload or high-entropy secret requires
   * `confirmSas` or `expectedSas`.
   */
  trustQrSas?: boolean;
}

export interface DiscoverOptions {
  timeoutMs?: number;
  manual?: (string | ManualPeerInput)[];
  includeMdns?: boolean;
  includeAdb?: boolean;
  includeBroadcast?: boolean;
  includeSweep?: boolean;
  includeTailscale?: boolean;
  /** When true, discover() also computes --explain diagnostics. */
  explain?: boolean;
}

export type LinkPairingInvite = PairingCode & {
  fingerprint: string;
  qr?: string;
};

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
  discoverySources?: DiscoverySourceResult[];
  lastDiscovery?: {
    at: number;
    peerCount: number;
    sources: DiscoverySourceResult[];
  } | null;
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

function pairingAad(clientFingerprint: string, hostFingerprint: string): string {
  return `clopsie-link/spake2/pairing/v1\u0000${normalizeFingerprint(clientFingerprint)}\u0000${normalizeFingerprint(hostFingerprint)}`;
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
  private readonly broadcast?: BroadcastBeaconDiscovery;
  private readonly sweep?: SubnetSweepDiscovery;
  private readonly tailscaleDiscovery?: TailscaleDiscovery;
  private readonly tailscaleRunner: TailscaleRunner;
  private readonly discoveryDiagnostics?: LinkDiscoveryDiagnosticsOptions;
  private readonly autoAccept: boolean | ((offer: OfferMessage, remoteDevice?: LinkDevice) => boolean | Promise<boolean>);
  private readonly maxTransferBytes: number;
  private readonly maxPendingOffers?: number;
  private readonly minFreeDiskBytes?: number;
  private readonly chunkSize?: number;
  private readonly controlTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  /** Explicit host pairing timeout, if given; budgets resolve per connection. */
  private readonly pairingTimeoutMs?: number;
  private readonly defaultPort: number;
  private readonly callbacks: LinkNodeCallbacks;
  private readonly sticky = new Map<string, ClientSessionHandle>();
  private readonly selectors = new Map<string, StickyTransportSelector>();
  private readonly lanCache = new Map<string, { host: string; port: number }>();
  private readonly adbCache = new Map<string, AdbTunnel>();
  private readonly activeSockets = new Set<TLSSocket>();
  private readonly serverSessions = new Map<SyncSession, { peerId?: string }>();
  private listenHandle: LinkListenHandle | null = null;
  private pairingSasGuard: {
    expectedSas?: string;
    confirmSas?: (sas: string) => boolean | Promise<boolean>;
  } | null = null;
  private lastSelection: LinkSelectionStatus | null = null;
  private lastAdbAvailable: boolean | null = null;
  private lastAdbError: string | null = null;
  private lastDiscoveryReport: DiscoveryReport | null = null;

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
    const discovery = options.discovery;
    const broadcastOption = discovery?.broadcast;
    const sweepOption = discovery?.sweep;
    const tailscaleOption = discovery?.tailscale;
    this.broadcast = broadcastOption === false || broadcastOption === undefined ? undefined : broadcastOption;
    this.sweep = sweepOption === false || sweepOption === undefined ? undefined : sweepOption;
    this.tailscaleDiscovery =
      tailscaleOption === false || tailscaleOption === undefined ? undefined : tailscaleOption;
    this.tailscaleRunner =
      discovery?.tailscaleRunner ?? options.tailscale?.runner ?? new NodeTailscaleRunner();
    this.discoveryDiagnostics = discovery?.diagnostics;
    this.adbRunner = options.adb?.runner ?? new NodeAdbRunner();
    this.adbEnabled = options.adb?.enabled !== false;
    this.adbManager = new AdbTunnelManager(
      this.adbRunner,
      options.adb?.devicePort ?? LINK_DEFAULT_PORT,
      options.adb?.reversePort ?? LINK_ADB_REVERSE_PORT,
    );
    this.autoAccept = options.autoAccept ?? false;
    this.maxTransferBytes = options.maxTransferBytes ?? LINK_DEFAULT_MAX_TRANSFER_BYTES;
    this.maxPendingOffers = options.maxPendingOffers;
    this.minFreeDiskBytes = options.minFreeDiskBytes;
    this.chunkSize = options.chunkSize;
    this.controlTimeoutMs = options.controlTimeoutMs ?? 60_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    this.pairingTimeoutMs = options.pairingTimeoutMs;
    this.defaultPort = options.port ?? LINK_DEFAULT_PORT;
    this.callbacks = {
      ...options.callbacks,
      ...(options.onText ? { onText: options.onText } : {}),
      ...(options.onTransfer ? { onTransfer: options.onTransfer } : {}),
      ...(options.onCancel ? { onCancel: options.onCancel } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
      ...(options.onPaired ? { onPaired: options.onPaired } : {}),
      ...(options.onPairingSas ? { onPairingSas: options.onPairingSas } : {}),
    };
  }

  private defaultLanHost(): string {
    const interfaces =
      (this.discoveryDiagnostics?.interfaces ?? listLocalInterfaces)();
    for (const entry of interfaces) {
      if (!entry.internal && entry.family !== "IPv6" && entry.address.includes(".")) return entry.address;
    }
    if (this.listenHandle && this.listenHandle.host !== "0.0.0.0" && this.listenHandle.host !== "::") {
      return this.listenHandle.host;
    }
    return "127.0.0.1";
  }

  /**
   * Generate a one-time pairing code for a host-side pairing session. With
   * `qr: true` (or `{ host, port }`), a high-entropy SPAKE2 secret and QR
   * payload URI are also generated.
   */
  beginPairing(
    options: {
      ttlMs?: number;
      maxAttempts?: number;
      codeLength?: number;
      qr?: boolean | { host?: string; port?: number };
      secret?: string;
      expectedSas?: string;
      confirmSas?: (sas: string) => boolean | Promise<boolean>;
    } = {},
  ): LinkPairingInvite {
    this.pairingSasGuard =
      options.expectedSas !== undefined || options.confirmSas
        ? {
            ...(options.expectedSas !== undefined ? { expectedSas: options.expectedSas } : {}),
            ...(options.confirmSas ? { confirmSas: options.confirmSas } : {}),
          }
        : null;
    const secret =
      options.secret ?? (options.qr ? createPairingSecret() : undefined);
    if (options.ttlMs !== undefined || options.maxAttempts !== undefined || options.codeLength !== undefined) {
      const manager = new PairingManager({
        ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
        ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
        ...(options.codeLength !== undefined ? { codeLength: options.codeLength } : {}),
      });
      this.pairingManager = manager;
    }
    const code = this.pairingManager.begin(secret === undefined ? {} : { secret });
    const invite: LinkPairingInvite = { ...code, fingerprint: this.fingerprint };
    if (options.qr && secret) {
      const qrOptions = typeof options.qr === "object" ? options.qr : {};
      const host = qrOptions.host ?? this.defaultLanHost();
      const port = qrOptions.port ?? this.listenHandle?.port ?? this.defaultPort;
      invite.qr = encodePairingQr({
        host,
        port,
        fingerprint: this.fingerprint,
        secret,
      });
    }
    return invite;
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

  private dispatchPairingSas(event: LinkPairingSasEvent): void {
    this.callbacks.onPairingSas?.(event);
    this.emit("pairingSas", event);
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
    // Discovery hints are only useful for a peer whose certificate is already
    // pinned: key the cache by id/name AND fingerprint so a spoofed beacon
    // cannot overwrite the endpoint remembered for a paired device.
    if (!peer.fingerprint || !isValidFingerprint(peer.fingerprint)) return;
    const fingerprint = normalizeFingerprint(peer.fingerprint);
    const entry = { host: peer.host, port: peer.port };
    if (peer.id) this.lanCache.set(`id:${peer.id.toLowerCase()}:${fingerprint}`, entry);
    if (peer.name) this.lanCache.set(`name:${peer.name.toLowerCase()}:${fingerprint}`, entry);
  }

  async discover(options: DiscoverOptions = {}): Promise<DiscoveredPeer[]> {
    return (await this.runDiscovery(options, options.explain === true)).peers;
  }

  async explainDiscovery(options: DiscoverOptions = {}): Promise<DiscoveryReport> {
    return this.runDiscovery(options, true);
  }

  lastDiscovery(): DiscoveryReport | null {
    if (!this.lastDiscoveryReport) return null;
    return {
      peers: this.lastDiscoveryReport.peers.map((peer) => ({
        ...peer,
        ...(peer.sources ? { sources: [...peer.sources] } : {}),
      })),
      sources: this.lastDiscoveryReport.sources.map((source) => ({ ...source })),
      diagnostics: this.lastDiscoveryReport.diagnostics.map((diagnostic) => ({ ...diagnostic })),
      generatedAt: this.lastDiscoveryReport.generatedAt,
    };
  }

  private async runDiscovery(options: DiscoverOptions, diagnose: boolean): Promise<DiscoveryReport> {
    const timeoutMs = options.timeoutMs ?? 1500;
    const peers: DiscoveredPeer[] = [];
    const sources: DiscoverySourceResult[] = [];

    if (this.mdns && options.includeMdns !== false) {
      const started = Date.now();
      try {
        const found = await this.mdns.discover({ timeoutMs });
        for (const peer of found) {
          const annotated: DiscoveredPeer = {
            ...peer,
            source: peer.source ?? "mdns",
            sources: peer.sources ?? [peer.source ?? "mdns"],
            hint: true,
            identityVerified: false,
          };
          peers.push(annotated);
        }
        sources.push({
          source: "mdns",
          ok: true,
          count: found.length,
          durationMs: Date.now() - started,
        });
      } catch (error) {
        const message = toError(error).message;
        sources.push({
          source: "mdns",
          ok: false,
          count: 0,
          durationMs: Date.now() - started,
          error: message,
        });
        this.dispatchError(toError(error), {});
      }
    } else if (options.includeMdns === false) {
      sources.push({ source: "mdns", ok: true, count: 0, durationMs: 0, skipped: true });
    }

    if (this.broadcast && options.includeBroadcast !== false) {
      const started = Date.now();
      try {
        const found = await this.broadcast.discover({ timeoutMs });
        for (const peer of found) {
          peers.push({
            ...peer,
            source: peer.source ?? "broadcast",
            sources: peer.sources ?? [peer.source ?? "broadcast"],
            hint: true,
            identityVerified: false,
          });
        }
        sources.push({
          source: "broadcast",
          ok: true,
          count: found.length,
          durationMs: Date.now() - started,
        });
      } catch (error) {
        const message = toError(error).message;
        sources.push({
          source: "broadcast",
          ok: false,
          count: 0,
          durationMs: Date.now() - started,
          error: message,
        });
        this.dispatchError(toError(error), {});
      }
    } else if (options.includeBroadcast === false) {
      sources.push({ source: "broadcast", ok: true, count: 0, durationMs: 0, skipped: true });
    }

    if (this.sweep && options.includeSweep !== false) {
      const started = Date.now();
      try {
        const found = await this.sweep.discover({ timeoutMs });
        for (const peer of found) {
          peers.push({
            ...peer,
            source: peer.source ?? "subnet-sweep",
            sources: peer.sources ?? [peer.source ?? "subnet-sweep"],
            hint: true,
            identityVerified: false,
          });
        }
        sources.push({
          source: "subnet-sweep",
          ok: true,
          count: found.length,
          durationMs: Date.now() - started,
          ...(this.sweep.cidr ? { detail: `cidr=${this.sweep.cidr}` } : {}),
        });
      } catch (error) {
        const message = toError(error).message;
        sources.push({
          source: "subnet-sweep",
          ok: false,
          count: 0,
          durationMs: Date.now() - started,
          error: message,
        });
        this.dispatchError(toError(error), {});
      }
    } else if (options.includeSweep === false) {
      sources.push({ source: "subnet-sweep", ok: true, count: 0, durationMs: 0, skipped: true });
    }

    if (this.tailscaleDiscovery && options.includeTailscale !== false) {
      const started = Date.now();
      try {
        const found = await this.tailscaleDiscovery.discover();
        for (const peer of found) {
          peers.push({
            ...peer,
            source: "tailscale",
            sources: peer.sources ?? ["tailscale"],
            hint: true,
            identityVerified: false,
          });
        }
        sources.push({
          source: "tailscale",
          ok: true,
          count: found.length,
          durationMs: Date.now() - started,
        });
      } catch (error) {
        const message = toError(error).message;
        sources.push({
          source: "tailscale",
          ok: false,
          count: 0,
          durationMs: Date.now() - started,
          error: message,
        });
        this.dispatchError(toError(error), {});
      }
    } else if (options.includeTailscale === false) {
      sources.push({ source: "tailscale", ok: true, count: 0, durationMs: 0, skipped: true });
    }

    if (options.manual && options.manual.length > 0) {
      const started = Date.now();
      const manual = manualPeersFromSpecs(options.manual);
      for (const peer of manual) {
        peers.push({
          ...peer,
          source: "manual",
          sources: ["manual"],
          hint: true,
          identityVerified: false,
        });
      }
      sources.push({
        source: "manual",
        ok: true,
        count: manual.length,
        durationMs: Date.now() - started,
      });
    }

    if (options.includeAdb !== false && this.adbEnabled) {
      const started = Date.now();
      const probe = await probeAdb(this.adbRunner);
      this.lastAdbAvailable = probe.adbAvailable;
      let adbCount = 0;
      if (probe.adbAvailable) {
        this.lastAdbError = null;
        let adbError: string | undefined;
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
              source: "adb",
              sources: ["adb"],
              hint: true,
              identityVerified: false,
            };
            if (device.model) peer.name = device.model;
            peers.push(peer);
            adbCount += 1;
          } catch (error) {
            adbError = toError(error).message;
            this.dispatchError(toError(error), { transport: "adb" });
          }
        }
        sources.push({
          source: "adb",
          ok: true,
          count: adbCount,
          durationMs: Date.now() - started,
          ...(adbError ? { error: adbError } : {}),
        });
      } else {
        this.lastAdbError = probe.error ?? "adb not available";
        sources.push({
          source: "adb",
          ok: false,
          count: 0,
          durationMs: Date.now() - started,
          error: this.lastAdbError,
        });
      }
    } else if (options.includeAdb === false) {
      sources.push({ source: "adb", ok: true, count: 0, durationMs: 0, skipped: true });
    }

    for (const peer of peers) {
      if (!peer.id) continue;
      const selector = this.selectors.get(peer.id);
      if (selector) {
        const failures = selector.health.recentFailures(peer.transport);
        if (failures > 0) peer.recentFailures = failures;
      }
    }
    const merged = mergeAndOrderPeers(peers);
    for (const peer of merged) this.cacheLanPeer(peer);

    let diagnostics: DiscoveryDiagnostic[] = [];
    if (diagnose) {
      const mdnsSource = sources.find((source) => source.source === "mdns");
      diagnostics = await diagnoseDiscovery({
        peers: merged,
        sources,
        ...(this.discoveryDiagnostics?.platform ? { platform: this.discoveryDiagnostics.platform } : {}),
        ...(this.discoveryDiagnostics?.interfaces ? { interfaces: this.discoveryDiagnostics.interfaces() } : {}),
        ...(this.discoveryDiagnostics?.firewall !== undefined ? { firewall: this.discoveryDiagnostics.firewall } : {}),
        ...(this.discoveryDiagnostics?.firewallCheck ? { firewallCheck: this.discoveryDiagnostics.firewallCheck } : {}),
        ...(this.discoveryDiagnostics?.firewallRunner
          ? { firewallRunner: this.discoveryDiagnostics.firewallRunner }
          : {}),
        ...(this.discoveryDiagnostics?.executablePath
          ? { executablePath: this.discoveryDiagnostics.executablePath }
          : {}),
        pairedPeerCount: this.peerStore.list().length,
        linkServiceListening: this.listenHandle !== null,
        ...(mdnsSource?.error ? { mdnsError: mdnsSource.error } : {}),
      });
    }
    const report: DiscoveryReport = {
      peers: merged,
      sources,
      diagnostics,
      generatedAt: Date.now(),
    };
    this.lastDiscoveryReport = report;
    return report;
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
    let beaconAdvertised = false;
    if (this.broadcast && options.mdns !== false) {
      try {
        await this.broadcast.advertise({
          id: this.device.id,
          name: this.device.name,
          port: actualPort,
          fingerprint: this.fingerprint,
        });
        beaconAdvertised = true;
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
        if (beaconAdvertised) {
          beaconAdvertised = false;
          try {
            await this.broadcast?.stop();
          } catch {
            // ignore broadcast shutdown errors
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

      // Split budgets (#40): the first-frame wait is a pre-confirm network
      // wait and keeps the base budget; only the pair.confirm wait below
      // (which spans the client's SAS prompt) gets the interactive window.
      const pairingBudgets = resolvePairingTimeouts({
        explicitTimeoutMs: this.pairingTimeoutMs,
        interactive: Boolean(this.pairingSasGuard?.confirmSas),
      });
      let frame: LinkFrame;
      try {
        frame = await withTimeout(
          stream.nextFrame(),
          pairingBudgets.networkMs,
          "timed out waiting for pairing request",
        );
      } catch {
        stream.close();
        return;
      }
      const rejectPairing = async (reason: string) => {
        await stream!
          .sendControl({
            type: "pair.reject",
            device: this.device,
            fingerprint: this.fingerprint,
            reason,
          })
          .catch(() => {});
        await stream!.end().catch(() => {});
        this.scheduleDestroy(socket);
      };
      if (frame.kind !== "J") {
        await stream
          .sendControl({ type: "error", code: "unpaired", message: "pairing required before Link data" })
          .catch(() => {});
        await stream.end();
        this.scheduleDestroy(socket);
        return;
      }
      if (frame.message.type === "pair.request") {
        // Legacy plaintext-code pairing is rejected: the code must never cross the wire.
        const legacy = frame.message as PairRequestMessage;
        this.dispatchError(
          new PairingError("legacy_pairing_rejected", `rejected legacy plaintext pair.request from ${legacy.device.id}`),
          {},
        );
        await rejectPairing("SPAKE2 pairing required; pairing codes must not be sent on the wire");
        return;
      }
      if (frame.message.type !== "pair.spake2") {
        await stream
          .sendControl({ type: "error", code: "unpaired", message: "pairing required before Link data" })
          .catch(() => {});
        await stream.end();
        this.scheduleDestroy(socket);
        return;
      }
      const request = frame.message as PairSpake2Message;
      if (request.device.id !== hello.device.id) {
        await rejectPairing("pair.spake2 device does not match hello");
        return;
      }
      if (!fingerprintMatches(request.fingerprint, peerFingerprint)) {
        await rejectPairing("client certificate fingerprint mismatch");
        return;
      }
      const passwordKind: PairingPasswordKind = request.passwordKind ?? "code";
      const attempt = this.pairingManager.beginSpake2Attempt(passwordKind);
      if (!attempt.ok) {
        await rejectPairing(attempt.reason);
        return;
      }
      let spake2: Spake2Session;
      try {
        spake2 = new Spake2Session({
          role: "B",
          password: attempt.password,
          identityA: hello.device.id,
          identityB: this.device.id,
          aad: pairingAad(peerFingerprint, this.fingerprint),
        });
        spake2.finish(request.message);
      } catch (error) {
        this.pairingManager.failSpake2Attempt();
        await rejectPairing(toError(error).message);
        return;
      }
      await stream.sendControl({
        type: "pair.spake2.reply",
        device: this.device,
        fingerprint: this.fingerprint,
        message: spake2.messageHex,
      });
      let confirmFrame: LinkFrame;
      try {
        confirmFrame = await withTimeout(
          stream.nextFrame(),
          pairingBudgets.postConfirmMs,
          "timed out waiting for SPAKE2 confirmation",
        );
      } catch {
        this.pairingManager.failSpake2Attempt();
        stream.close();
        return;
      }
      if (confirmFrame.kind !== "J" || confirmFrame.message.type !== "pair.confirm") {
        this.pairingManager.failSpake2Attempt();
        await rejectPairing("SPAKE2 confirmation required");
        return;
      }
      const confirmation = confirmFrame.message as PairConfirmMessage;
      if (!spake2.verifyConfirmation("A", confirmation.mac)) {
        this.pairingManager.failSpake2Attempt();
        await rejectPairing("pairing confirmation failed");
        return;
      }
      const sasGuard = this.pairingSasGuard;
      try {
        if (sasGuard?.expectedSas !== undefined) spake2.requireSas(sasGuard.expectedSas);
        if (sasGuard?.confirmSas) {
          const confirmed = await sasGuard.confirmSas(spake2.sas);
          if (!confirmed) {
            throw new PairingError(
              "sas_mismatch",
              "SAS was not confirmed: pairing aborted before persisting the peer",
            );
          }
        }
      } catch (error) {
        this.pairingManager.failSpake2Attempt();
        await rejectPairing(toError(error).message);
        return;
      }
      const result = this.pairingManager.completeSpake2(hello.device, peerFingerprint);
      if (!result.ok) {
        await rejectPairing(result.reason);
        return;
      }
      const now = Date.now();
      const remoteHost = normalizeRemoteAddress(socket.remoteAddress);
      const endpoints: PairedPeerEndpoint[] =
        remoteHost === undefined
          ? []
          : [
              {
                transport: "lan",
                host: remoteHost,
                port: LINK_DEFAULT_PORT,
                source: "pairing",
                lastSeenAt: now,
              },
            ];
      const stored = await this.peerStore.add({
        device: result.device,
        fingerprint: result.fingerprint,
        pairedAt: now,
        lastSeenAt: now,
        ...(remoteHost === undefined ? {} : { lastLan: { host: remoteHost, port: LINK_DEFAULT_PORT } }),
        ...(endpoints.length > 0 ? { endpoints } : {}),
      });
      this.pairingSasGuard = null;
      this.dispatchPairingSas({ sas: spake2.sas, peerId: stored.device.id, fingerprint: stored.fingerprint });
      await stream.sendControl({
        type: "pair.accept",
        device: this.device,
        fingerprint: this.fingerprint,
        mac: spake2.ownConfirmationHex(),
      });
      await stream.end();
      this.scheduleDestroy(socket);
      this.emit("paired", stored);
      this.dispatchPaired(stored);
    } catch (error) {
      if (stream) stream.close();
      else socket.destroy();
      this.dispatchError(toError(error), {});
    }
  }

  async pairWithPeer(options: PairWithPeerOptions): Promise<PairedPeerRecord> {
    // Split budgets (#40): connect/hello/SPAKE2-reply keep the base budget;
    // only the pair.accept wait below (which spans the host's SAS prompt)
    // gets the interactive window when confirmSas is configured.
    const pairingBudgets = resolvePairingTimeouts({
      explicitTimeoutMs: options.timeoutMs,
      interactive: Boolean(options.confirmSas),
    });
    const timeoutMs = pairingBudgets.networkMs;
    let host = options.host;
    let port = options.port;
    let fingerprint = options.fingerprint;
    let code = options.code;
    let secret = options.secret;
    let passwordKind: PairingPasswordKind = "code";
    let qrPayload: PairingQrPayload | undefined;
    if (options.qr) {
      qrPayload =
        typeof options.qr === "string"
          ? parsePairingQr(options.qr)
          : parsePairingQr(options.qr as unknown as Record<string, unknown>);
      if (fingerprint && !fingerprintMatches(fingerprint, qrPayload.fingerprint)) {
        throw new PairingError("fingerprint_mismatch", "explicit fingerprint does not match the pairing QR fingerprint");
      }
      if (!host) host = qrPayload.host;
      if (!port) port = qrPayload.port;
      if (!fingerprint) fingerprint = qrPayload.fingerprint;
      secret = qrPayload.secret;
      code = undefined;
      passwordKind = "secret";
    }
    if (options.manual && (!host || !port)) {
      const parsed = parseManualEndpoint(options.manual, port ?? this.defaultPort);
      if (!host) host = parsed.host;
      if (!port) port = parsed.port;
    }
    let tailscaleName = options.tailscale?.trim();
    if (tailscaleName && !host) {
      host = await resolveTailscaleName(tailscaleName, this.tailscaleRunner);
      if (!port) port = this.defaultPort;
    }
    if (secret !== undefined) passwordKind = "secret";
    const password = passwordKind === "secret" ? secret ?? "" : code ?? "";
    if (password.length === 0) {
      throw new PairingError("invalid_code", "a pairing code, QR payload, or secret is required");
    }
    if (passwordKind === "secret" && password.length < 16) {
      throw new PairingError("invalid_code", "pairing secret must be high-entropy (at least 16 characters)");
    }
    // A QR payload is self-contained, so a substituted (evil-twin) QR passes
    // every cryptographic check on its own. Out-of-band SAS comparison is the
    // only check that binds the scanned code to the device the user sees:
    // require it for QR/secret pairing unless the caller explicitly opts out.
    if (passwordKind === "secret" && options.expectedSas === undefined && !options.confirmSas && options.trustQrSas !== true) {
      throw new PairingError(
        "sas_confirmation_required",
        "QR pairing requires SAS confirmation: provide confirmSas or expectedSas, or set trustQrSas to skip it explicitly",
      );
    }
    let tunnel: AdbTunnel | null = null;
    let adbSerialUsed = options.serial;
    let targetHost = host;
    let targetPort = port;
    try {
      if (!targetHost || !targetPort) {
        if (targetHost && !targetPort) targetPort = this.defaultPort;
        else if (targetPort && !targetHost) throw new PairingError("invalid_endpoint", "provide host and port or an ADB serial");
        else {
          if (!adbSerialUsed && options.transport === "adb") {
            const probe = await probeAdb(this.adbRunner);
            this.lastAdbAvailable = probe.adbAvailable;
            if (!probe.adbAvailable) {
              this.lastAdbError = probe.error ?? "adb not available";
              throw new PairingError("adb_unavailable", `ADB is not available: ${this.lastAdbError}`);
            }
            const device = probe.devices.find((entry) => entry.authorized);
            if (!device) throw new PairingError("adb_unavailable", "no authorized ADB device is connected");
            adbSerialUsed = device.serial;
          }
          if (!adbSerialUsed) {
            throw new PairingError(
              "invalid_endpoint",
              "provide host and port, a QR payload, a Tailscale name, or an ADB serial",
            );
          }
          tunnel = await this.adbManager.allocateForward(
            adbSerialUsed,
            options.devicePort ?? this.adbManager.devicePort,
          );
          targetHost = "127.0.0.1";
          targetPort = tunnel.allocatedPort;
        }
      }
      const { socket, peerFingerprint } = await connectTlsPinned({
        host: targetHost,
        port: targetPort,
        identity: this.identity,
        expectedFingerprint: fingerprint,
        timeoutMs,
      });
      const stream = new FrameStream(socket, socket);
      try {
        const hello = await exchangeHello(stream, this.device, { timeoutMs });
        const spake2 = new Spake2Session({
          role: "A",
          password,
          identityA: this.device.id,
          identityB: hello.device.id,
          aad: pairingAad(this.fingerprint, peerFingerprint),
        });
        await stream.sendControl({
          type: "pair.spake2",
          device: this.device,
          fingerprint: this.fingerprint,
          message: spake2.messageHex,
          passwordKind,
        });
        const replyFrame = await withTimeout(stream.nextFrame(), timeoutMs, "timed out waiting for SPAKE2 reply");
        if (replyFrame.kind !== "J") throw new PairingError("pair_protocol_error", "expected a JSON SPAKE2 reply");
        if (replyFrame.message.type === "pair.reject") {
          throw new PairingError("pair_rejected", replyFrame.message.reason ?? "pairing rejected by host");
        }
        if (replyFrame.message.type !== "pair.spake2.reply") {
          throw new PairingError("pair_protocol_error", `unexpected pairing response ${replyFrame.message.type}`);
        }
        const reply = replyFrame.message as PairSpake2ReplyMessage;
        if (!fingerprintMatches(reply.fingerprint, peerFingerprint)) {
          throw new PairingError(
            "fingerprint_mismatch",
            "pair.spake2.reply fingerprint does not match the host TLS certificate",
          );
        }
        if (reply.device.id !== hello.device.id) {
          throw new PairingError("device_mismatch", "pair.spake2.reply device does not match the host hello");
        }
        const keyResult = spake2.finish(reply.message);
        const frontierPeerId = hello.device.id;
        const derivedSas = keyResult.sas;
        options.onSas?.(derivedSas);
        this.dispatchPairingSas({ sas: derivedSas, peerId: frontierPeerId, fingerprint: normalizeFingerprint(peerFingerprint) });
        if (options.expectedSas !== undefined) spake2.requireSas(options.expectedSas);
        if (options.confirmSas) {
          const confirmed = await options.confirmSas(derivedSas);
          if (!confirmed) {
            throw new PairingError(
              "sas_mismatch",
              "SAS was not confirmed: pairing aborted before persisting the peer",
            );
          }
        }
        await stream.sendControl({ type: "pair.confirm", mac: spake2.ownConfirmationHex() });
        const frame = await withTimeout(stream.nextFrame(), pairingBudgets.postConfirmMs, "timed out waiting for pairing response");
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
        if (!accept.mac) {
          throw new PairingError("pair_protocol_error", "pair.accept is missing the SPAKE2 confirmation MAC");
        }
        if (!spake2.verifyConfirmation("B", accept.mac)) {
          throw new PairingError("pair_confirmation_failed", "host SPAKE2 confirmation MAC mismatch");
        }
        const now = Date.now();
        const record: PairedPeerRecord = {
          device: { ...accept.device },
          fingerprint: normalizeFingerprint(peerFingerprint),
          pairedAt: now,
          lastSeenAt: now,
        };
        const endpoints: PairedPeerEndpoint[] = [];
        if (tunnel && adbSerialUsed) {
          record.adbSerial = adbSerialUsed;
          endpoints.push({
            transport: "adb",
            host: "127.0.0.1",
            port: tunnel.targetPort,
            source: "adb",
            lastSeenAt: now,
          });
        } else if (targetHost && targetPort) {
          record.lastLan = { host: targetHost, port: targetPort };
          endpoints.push({
            transport: "lan",
            host: targetHost,
            port: targetPort,
            source: qrPayload ? "qr" : options.tailscale ? "tailscale" : "manual",
            lastSeenAt: now,
          });
        }
        if (endpoints.length > 0) record.endpoints = endpoints;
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
      for (const endpoint of record.endpoints ?? []) {
        if (endpoint.transport === "lan") add(endpoint.host, endpoint.port);
      }
      const cachedFingerprint = normalizeFingerprint(record.fingerprint);
      const cached =
        this.lanCache.get(`id:${record.device.id.toLowerCase()}:${cachedFingerprint}`) ??
        this.lanCache.get(`name:${record.device.name.toLowerCase()}:${cachedFingerprint}`);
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
      maxTransferBytes: this.maxTransferBytes,
      ...(this.maxPendingOffers !== undefined ? { maxPendingOffers: this.maxPendingOffers } : {}),
      ...(this.minFreeDiskBytes !== undefined ? { minFreeDiskBytes: this.minFreeDiskBytes } : {}),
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
      maxTransferBytes: this.maxTransferBytes,
      ...(this.maxPendingOffers !== undefined ? { maxPendingOffers: this.maxPendingOffers } : {}),
      ...(this.minFreeDiskBytes !== undefined ? { minFreeDiskBytes: this.minFreeDiskBytes } : {}),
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
    const discoverySources = this.lastDiscoveryReport?.sources.map((source) => ({ ...source })) ?? [];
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
      discoverySources,
      lastDiscovery: this.lastDiscoveryReport
        ? {
            at: this.lastDiscoveryReport.generatedAt,
            peerCount: this.lastDiscoveryReport.peers.length,
            sources: discoverySources,
          }
        : null,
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
      await this.broadcast?.stop();
    } catch {
      // ignore broadcast shutdown errors
    }
    try {
      await this.adbManager.releaseAll();
    } catch (error) {
      this.dispatchError(toError(error), {});
    }
    this.adbCache.clear();
  }
}
