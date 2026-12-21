/**
 * Agent Bridge controller: paired peer discovery, ADB/LAN endpoint selection
 * with Link-style health scoring, per-peer sessions, and MCP-facing operations.
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  AdbTunnelManager,
  defaultLinkStateDir,
  FilePairedPeerStore,
  isValidFingerprint,
  loadOrCreateIdentity,
  NodeAdbRunner,
  probeAdb,
  StickyTransportSelector,
  TransportHealthTracker,
  writeFileAtomic,
  type AdbRunner,
  type AdbTunnel,
  type DeviceIdentity,
  type LinkDevice,
  type PairedPeerRecord,
  type TransportCandidate,
  type TransportKind,
  type TransportPreference,
} from "@clopsie/link-core";
import {
  describeBridgeEndpoint,
  isValidBridgeHost,
  validateBridgeEndpoint,
  type BridgeEndpoint,
} from "./endpoint.js";
import { BridgeError, toBridgeError, type BridgeErrorCode } from "./errors.js";
import type { BridgeAuditOptions, BridgeAuditStatus } from "./audit-log.js";
import { OpenAiCompatibleEyeAskProvider } from "./eye-ask.js";
import type { EyeDaemon, EyeOptions } from "./eye-daemon.js";
import { EyeService } from "./eye-service.js";
import {
  BridgeSafety,
  type BridgeKillSwitchState,
  type BridgeRateLimitConfig,
  type BridgeRateLimitOptions,
} from "./safety.js";
import type {
  EyeActInput,
  EyeActToolResult,
  EyeAskOptions,
  EyeAskToolResult,
  EyeClipOptions,
  EyeClipToolResult,
  EyeStartOptions,
  EyeStartResult,
  EyeStateToolResult,
  EyeStatusResult,
  EyeStopItem,
  EyeStopResult,
  EyeVideoOptions,
  EyeVideoToolResult,
  EyeWatchOptions,
  EyeWatchToolResult,
} from "./eye-types.js";
import {
  BRIDGE_PC_DEFAULT_CAPABILITIES,
  BRIDGE_DEFAULT_MAX_EVENTS,
  BRIDGE_DEFAULT_MAX_FPS,
  BRIDGE_DEFAULT_PORT,
  BRIDGE_MAX_EVENTS_LIMIT,
  BRIDGE_MAX_FPS_LIMIT,
  BRIDGE_PROTOCOL_VERSION,
  bridgeActionCapability,
  isBridgeV12Action,
  type BridgeActionResult,
  type BridgeActionName,
  type BridgeResolvedSnapshot,
  type BridgeWaitResult,
} from "./protocol.js";
import {
  BridgeSession,
  openBridgeConnection,
  type BridgeActionInput,
  type BridgeConnectionStatus,
  type BridgeSessionSubscription,
  type BridgeSessionUpdate,
} from "./session.js";
import {
  BridgePeerCache,
  type BridgeEventsSlice,
  type BridgeScreenshotEntry,
  type BridgeScreenshotMeta,
  type BridgeSnapshotMeta,
} from "./state.js";
import { TlsBridgeTransport, type BridgeTransport } from "./transport.js";

export interface AgentBridgeAdbOptions {
  enabled?: boolean;
  runner?: AdbRunner;
  devicePort?: number;
}

export interface AgentBridgeOptions {
  stateDir?: string;
  device?: LinkDevice;
  identity?: DeviceIdentity;
  peerStore?: FilePairedPeerStore;
  version?: string;
  adb?: AgentBridgeAdbOptions;
  /** Injectable transport seam; defaults to Link TLS 1.3 with fingerprint pinning. */
  transport?: BridgeTransport;
  connectTimeoutMs?: number;
  initialSnapshotTimeoutMs?: number;
  actionTimeoutMs?: number;
  captureTimeoutMs?: number;
  includeScreenshots?: boolean;
  maxFps?: number;
  maxEvents?: number;
  now?: () => number;
  /** Eye v1 daemon/provider settings (screenshots stream after eye_start). */
  eye?: EyeOptions;
  /** PC hello capabilities override (default: base v1 plus v1.1 receive fields). */
  capabilities?: readonly string[];
  /** Append-only local action audit log (enabled by default under the state dir). */
  audit?: BridgeAuditOptions;
  /** PC-side per-device action rate limit (default 10/s, burst 20); false disables it. */
  rateLimit?: BridgeRateLimitOptions | false;
  /**
   * Packages where actions are refused (default: package installers, permission
   * controller, Settings); false or [] disables the guard. Env override:
   * CLOPSIE_BRIDGE_SENSITIVE_PACKAGES (comma separated, empty disables).
   */
  sensitivePackages?: readonly string[] | false;
}

export interface BridgeConnectOptions {
  transport?: TransportPreference;
  timeoutMs?: number;
  host?: string;
  port?: number;
  serial?: string;
  includeScreenshots?: boolean;
  maxFps?: number;
  maxEvents?: number;
}

export interface BridgeDeviceInfo {
  device: LinkDevice;
  fingerprint: string;
  pairedAt: number;
  lastSeenAt: number | null;
  connected: boolean;
  connection: BridgeConnectionStatus | null;
  endpoints: {
    lan: Array<{ host: string; port: number; source?: string }>;
    adbSerial: string | null;
  };
  transportHealth: {
    adb: { recentFailures: number; latencyMs: number | null };
    lan: { recentFailures: number; latencyMs: number | null };
  };
  latestSeq: number;
  latestChangeSeq: number;
  latestSnapshotSeq: number | null;
  snapshot: BridgeSnapshotMeta | null;
  screenshot: BridgeScreenshotMeta | null;
  eventCount: number;
  lastError: { code: string; message: string; at: number } | null;
}

export interface BridgeDevicesResult {
  stateDir: string;
  adb: { enabled: boolean; available: boolean | null; error: string | null };
  devices: BridgeDeviceInfo[];
}

export interface BridgeConnectResult {
  device: LinkDevice;
  fingerprint: string;
  connected: true;
  transport: TransportKind;
  endpoint: BridgeConnectionStatus["endpoint"];
  latencyMs: number;
  phone: BridgeConnectionStatus["phone"];
  latestSeq: number;
  latestChangeSeq: number;
  latestSnapshotSeq: number | null;
  snapshot: BridgeSnapshotMeta | null;
}

export interface BridgeStatus {
  contractVersion: typeof BRIDGE_PROTOCOL_VERSION;
  defaultPort: number;
  server: {
    device: LinkDevice;
    fingerprint: string;
    stateDir: string;
    version: string;
  };
  adb: { enabled: boolean; available: boolean | null; error: string | null };
  activeConnections: number;
  devices: BridgeDeviceInfo[];
  killSwitch: BridgeKillSwitchState;
  rateLimit: BridgeRateLimitConfig | null;
  sensitivePackages: string[];
  audit: BridgeAuditStatus;
}

export interface BridgeKillSwitchResult extends BridgeDisconnectResult {
  killSwitch: BridgeKillSwitchState;
}

export interface BridgeSnapshotResult {
  device: LinkDevice;
  snapshot: BridgeResolvedSnapshot;
  nodeCount: number;
  diffApplied: boolean;
  latestSeq: number;
}

export interface BridgeWaitToolResult extends BridgeWaitResult {
  device: LinkDevice;
}

export interface BridgeEventsResult extends BridgeEventsSlice {
  device: LinkDevice;
}

export interface BridgeScreenshotResult {
  device: LinkDevice;
  screenshot: BridgeScreenshotEntry;
  meta: BridgeScreenshotMeta;
}

export interface BridgeActionResponse {
  device: LinkDevice;
  result: BridgeActionResult;
}

export interface BridgeDisconnectResult {
  disconnected: Array<{ id: string; name: string }>;
  activeConnections: number;
}

function mapPlatform(platform: NodeJS.Platform): LinkDevice["platform"] {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredDevice(value: unknown): LinkDevice | null {
  if (!isRecord(value) || !isRecord(value.device)) return null;
  const device = value.device;
  if (
    typeof device.id !== "string" ||
    device.id.trim() === "" ||
    typeof device.name !== "string" ||
    device.name.trim() === "" ||
    typeof device.platform !== "string" ||
    typeof device.version !== "string"
  ) {
    return null;
  }
  if (!["android", "windows", "linux", "macos", "unknown"].includes(device.platform)) return null;
  return {
    id: device.id,
    name: device.name,
    platform: device.platform as LinkDevice["platform"],
    version: device.version,
  };
}

async function resolveBridgeDevice(stateDir: string, version: string): Promise<LinkDevice> {
  const path = join(stateDir, "device.json");
  try {
    const raw = await readFile(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BridgeError("state_error", `invalid Link device file at ${path}: not valid JSON`, {
        hint: "Remove the file or point CLOPSIE_LINK_STATE_DIR at a clean state directory.",
      });
    }
    const device = parseStoredDevice(parsed);
    if (!device) {
      throw new BridgeError("state_error", `invalid Link device file at ${path}: expected a device object`, {
        hint: "Remove the file or point CLOPSIE_LINK_STATE_DIR at a clean state directory.",
      });
    }
    return device;
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw toBridgeError(error, "state_error");
    }
  }
  const device: LinkDevice = {
    id: randomUUID(),
    name: hostname() || "clopsie-pc",
    platform: mapPlatform(process.platform),
    version,
  };
  try {
    await writeFileAtomic(path, `${JSON.stringify({ version: 1, device }, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    throw toBridgeError(error, "state_error");
  }
  return device;
}

function ensureIntegerOption(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError("invalid_argument", `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

interface BuildEndpointOptions {
  preference: TransportPreference;
  manual?: { host: string; port: number };
  serial?: string;
}

interface BuiltEndpoints {
  adb: BridgeEndpoint[];
  lan: BridgeEndpoint[];
  notes: string[];
}

export class AgentBridge {
  readonly device: LinkDevice;
  readonly identity: DeviceIdentity;
  readonly fingerprint: string;
  readonly stateDir: string;
  readonly peerStore: FilePairedPeerStore;
  readonly version: string;

  private readonly transport: BridgeTransport;
  private readonly adbEnabled: boolean;
  private readonly adbRunner: AdbRunner;
  private readonly adbManager: AdbTunnelManager;
  private readonly adbDevicePort: number;
  private readonly connectTimeoutMs: number;
  private readonly initialSnapshotTimeoutMs: number;
  private readonly actionTimeoutMs: number;
  private readonly captureTimeoutMs: number;
  private readonly defaultIncludeScreenshots: boolean;
  private readonly defaultMaxFps: number;
  private readonly defaultMaxEvents: number;
  private readonly defaultCapabilities: string[];
  private readonly now: () => number;
  private readonly eyeService: EyeService;
  private readonly safety: BridgeSafety;
  private readonly sessions = new Map<string, BridgeSession>();
  private readonly caches = new Map<string, BridgePeerCache>();
  private readonly selectors = new Map<string, StickyTransportSelector>();
  private readonly lastErrors = new Map<string, { code: string; message: string; at: number }>();
  private readonly releasedTunnels = new Set<AdbTunnel>();
  private readonly pendingTunnelReleases = new Set<Promise<void>>();
  private lastAdbAvailable: boolean | null = null;
  private lastAdbError: string | null = null;
  private closed = false;

  private constructor(
    options: AgentBridgeOptions,
    resolved: {
      stateDir: string;
      identity: DeviceIdentity;
      device: LinkDevice;
      peerStore: FilePairedPeerStore;
      version: string;
      transport: BridgeTransport;
      adbRunner: AdbRunner;
      adbManager: AdbTunnelManager;
      adbDevicePort: number;
    },
  ) {
    this.stateDir = resolved.stateDir;
    this.identity = resolved.identity;
    this.fingerprint = resolved.identity.fingerprint;
    this.device = { ...resolved.device };
    this.peerStore = resolved.peerStore;
    this.version = resolved.version;
    this.transport = resolved.transport;
    this.adbEnabled = options.adb?.enabled !== false;
    this.adbRunner = resolved.adbRunner;
    this.adbManager = resolved.adbManager;
    this.adbDevicePort = resolved.adbDevicePort;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    this.initialSnapshotTimeoutMs = options.initialSnapshotTimeoutMs ?? 5000;
    this.actionTimeoutMs = options.actionTimeoutMs ?? 10_000;
    this.captureTimeoutMs = options.captureTimeoutMs ?? 5000;
    this.defaultIncludeScreenshots = options.includeScreenshots ?? false;
    this.defaultMaxFps = options.maxFps ?? BRIDGE_DEFAULT_MAX_FPS;
    this.defaultMaxEvents = options.maxEvents ?? BRIDGE_DEFAULT_MAX_EVENTS;
    this.defaultCapabilities = [...(options.capabilities ?? BRIDGE_PC_DEFAULT_CAPABILITIES)];
    this.now = options.now ?? (() => Date.now());
    this.safety = new BridgeSafety(
      this.stateDir,
      {
        ...(options.audit !== undefined ? { audit: options.audit } : {}),
        ...(options.rateLimit !== undefined ? { rateLimit: options.rateLimit } : {}),
        ...(options.sensitivePackages !== undefined ? { sensitivePackages: options.sensitivePackages } : {}),
      },
      this.now,
    );
    this.eyeService = new EyeService(options.eye, this.now);
  }

  static async create(options: AgentBridgeOptions = {}): Promise<AgentBridge> {
    const stateDir = resolve(options.stateDir ?? defaultLinkStateDir());
    const version = options.version ?? "0.1.0";
    let identity: DeviceIdentity;
    try {
      identity =
        options.identity ?? (await loadOrCreateIdentity(stateDir, { commonName: "clopsie-agent-bridge" }));
    } catch (error) {
      throw toBridgeError(error, "state_error");
    }
    const device = options.device ?? (await resolveBridgeDevice(stateDir, version));
    const peerStore = options.peerStore ?? new FilePairedPeerStore(join(stateDir, "peers.json"));
    try {
      await peerStore.load();
    } catch (error) {
      throw toBridgeError(error, "state_error");
    }
    const adbRunner = options.adb?.runner ?? new NodeAdbRunner();
    const adbDevicePort = ensureIntegerOption("adb.devicePort", options.adb?.devicePort ?? BRIDGE_DEFAULT_PORT, 1, 65535);
    const adbManager = new AdbTunnelManager(adbRunner, adbDevicePort);
    const transport = options.transport ?? new TlsBridgeTransport();
    let effectiveOptions = options;
    const askUrl = process.env.CLOPSIE_EYE_ASK_URL?.trim();
    const askModel = process.env.CLOPSIE_EYE_ASK_MODEL?.trim();
    if (options.eye?.askProvider === undefined && askUrl !== undefined && askUrl.length > 0) {
      if (askModel === undefined || askModel.length === 0) {
        throw new BridgeError(
          "invalid_argument",
          "CLOPSIE_EYE_ASK_URL is set but CLOPSIE_EYE_ASK_MODEL is missing",
          { hint: "Set both CLOPSIE_EYE_ASK_URL (loopback, for example http://127.0.0.1:11434/v1) and CLOPSIE_EYE_ASK_MODEL." },
        );
      }
      const askApiKey = process.env.CLOPSIE_EYE_ASK_API_KEY;
      effectiveOptions = {
        ...options,
        eye: {
          ...(options.eye ?? {}),
          askProvider: new OpenAiCompatibleEyeAskProvider({
            baseUrl: askUrl,
            model: askModel,
            ...(askApiKey !== undefined && askApiKey.length > 0 ? { apiKey: askApiKey } : {}),
          }),
        },
      };
    }
    const envSensitivePackages = process.env.CLOPSIE_BRIDGE_SENSITIVE_PACKAGES;
    if (effectiveOptions.sensitivePackages === undefined && envSensitivePackages !== undefined) {
      effectiveOptions = {
        ...effectiveOptions,
        sensitivePackages: envSensitivePackages
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
      };
    }

    const bridge = new AgentBridge(effectiveOptions, {
      stateDir,
      identity,
      device,
      peerStore,
      version,
      transport,
      adbRunner,
      adbManager,
      adbDevicePort,
    });
    ensureIntegerOption("connectTimeoutMs", bridge.connectTimeoutMs, 100, 60_000);
    ensureIntegerOption("initialSnapshotTimeoutMs", bridge.initialSnapshotTimeoutMs, 100, 60_000);
    ensureIntegerOption("actionTimeoutMs", bridge.actionTimeoutMs, 1, 120_000);
    ensureIntegerOption("captureTimeoutMs", bridge.captureTimeoutMs, 100, 60_000);
    ensureIntegerOption("maxFps", bridge.defaultMaxFps, 1, BRIDGE_MAX_FPS_LIMIT);
    ensureIntegerOption("maxEvents", bridge.defaultMaxEvents, 1, BRIDGE_MAX_EVENTS_LIMIT);
    if (typeof bridge.defaultIncludeScreenshots !== "boolean") {
      throw new BridgeError("invalid_argument", "includeScreenshots must be a boolean");
    }
    return bridge;
  }

  private selectorFor(peerId: string): StickyTransportSelector {
    let selector = this.selectors.get(peerId);
    if (!selector) {
      selector = new StickyTransportSelector(new TransportHealthTracker());
      this.selectors.set(peerId, selector);
    }
    return selector;
  }

  private cacheFor(peerId: string): BridgePeerCache {
    let cache = this.caches.get(peerId);
    if (!cache) {
      cache = new BridgePeerCache({ maxEvents: this.defaultMaxEvents });
      this.caches.set(peerId, cache);
    }
    return cache;
  }

  private findPairedPeer(reference: string): PairedPeerRecord | undefined {
    const trimmed = reference.trim();
    if (trimmed.length === 0) return undefined;
    const byId = this.peerStore.get(trimmed);
    if (byId) return byId;
    const byName = this.peerStore.findByName(trimmed);
    if (byName) return byName;
    if (isValidFingerprint(trimmed)) return this.peerStore.findByFingerprint(trimmed);
    return undefined;
  }

  private resolvePeerForConnect(deviceRef?: string): PairedPeerRecord {
    if (deviceRef !== undefined) {
      if (typeof deviceRef !== "string" || deviceRef.trim().length === 0) {
        throw new BridgeError("invalid_argument", "device must be a non-empty id or name");
      }
      const peer = this.findPairedPeer(deviceRef);
      if (!peer) {
        throw new BridgeError("not_paired", `no paired phone matches "${deviceRef}"`, {
          details: { stateDir: this.stateDir },
        });
      }
      return peer;
    }
    const peers = this.peerStore.list();
    if (peers.length === 0) {
      throw new BridgeError("not_paired", "no phone is paired with this PC yet", {
        details: { stateDir: this.stateDir },
      });
    }
    if (peers.length === 1) return peers[0];
    const names = peers.map((peer) => `${peer.device.name} [${peer.device.id}]`).join(", ");
    throw new BridgeError("invalid_argument", `multiple phones are paired (${names}); pass device`);
  }

  private resolveSession(deviceRef?: string): BridgeSession {
    if (this.closed) {
      throw new BridgeError("not_connected", "bridge server is closed");
    }
    this.safety.assertControlAllowed();
    if (deviceRef !== undefined) {
      if (typeof deviceRef !== "string" || deviceRef.trim().length === 0) {
        throw new BridgeError("invalid_argument", "device must be a non-empty id or name");
      }
      const peer = this.findPairedPeer(deviceRef);
      if (!peer) {
        throw new BridgeError("not_paired", `no paired phone matches "${deviceRef}"`, {
          details: { stateDir: this.stateDir },
        });
      }
      const session = this.sessions.get(peer.device.id);
      if (!session || !session.connected) {
        throw new BridgeError("not_connected", `"${peer.device.name}" is paired but not connected`, {
          details: { device: peer.device.id },
        });
      }
      return session;
    }
    const active = [...this.sessions.values()].filter((session) => session.connected);
    if (active.length === 1) return active[0];
    if (active.length > 1) {
      const names = active.map((session) => `${session.peer.device.name} [${session.peerId}]`).join(", ");
      throw new BridgeError("invalid_argument", `multiple phones are connected (${names}); pass device`);
    }
    const peers = this.peerStore.list();
    if (peers.length === 0) {
      throw new BridgeError("not_paired", "no phone is paired with this PC yet", {
        details: { stateDir: this.stateDir },
      });
    }
    if (peers.length === 1) {
      throw new BridgeError("not_connected", `"${peers[0].device.name}" is paired but not connected`, {
        details: { device: peers[0].device.id },
      });
    }
    throw new BridgeError(
      "not_connected",
      "no phone is connected; call bridge_devices, then bridge_connect with a device id or name",
    );
  }

  private describePeer(peer: PairedPeerRecord): BridgeDeviceInfo {
    const id = peer.device.id;
    const session = this.sessions.get(id);
    const cache = this.cacheFor(id);
    const selector = this.selectorFor(id);
    const lan: Array<{ host: string; port: number; source?: string }> = [];
    const seen = new Set<string>();
    const addLan = (host: string, port: number, source?: string) => {
      if (!isValidBridgeHost(host) || !Number.isSafeInteger(port) || port < 1 || port > 65535) return;
      const key = `${host}\0${port}`;
      if (seen.has(key)) return;
      seen.add(key);
      const entry: { host: string; port: number; source?: string } = { host, port };
      if (source !== undefined) entry.source = source;
      lan.push(entry);
    };
    if (peer.lastLan) addLan(peer.lastLan.host, peer.lastLan.port, "lastLan");
    for (const endpoint of peer.endpoints ?? []) {
      if (endpoint.transport === "lan") addLan(endpoint.host, endpoint.port, endpoint.source);
    }
    const adbMetrics = selector.health.lastMetrics("adb");
    const lanMetrics = selector.health.lastMetrics("lan");
    const lastError = this.lastErrors.get(id);
    return {
      device: { ...peer.device },
      fingerprint: peer.fingerprint,
      pairedAt: peer.pairedAt,
      lastSeenAt: peer.lastSeenAt ?? null,
      connected: session?.connected ?? false,
      connection: session ? session.getStatus() : null,
      endpoints: {
        lan,
        adbSerial: peer.adbSerial ?? null,
      },
      transportHealth: {
        adb: {
          recentFailures: selector.health.recentFailures("adb"),
          latencyMs: adbMetrics.latencyMs ?? null,
        },
        lan: {
          recentFailures: selector.health.recentFailures("lan"),
          latencyMs: lanMetrics.latencyMs ?? null,
        },
      },
      latestSeq: cache.latestSeq,
      latestChangeSeq: cache.latestChangeSeq,
      latestSnapshotSeq: cache.latestSnapshotSeq,
      snapshot: cache.getSnapshotMeta(),
      screenshot: cache.getScreenshotMeta(),
      eventCount: cache.eventCount,
      lastError: lastError ? { ...lastError } : null,
    };
  }

  listDevices(): BridgeDevicesResult {
    return {
      stateDir: this.stateDir,
      adb: {
        enabled: this.adbEnabled,
        available: this.lastAdbAvailable,
        error: this.lastAdbError,
      },
      devices: this.peerStore.list().map((peer) => this.describePeer(peer)),
    };
  }

  private async buildEndpoints(
    peer: PairedPeerRecord,
    options: BuildEndpointOptions,
  ): Promise<BuiltEndpoints> {
    const adb: BridgeEndpoint[] = [];
    const lan: BridgeEndpoint[] = [];
    const notes: string[] = [];

    const seenLan = new Set<string>();
    const addLan = (host: string, port: number, source: string, stored = false) => {
      if (!isValidBridgeHost(host) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
        if (stored) notes.push("ignored an invalid stored LAN endpoint");
        return;
      }
      const key = `${host}\0${port}`;
      if (seenLan.has(key)) return;
      seenLan.add(key);
      lan.push({ kind: "lan", host, port, source });
    };

    if (options.manual) addLan(options.manual.host, options.manual.port, "manual");
    if (peer.lastLan) addLan(peer.lastLan.host, peer.lastLan.port, "paired", true);
    for (const endpoint of peer.endpoints ?? []) {
      if (endpoint.transport === "lan") {
        addLan(endpoint.host, endpoint.port, endpoint.source ?? "paired", true);
      }
    }

    if (options.preference !== "lan" && this.adbEnabled) {
      let serials: string[] = [];
      if (options.serial !== undefined) {
        serials = [options.serial];
      } else if (peer.adbSerial !== undefined) {
        serials = [peer.adbSerial];
      } else {
        try {
          const probe = await probeAdb(this.adbRunner);
          this.lastAdbAvailable = probe.adbAvailable;
          this.lastAdbError = probe.error ?? null;
          if (!probe.adbAvailable) {
            notes.push(`adb unavailable: ${probe.error ?? "adb not found"}`);
          } else {
            serials = probe.devices.filter((device) => device.authorized).map((device) => device.serial);
            if (serials.length === 0) notes.push("no authorized ADB device is connected");
          }
        } catch (error) {
          const mapped = toBridgeError(error, "adb_unavailable");
          this.lastAdbAvailable = false;
          this.lastAdbError = mapped.message;
          notes.push(`adb probe failed: ${mapped.message}`);
        }
      }

      for (const serial of serials) {
        try {
          const tunnel = await this.adbManager.allocateForward(serial, this.adbDevicePort);
          adb.push({
            kind: "adb",
            host: "127.0.0.1",
            port: tunnel.allocatedPort,
            serial,
            source: "adb",
            tunnel,
          });
        } catch (error) {
          const mapped = toBridgeError(error, "adb_unavailable");
          notes.push(`adb tunnel for ${serial} failed: ${mapped.message}`);
          this.lastAdbError = mapped.message;
        }
      }
    }

    return { adb, lan, notes };
  }

  private async releaseTunnel(tunnel?: AdbTunnel): Promise<void> {
    if (!tunnel) return;
    if (this.releasedTunnels.has(tunnel)) return;
    this.releasedTunnels.add(tunnel);
    try {
      await this.adbManager.release(tunnel);
    } catch (error) {
      this.lastAdbError = toBridgeError(error, "adb_unavailable").message;
    }
  }

  private scheduleTunnelRelease(tunnel?: AdbTunnel): void {
    if (!tunnel) return;
    const task = this.releaseTunnel(tunnel);
    this.pendingTunnelReleases.add(task);
    void task.finally(() => this.pendingTunnelReleases.delete(task));
  }

  private buildConnectFailureError(
    peer: PairedPeerRecord,
    preference: TransportPreference,
    failures: Array<{ endpoint: BridgeEndpoint; error: BridgeError }>,
    notes: string[],
  ): BridgeError {
    const noteText = notes.length > 0 ? ` Notes: ${notes.join("; ")}` : "";
    if (failures.length === 0) {
      if (preference === "adb") {
        return new BridgeError(
          "adb_unavailable",
          `no ADB endpoint is available for "${peer.device.name}".${noteText}`,
          { details: { notes } },
        );
      }
      return new BridgeError(
        "unreachable",
        `no LAN or ADB endpoint is known for "${peer.device.name}".${noteText}`,
        { details: { notes } },
      );
    }
    const attempts = failures.map(({ endpoint, error }) => ({
      kind: endpoint.kind,
      host: endpoint.host,
      port: endpoint.port,
      ...(endpoint.serial !== undefined ? { serial: endpoint.serial } : {}),
      code: error.code,
      reason: error.reason ?? null,
      message: error.message.length > 300 ? `${error.message.slice(0, 300)}...` : error.message,
    }));
    const priority: BridgeErrorCode[] = [
      "permission_denied",
      "fingerprint_mismatch",
      "protocol_error",
      "timeout",
    ];
    for (const code of priority) {
      const matches = failures.filter((failure) => failure.error.code === code);
      if (matches.length === 0) continue;
      if (code === "timeout" && matches.length !== failures.length) continue;
      const first = matches[0].error;
      return new BridgeError(code, first.message, {
        ...(first.hint !== undefined ? { hint: first.hint } : {}),
        details: { attempts, notes },
      });
    }
    const summary = failures
      .map(({ endpoint, error }) => {
        const text = error.message.length > 200 ? `${error.message.slice(0, 200)}...` : error.message;
        return `${describeBridgeEndpoint(endpoint)}: ${text}`;
      })
      .join("; ");
    return new BridgeError("unreachable", `could not connect to "${peer.device.name}": ${summary}.${noteText}`, {
      details: { attempts, notes },
    });
  }

  async connect(deviceRef?: string, options: BridgeConnectOptions = {}): Promise<BridgeConnectResult> {
    if (this.closed) {
      throw new BridgeError("not_connected", "bridge server is closed");
    }
    this.safety.assertControlAllowed();
    const preference = options.transport ?? "auto";
    if (preference !== "auto" && preference !== "adb" && preference !== "lan") {
      throw new BridgeError("invalid_argument", 'transport must be "auto", "adb", or "lan"');
    }
    const timeoutMs = options.timeoutMs ?? this.connectTimeoutMs;
    ensureIntegerOption("timeoutMs", timeoutMs, 100, 60_000);

    let manual: { host: string; port: number } | undefined;
    if ((options.host === undefined) !== (options.port === undefined)) {
      throw new BridgeError("invalid_argument", "provide both host and port for a manual endpoint");
    }
    if (options.host !== undefined || options.port !== undefined) {
      manual = validateBridgeEndpoint(options.host, options.port, "manual endpoint");
    }
    if (options.serial !== undefined) {
      if (
        typeof options.serial !== "string" ||
        options.serial.trim().length === 0 ||
        /[\s\u0000]/.test(options.serial)
      ) {
        throw new BridgeError("invalid_argument", "serial must be a non-empty ADB serial without whitespace");
      }
    }
    const includeScreenshots = options.includeScreenshots ?? this.defaultIncludeScreenshots;
    if (typeof includeScreenshots !== "boolean") {
      throw new BridgeError("invalid_argument", "includeScreenshots must be a boolean");
    }
    const maxFps = ensureIntegerOption("maxFps", options.maxFps ?? this.defaultMaxFps, 1, BRIDGE_MAX_FPS_LIMIT);
    const maxEvents = ensureIntegerOption(
      "maxEvents",
      options.maxEvents ?? this.defaultMaxEvents,
      1,
      BRIDGE_MAX_EVENTS_LIMIT,
    );

    const peer = this.resolvePeerForConnect(deviceRef);
    const existing = this.sessions.get(peer.device.id);
    if (existing) {
      this.eyeService.closeForSession(existing);
      this.sessions.delete(peer.device.id);
      existing.close();
      await this.releaseTunnel(existing.tunnel);
    }
    const cache = this.cacheFor(peer.device.id);
    cache.setMaxEvents(maxEvents);
    cache.beginSession();
    const selector = this.selectorFor(peer.device.id);
    const built = await this.buildEndpoints(peer, { preference, manual, serial: options.serial });

    const failures: Array<{ endpoint: BridgeEndpoint; error: BridgeError }> = [];
    const live = new Map<
      TransportKind,
      { prepared: Awaited<ReturnType<typeof openBridgeConnection>>; endpoint: BridgeEndpoint }
    >();
    const forcedKind = preference === "auto" ? undefined : (preference as TransportKind);
    const kinds: TransportKind[] = forcedKind !== undefined ? [forcedKind] : ["adb", "lan"];
    for (const kind of kinds) {
      const endpoints = kind === "adb" ? built.adb : built.lan;
      for (const endpoint of endpoints) {
        try {
          const prepared = await openBridgeConnection({
            endpoint,
            identity: this.identity,
            device: this.device,
            pinnedFingerprint: peer.fingerprint,
            transport: this.transport,
            timeoutMs,
            capabilities: this.defaultCapabilities,
          });
          live.set(kind, { prepared, endpoint });
          break;
        } catch (error) {
          const mapped = toBridgeError(error, "unreachable");
          failures.push({ endpoint, error: mapped });
          await this.releaseTunnel(endpoint.tunnel);
        }
      }
      const liveEndpoint = live.get(kind)?.endpoint;
      for (const endpoint of endpoints) {
        if (endpoint !== liveEndpoint) await this.releaseTunnel(endpoint.tunnel);
      }
      if (!live.has(kind) && endpoints.length > 0) selector.markFailure(kind);
    }

    if (live.size === 0) {
      const error = this.buildConnectFailureError(peer, preference, failures, built.notes);
      this.lastErrors.set(peer.device.id, { code: error.code, message: error.message, at: this.now() });
      throw error;
    }

    const candidates: TransportCandidate[] = (["adb", "lan"] as TransportKind[]).map((kind) => {
      const entry = live.get(kind);
      const candidate: TransportCandidate = {
        kind,
        available: entry !== undefined,
        recentFailures: selector.health.recentFailures(kind),
      };
      if (entry !== undefined) candidate.latencyMs = entry.prepared.latencyMs;
      return candidate;
    });
    const selection = selector.choose(candidates, 0, preference);
    if (selection === null) {
      for (const entry of live.values()) {
        entry.prepared.stream.close();
        await this.releaseTunnel(entry.endpoint.tunnel);
      }
      const error = this.buildConnectFailureError(peer, preference, failures, built.notes);
      this.lastErrors.set(peer.device.id, { code: error.code, message: error.message, at: this.now() });
      throw error;
    }
    const chosen = live.get(selection.kind);
    if (chosen === undefined) {
      for (const entry of live.values()) {
        entry.prepared.stream.close();
        await this.releaseTunnel(entry.endpoint.tunnel);
      }
      throw new BridgeError("internal_error", "transport selection chose a connection that was not probed");
    }
    for (const [kind, entry] of live) {
      if (kind === selection.kind) continue;
      entry.prepared.stream.close();
      await this.releaseTunnel(entry.endpoint.tunnel);
    }
    selector.markSuccess(selection.kind, { latencyMs: chosen.prepared.latencyMs });

    let session: BridgeSession;
    try {
      session = await BridgeSession.start({
        peer,
        prepared: chosen.prepared,
        cache,
        includeScreenshots,
        maxFps,
        maxEvents,
        actionTimeoutMs: this.actionTimeoutMs,
        captureTimeoutMs: this.captureTimeoutMs,
        initialSnapshotTimeoutMs: this.initialSnapshotTimeoutMs,
        ...(chosen.endpoint.tunnel !== undefined ? { tunnel: chosen.endpoint.tunnel } : {}),
        onClosed: (closedSession, error) => {
          this.handleSessionClosed(closedSession, error);
        },
        now: this.now,
      });
    } catch (error) {
      chosen.prepared.stream.close();
      await this.releaseTunnel(chosen.endpoint.tunnel);
      selector.markFailure(selection.kind);
      const mapped = toBridgeError(error, "unreachable");
      this.lastErrors.set(peer.device.id, { code: mapped.code, message: mapped.message, at: this.now() });
      throw mapped;
    }

    this.sessions.set(peer.device.id, session);
    this.lastErrors.delete(peer.device.id);
    void this.peerStore.update(peer.device.id, { lastSeenAt: this.now() }).catch(() => {});
    const status = session.getStatus();
    return {
      device: { ...peer.device },
      fingerprint: peer.fingerprint,
      connected: true,
      transport: status.transport,
      endpoint: status.endpoint,
      latencyMs: status.latencyMs,
      phone: status.phone,
      latestSeq: status.latestSeq,
      latestChangeSeq: status.latestChangeSeq,
      latestSnapshotSeq: status.latestSnapshotSeq,
      snapshot: status.snapshot,
    };
  }

  private handleSessionClosed(session: BridgeSession, error: BridgeError | null): void {
    this.eyeService.closeForSession(session, error ?? undefined);
    if (this.sessions.get(session.peerId) === session) {
      this.sessions.delete(session.peerId);
    }
    if (error !== null) {
      this.lastErrors.set(session.peerId, {
        code: error.code,
        message: error.message,
        at: this.now(),
      });
      this.selectorFor(session.peerId).markFailure(session.transportKind);
    }
    this.scheduleTunnelRelease(session.tunnel);
  }

  async disconnect(deviceRef?: string): Promise<BridgeDisconnectResult> {
    if (this.closed) return { disconnected: [], activeConnections: 0 };
    const targets: BridgeSession[] = [];
    if (deviceRef !== undefined) {
      if (typeof deviceRef !== "string" || deviceRef.trim().length === 0) {
        throw new BridgeError("invalid_argument", "device must be a non-empty id or name");
      }
      const peer = this.findPairedPeer(deviceRef);
      if (!peer) {
        throw new BridgeError("not_paired", `no paired phone matches "${deviceRef}"`, {
          details: { stateDir: this.stateDir },
        });
      }
      const session = this.sessions.get(peer.device.id);
      if (session) targets.push(session);
    } else {
      targets.push(...this.sessions.values());
    }
    const disconnected: Array<{ id: string; name: string }> = [];
    for (const session of targets) {
      this.eyeService.closeForSession(session);
      if (this.sessions.get(session.peerId) === session) {
        this.sessions.delete(session.peerId);
      }
      session.close();
      await this.releaseTunnel(session.tunnel);
      disconnected.push({ id: session.peerId, name: session.peer.device.name });
    }
    return {
      disconnected,
      activeConnections: [...this.sessions.values()].filter((session) => session.connected).length,
    };
  }

  getSnapshot(deviceRef?: string): BridgeSnapshotResult {
    const session = this.resolveSession(deviceRef);
    const snapshot = session.cache.getSnapshot();
    if (snapshot === null) {
      throw new BridgeError("no_snapshot", "connected device has no snapshot cached yet");
    }
    return {
      device: { ...session.peer.device },
      snapshot,
      nodeCount: snapshot.nodes.length,
      diffApplied: session.cache.snapshotWasDiff,
      latestSeq: session.cache.latestSeq,
    };
  }

  async waitForChange(deviceRef: string | undefined, sinceSeq: number, timeoutMs = 15_000): Promise<BridgeWaitToolResult> {
    const session = this.resolveSession(deviceRef);
    const result = await session.waitForChange(sinceSeq, timeoutMs);
    return { device: { ...session.peer.device }, ...result };
  }

  eventsSince(deviceRef: string | undefined, sinceSeq: number): BridgeEventsResult {
    const session = this.resolveSession(deviceRef);
    const slice = session.cache.eventsSince(sinceSeq);
    return { device: { ...session.peer.device }, ...slice };
  }

  /** Current streaming subscription for the connected session. */
  getSessionSubscription(deviceRef?: string): BridgeSessionSubscription {
    return this.resolveSession(deviceRef).getSubscription();
  }

  /** Update streaming options on the connected session (repeat subscribe). */
  async setSessionSubscription(
    deviceRef: string | undefined,
    options: { includeScreenshots?: boolean; maxFps?: number; maxEvents?: number },
  ): Promise<BridgeSessionSubscription> {
    return this.resolveSession(deviceRef).setSubscription(options);
  }

  /** Observe resolved stream updates (snapshot, event, screenshot) from the connected session. */
  addSessionListener(deviceRef: string | undefined, listener: (update: BridgeSessionUpdate) => void): () => void {
    return this.resolveSession(deviceRef).addListener(listener);
  }

  /** Send one validated action through the safety choke point (kill switch, package guard, rate limit, audit). */
  async act(deviceRef: string | undefined, input: BridgeActionInput): Promise<BridgeActionResponse> {
    return this.runAction(deviceRef, input);
  }

  async screenshot(deviceRef?: string): Promise<BridgeScreenshotResult> {
    const session = this.resolveSession(deviceRef);
    const entry = await session.captureScreenshot();
    const meta = session.cache.getScreenshotMeta();
    if (meta === null) {
      throw new BridgeError("internal_error", "screenshot cache was empty after capture");
    }
    return { device: { ...session.peer.device }, screenshot: entry, meta };
  }

  private async runAction(deviceRef: string | undefined, input: BridgeActionInput): Promise<BridgeActionResponse> {
    const session = this.resolveSession(deviceRef);
    const result = await this.controlledAction(session, input);
    return { device: { ...session.peer.device }, result };
  }

  /**
   * Gate v1.2 actions on the connected phone's advertised hello capabilities
   * before any safety check or send: an unadvertised action would be a fatal
   * protocol_error on the phone, which closes the connection.
   */
  private assertActionCapability(session: BridgeSession, input: BridgeActionInput): void {
    if (!isBridgeV12Action(input.action)) return;
    const capability = bridgeActionCapability(input.action);
    if (capability === null) return;
    if (session.phoneHello.capabilities.includes(capability)) return;
    throw new BridgeError(
      "unsupported",
      `the connected phone did not advertise "${capability}", so ${input.action} was not sent`,
      {
        reason: capability,
        details: { action: input.action, capability },
        hint: `The phone must support Agent Bridge v1.2 ${capability}. Use tap/type to reach the same screen, or update the Clopsie app on the phone.`,
      },
    );
  }

  /**
   * Single choke point for every action the PC sends (bridge tools and Eye):
   * capability gate, kill switch, sensitive-package guard, per-device rate
   * limit, then the audit log for the sent action and its result.
   */
  private async controlledAction(
    session: BridgeSession,
    input: BridgeActionInput,
    options: { recordEyeAction?: boolean } = {},
  ): Promise<BridgeActionResult> {
    const recordEyeAction = options.recordEyeAction !== false;
    this.assertActionCapability(session, input);
    const targetNode = input.ref !== undefined ? session.cache.findNode(input.ref) : null;
    const snapshot = session.cache.getSnapshot();
    const context = this.safety.beginAction(session.peer.device, input, {
      ...(snapshot !== null ? { snapshotPackage: snapshot.package } : {}),
      ...(targetNode !== null && targetNode.package !== undefined
        ? { targetPackage: targetNode.package }
        : {}),
      ...(input.action === "launchApp" && input.package !== undefined
        ? { launchPackage: input.package }
        : {}),
    });
    try {
      const result = await session.queueAction(input);
      this.safety.recordResult(context, { ok: true, code: "ok", elapsedMs: result.elapsedMs });
      if (recordEyeAction) this.eyeService.recordBridgeAction(session.peerId, input, true);
      return result;
    } catch (error) {
      const mapped = toBridgeError(error);
      const detail =
        typeof mapped.details?.code === "string" ? mapped.details.code : undefined;
      this.safety.recordResult(context, {
        ok: false,
        code: mapped.code,
        ...(detail !== undefined ? { detail } : {}),
      });
      if (recordEyeAction) {
        this.eyeService.recordBridgeAction(
          session.peerId,
          input,
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
  }

  /** Engage the local kill switch: block all actions and disconnect active control sessions. */
  async engageKillSwitch(reason?: string): Promise<BridgeKillSwitchResult> {
    const killSwitch = this.safety.engageKillSwitch(reason);
    const disconnected = await this.disconnect();
    return { killSwitch, ...disconnected };
  }

  /** Release the local kill switch. It does not reconnect; call bridge_connect again. */
  releaseKillSwitch(): BridgeKillSwitchState {
    return this.safety.releaseKillSwitch();
  }

  getKillSwitch(): BridgeKillSwitchState {
    return this.safety.killSwitch;
  }

  private requireEyeAttachment(deviceRef?: string): { daemon: EyeDaemon; session: BridgeSession } {
    if (this.closed) {
      throw new BridgeError("not_connected", "bridge server is closed");
    }
    if (deviceRef !== undefined) {
      if (typeof deviceRef !== "string" || deviceRef.trim().length === 0) {
        throw new BridgeError("invalid_argument", "device must be a non-empty id or name");
      }
      const peer = this.findPairedPeer(deviceRef);
      if (!peer) {
        throw new BridgeError("not_paired", `no paired phone matches "${deviceRef}"`, {
          details: { stateDir: this.stateDir },
        });
      }
      const attachment = this.eyeService.get(peer.device.id);
      if (attachment === null) {
        throw new BridgeError("eye_not_started", `Eye daemon is not running for "${peer.device.name}"`, {
          hint: "Call eye_start for the connected phone, then retry.",
          details: { device: peer.device.id },
        });
      }
      return attachment;
    }
    const active = this.eyeService.list();
    if (active.length === 1) return active[0];
    if (active.length > 1) {
      const names = active
        .map((entry) => `${entry.session.peer.device.name} [${entry.peerId}]`)
        .join(", ");
      throw new BridgeError("invalid_argument", `multiple Eye daemons are running (${names}); pass device`);
    }
    throw new BridgeError("eye_not_started", "Eye daemon is not running", {
      hint: "Call bridge_connect, then eye_start to start the Eye daemon.",
    });
  }

  async eyeStart(deviceRef?: string, options: EyeStartOptions = {}): Promise<EyeStartResult> {
    const session = this.resolveSession(deviceRef);
    return this.eyeService.start(session, options);
  }

  eyeStop(deviceRef?: string): EyeStopResult {
    if (this.closed) return { stopped: [], activeDaemons: 0 };
    if (deviceRef !== undefined) {
      if (typeof deviceRef !== "string" || deviceRef.trim().length === 0) {
        throw new BridgeError("invalid_argument", "device must be a non-empty id or name");
      }
      const peer = this.findPairedPeer(deviceRef);
      if (!peer) {
        throw new BridgeError("not_paired", `no paired phone matches "${deviceRef}"`, {
          details: { stateDir: this.stateDir },
        });
      }
      const item = this.eyeService.stop(peer.device.id);
      return {
        stopped: item !== null ? [item] : [],
        activeDaemons: this.eyeService.count(),
      };
    }
    const stopped = this.eyeService.stopAll();
    return { stopped, activeDaemons: this.eyeService.count() };
  }

  eyeStatus(deviceRef?: string): EyeStatusResult {
    if (deviceRef !== undefined) {
      if (typeof deviceRef !== "string" || deviceRef.trim().length === 0) {
        throw new BridgeError("invalid_argument", "device must be a non-empty id or name");
      }
      const peer = this.findPairedPeer(deviceRef);
      if (!peer) {
        throw new BridgeError("not_paired", `no paired phone matches "${deviceRef}"`, {
          details: { stateDir: this.stateDir },
        });
      }
      const attachment = this.eyeService.get(peer.device.id);
      if (attachment === null) {
        return {
          running: false,
          device: { ...peer.device },
          fingerprint: peer.fingerprint,
          daemon: null,
          activeDaemons: this.eyeService.count(),
        };
      }
      return {
        running: true,
        device: { ...attachment.session.peer.device },
        fingerprint: attachment.session.peer.fingerprint,
        daemon: attachment.daemon.status(),
        activeDaemons: this.eyeService.count(),
      };
    }
    const active = this.eyeService.list();
    if (active.length === 0) {
      return { running: false, device: null, fingerprint: null, daemon: null, activeDaemons: 0 };
    }
    if (active.length > 1) {
      const names = active
        .map((entry) => `${entry.session.peer.device.name} [${entry.peerId}]`)
        .join(", ");
      throw new BridgeError("invalid_argument", `multiple Eye daemons are running (${names}); pass device`);
    }
    const attachment = active[0];
    return {
      running: true,
      device: { ...attachment.session.peer.device },
      fingerprint: attachment.session.peer.fingerprint,
      daemon: attachment.daemon.status(),
      activeDaemons: 1,
    };
  }

  eyeState(deviceRef?: string): EyeStateToolResult {
    const attachment = this.requireEyeAttachment(deviceRef);
    return {
      device: { ...attachment.session.peer.device },
      state: attachment.daemon.getState(),
    };
  }

  async eyeWatch(deviceRef?: string, options: EyeWatchOptions = {}): Promise<EyeWatchToolResult> {
    const attachment = this.requireEyeAttachment(deviceRef);
    const result = await attachment.daemon.watch(options);
    return { device: { ...attachment.session.peer.device }, ...result };
  }

  async eyeAct(
    deviceRef: string | undefined,
    input: EyeActInput | Record<string, unknown>,
  ): Promise<EyeActToolResult> {
    const attachment = this.requireEyeAttachment(deviceRef);
    const result = await attachment.daemon.act(input, (actionInput) =>
      this.controlledAction(attachment.session, actionInput, { recordEyeAction: false }),
    );
    return { device: { ...attachment.session.peer.device }, ...result };
  }

  eyeClip(deviceRef?: string, options: EyeClipOptions = {}): EyeClipToolResult {
    const attachment = this.requireEyeAttachment(deviceRef);
    const result = attachment.daemon.clip(options);
    return { device: { ...attachment.session.peer.device }, ...result };
  }

  async eyeVideo(deviceRef?: string, options: EyeVideoOptions = {}): Promise<EyeVideoToolResult> {
    const attachment = this.requireEyeAttachment(deviceRef);
    const result = await attachment.daemon.exportVideo(options);
    return { device: { ...attachment.session.peer.device }, ...result };
  }

  async eyeAsk(
    deviceRef: string | undefined,
    question: string,
    options: EyeAskOptions = {},
  ): Promise<EyeAskToolResult> {
    const attachment = this.requireEyeAttachment(deviceRef);
    const result = await attachment.daemon.ask(question, options);
    return { device: { ...attachment.session.peer.device }, ...result };
  }

  tap(deviceRef: string | undefined, target: { ref?: string; x?: number; y?: number }): Promise<BridgeActionResponse> {
    const input: BridgeActionInput = { action: "tap" };
    if (target.ref !== undefined) input.ref = target.ref;
    if (target.x !== undefined) input.x = target.x;
    if (target.y !== undefined) input.y = target.y;
    return this.runAction(deviceRef, input);
  }

  longPress(
    deviceRef: string | undefined,
    target: { ref?: string; x?: number; y?: number; durationMs?: number },
  ): Promise<BridgeActionResponse> {
    const input: BridgeActionInput = { action: "longPress" };
    if (target.ref !== undefined) input.ref = target.ref;
    if (target.x !== undefined) input.x = target.x;
    if (target.y !== undefined) input.y = target.y;
    if (target.durationMs !== undefined) input.durationMs = target.durationMs;
    return this.runAction(deviceRef, input);
  }

  swipe(
    deviceRef: string | undefined,
    params: { x1: number; y1: number; x2: number; y2: number; durationMs?: number },
  ): Promise<BridgeActionResponse> {
    const input: BridgeActionInput = {
      action: "swipe",
      x: [params.x1, params.x2],
      y: [params.y1, params.y2],
    };
    if (params.durationMs !== undefined) input.durationMs = params.durationMs;
    return this.runAction(deviceRef, input);
  }

  typeText(deviceRef: string | undefined, params: { text: string; ref?: string }): Promise<BridgeActionResponse> {
    const input: BridgeActionInput = { action: "type", text: params.text };
    if (params.ref !== undefined) input.ref = params.ref;
    return this.runAction(deviceRef, input);
  }

  pressKey(deviceRef: string | undefined, key: "back" | "home" | "recents"): Promise<BridgeActionResponse> {
    if (key !== "back" && key !== "home" && key !== "recents") {
      throw new BridgeError("invalid_argument", 'key must be "back", "home", or "recents"');
    }
    return this.runAction(deviceRef, { action: key as BridgeActionName });
  }

  status(): BridgeStatus {
    const devices = this.listDevices();
    const safety = this.safety.status();
    return {
      contractVersion: BRIDGE_PROTOCOL_VERSION,
      defaultPort: BRIDGE_DEFAULT_PORT,
      server: {
        device: { ...this.device },
        fingerprint: this.fingerprint,
        stateDir: this.stateDir,
        version: this.version,
      },
      adb: devices.adb,
      activeConnections: devices.devices.filter((device) => device.connected).length,
      devices: devices.devices,
      killSwitch: safety.killSwitch,
      rateLimit: safety.rateLimit,
      sensitivePackages: safety.sensitivePackages,
      audit: safety.audit,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.eyeService.closeAll(
      new BridgeError("connection_closed", "bridge server closed; Eye daemon stopped", {
        hint: "Restart the bridge server and call eye_start again.",
      }),
    );
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    for (const session of sessions) {
      session.close();
      await this.releaseTunnel(session.tunnel);
    }
    await Promise.all([...this.pendingTunnelReleases]);
    try {
      await this.adbManager.releaseAll();
    } catch (error) {
      this.lastAdbError = toBridgeError(error, "adb_unavailable").message;
    }
    await this.safety.close();
  }
}
