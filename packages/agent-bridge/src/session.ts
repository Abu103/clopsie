/**
 * Active Agent Bridge connection for one paired phone: handshake, subscribe,
 * event-driven waiters, serialized actions with result correlation, capture,
 * and cached state updates.
 */

import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import type {
  AdbTunnel,
  DeviceIdentity,
  LinkDevice,
  PairedPeerRecord,
  TransportKind,
} from "@clopsie/link-core";
import type { BridgeEndpoint } from "./endpoint.js";
import { BridgeError, toBridgeError, type BridgeErrorCode } from "./errors.js";
import { BridgeFrameStream } from "./frame-stream.js";
import {
  BRIDGE_PC_DEFAULT_CAPABILITIES,
  BRIDGE_PROTOCOL_VERSION,
  type BridgeActionMessage,
  type BridgeActionName,
  type BridgeActionResult,
  type BridgeActionResultMessage,
  type BridgeErrorMessage,
  type BridgeEventMessage,
  type BridgeHelloMessage,
  type BridgeMessage,
  type BridgeResolvedSnapshot,
  type BridgeScrollDirection,
  type BridgeShadeMode,
  type BridgeWaitResult,
} from "./protocol.js";
import type {
  BridgePeerCache,
  BridgeScreenshotEntry,
  BridgeScreenshotMeta,
  BridgeSnapshotMeta,
} from "./state.js";
import type { BridgeTransport } from "./transport.js";
import { validateBridgeMessage } from "./validation.js";

export interface BridgeActionInput {
  action: BridgeActionName;
  ref?: string;
  x?: number | [number, number];
  y?: number | [number, number];
  text?: string;
  durationMs?: number;
  direction?: BridgeScrollDirection;
  /** v1.2 launchApp target package. */
  package?: string;
  /** v1.2 openUrl target. */
  url?: string;
  /** v1.2 notificationShade mode. */
  mode?: BridgeShadeMode;
}

export interface PreparedBridgeConnection {
  stream: BridgeFrameStream;
  endpoint: BridgeEndpoint;
  phoneHello: BridgeHelloMessage;
  latencyMs: number;
  /** Capabilities this PC advertised in its hello. */
  localCapabilities: string[];
}

export interface OpenBridgeConnectionOptions {
  endpoint: BridgeEndpoint;
  identity: DeviceIdentity;
  device: LinkDevice;
  pinnedFingerprint: string;
  transport: BridgeTransport;
  timeoutMs: number;
  capabilities?: readonly string[];
}

export type BridgeSessionUpdate =
  | { type: "snapshot"; snapshot: BridgeResolvedSnapshot }
  | { type: "event"; event: BridgeEventMessage }
  | { type: "screenshot"; screenshot: BridgeScreenshotEntry };

export interface BridgeSessionSubscription {
  includeScreenshots: boolean;
  maxFps: number;
  maxEvents: number;
}

export interface BridgeConnectionStatus {
  connected: boolean;
  transport: TransportKind;
  endpoint: { kind: TransportKind; host: string; port: number; serial?: string; source?: string };
  latencyMs: number;
  phone: { protocol: number; device: LinkDevice; capabilities: string[] };
  subscription: BridgeSessionSubscription;
  latestSeq: number;
  latestChangeSeq: number;
  latestSnapshotSeq: number | null;
  snapshot: BridgeSnapshotMeta | null;
  screenshot: BridgeScreenshotMeta | null;
  eventCount: number;
  actionQueueDepth: number;
  pendingActions: number;
  lastRemoteError: { code: string; message: string; at: number } | null;
}

function protocolError(message: string, reason: string): BridgeError {
  return new BridgeError("protocol_error", message, { reason });
}

function nextWithTimeout(stream: BridgeFrameStream, timeoutMs: number, message: string): Promise<BridgeMessage> {
  return new Promise<BridgeMessage>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new BridgeError("timeout", message, { reason: "handshake_timeout" }));
    }, Math.max(1, timeoutMs));
    stream.nextMessage().then(
      (frame) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(frame);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(toBridgeError(error, "connection_closed"));
      },
    );
  });
}

/**
 * Replace C0/C1 control characters (NUL, ESC, CR, LF, DEL, ...) in phone-supplied
 * text with single spaces and collapse whitespace runs, so the text cannot forge
 * log lines, terminal output, or MCP results before embedding, and deleted
 * control characters cannot glue adjacent words together.
 */
function stripControlChars(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Capture id at the start of a phone capture error message. The phone cannot
 * put the id in a structured error field, so a capture failure is answered as
 * "capture <id>: <message>" (worker failure) or "capture <id> refused:
 * <message>" (session refusal). The PC only issues randomUUID() capture ids, so
 * requiring that exact shape keeps prose such as "capture failed: ..." from
 * being mistaken for a capture answer.
 */
const CAPTURE_ERROR_MESSAGE_PATTERN =
  /^capture ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::|\s+refused:)/i;

/** Extract the capture id from a phone capture error message, or null. */
export function captureIdFromErrorMessage(message: string): string | null {
  return CAPTURE_ERROR_MESSAGE_PATTERN.exec(stripControlChars(message))?.[1] ?? null;
}

/** Map a phone-sent error message to an actionable BridgeError. */
export function mapRemoteError(message: Pick<BridgeErrorMessage, "code" | "message">): BridgeError {
  const remoteCode = stripControlChars(message.code).slice(0, 64);
  const lower = remoteCode.toLowerCase();
  const text = stripControlChars(message.message).slice(0, 512);
  let code: BridgeErrorCode = "remote_error";
  let hint: string | undefined;
  if (
    lower === "unpaired" ||
    lower === "not_paired" ||
    lower === "permission_denied" ||
    lower === "forbidden" ||
    lower === "unauthorized"
  ) {
    code = "permission_denied";
    hint = "Pair this PC in Clopsie Link, enable the Clopsie accessibility service on the phone, then retry bridge_connect.";
  } else if (lower === "timeout") {
    code = "timeout";
  } else if (lower === "stale_ref") {
    code = "stale_ref";
  } else if (lower === "fingerprint_mismatch") {
    code = "fingerprint_mismatch";
  } else if (lower === "action_failed") {
    code = "action_failed";
  } else if (
    lower === "protocol_error" ||
    lower === "invalid_message" ||
    lower === "unsupported_protocol" ||
    lower === "snapshot_diff_mismatch" ||
    lower === "stale_diff"
  ) {
    code = "protocol_error";
  }
  return new BridgeError(code, `phone error ${remoteCode}: ${text}`, {
    ...(hint !== undefined ? { hint } : {}),
    details: { remoteCode },
  });
}

export async function exchangeBridgeHello(
  stream: BridgeFrameStream,
  device: LinkDevice,
  capabilities: readonly string[] = BRIDGE_PC_DEFAULT_CAPABILITIES,
  timeoutMs = 8000,
): Promise<{ phoneHello: BridgeHelloMessage; latencyMs: number }> {
  const hello: BridgeHelloMessage = {
    type: "hello",
    protocol: BRIDGE_PROTOCOL_VERSION,
    device,
    capabilities: [...capabilities],
  };
  await stream.send(hello);
  const first = await nextWithTimeout(stream, timeoutMs, `timed out after ${timeoutMs} ms waiting for phone hello`);
  if (first.type === "error") throw mapRemoteError(first);
  if (first.type !== "hello") {
    throw protocolError(`expected hello first, got ${first.type}`, "unexpected_message");
  }
  const phoneHello = first;

  const nonce = randomUUID();
  const startedAt = Date.now();
  await stream.send({ type: "ping", nonce });
  for (;;) {
    const message = await nextWithTimeout(
      stream,
      timeoutMs,
      `timed out after ${timeoutMs} ms waiting for phone pong`,
    );
    if (message.type === "pong") {
      if (message.nonce !== nonce) {
        throw protocolError("phone pong nonce did not match ping nonce", "invalid_pong_nonce");
      }
      return { phoneHello, latencyMs: Math.max(0, Date.now() - startedAt) };
    }
    if (message.type === "error") throw mapRemoteError(message);
    if (message.type === "ping") {
      await stream.send({ type: "pong", nonce: message.nonce });
      continue;
    }
    throw protocolError(`unexpected ${message.type} message during handshake`, "unexpected_message");
  }
}

/** Open a transport, perform the mandatory hello exchange, and measure ping RTT. */
export async function openBridgeConnection(options: OpenBridgeConnectionOptions): Promise<PreparedBridgeConnection> {
  let duplex: Duplex | undefined;
  let stream: BridgeFrameStream | null = null;
  try {
    duplex = await options.transport.open({
      endpoint: options.endpoint,
      identity: options.identity,
      pinnedFingerprint: options.pinnedFingerprint,
      timeoutMs: options.timeoutMs,
    });
    stream = new BridgeFrameStream(duplex);
    const localCapabilities = [...(options.capabilities ?? BRIDGE_PC_DEFAULT_CAPABILITIES)];
    const { phoneHello, latencyMs } = await exchangeBridgeHello(
      stream,
      options.device,
      localCapabilities,
      options.timeoutMs,
    );
    return { stream, endpoint: options.endpoint, phoneHello, latencyMs, localCapabilities };
  } catch (error) {
    if (stream !== null) {
      stream.close();
    } else if (duplex !== undefined) {
      try {
        duplex.destroy();
      } catch {
        // Ignore destroy races.
      }
    }
    if (error instanceof BridgeError) throw error;
    throw toBridgeError(error, "unreachable");
  }
}

interface ChangeWaiter {
  sinceSeq: number;
  resolve: (result: BridgeWaitResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAction {
  actionName: BridgeActionName;
  sentAt: number;
  resolve: (result: BridgeActionResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingCapture {
  id: string;
  resolve: (entry: BridgeScreenshotEntry) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeSessionStartOptions {
  peer: PairedPeerRecord;
  prepared: PreparedBridgeConnection;
  cache: BridgePeerCache;
  includeScreenshots: boolean;
  maxFps: number;
  maxEvents: number;
  actionTimeoutMs: number;
  captureTimeoutMs: number;
  initialSnapshotTimeoutMs: number;
  tunnel?: AdbTunnel;
  onClosed: (session: BridgeSession, error: BridgeError | null) => void;
  now?: () => number;
}

export class BridgeSession {
  readonly peer: PairedPeerRecord;
  readonly peerId: string;
  readonly cache: BridgePeerCache;
  readonly transportKind: TransportKind;
  readonly endpoint: BridgeEndpoint;
  readonly tunnel?: AdbTunnel;
  readonly phoneHello: BridgeHelloMessage;
  readonly latencyMs: number;
  readonly localCapabilities: string[];
  /** Capabilities both peers advertise for phone-to-PC v1.1 fields. */
  readonly receiveCapabilities: string[];
  /** True when both peers advertise capture-id, so capture answers echo captureId. */
  private readonly captureIdNegotiated: boolean;

  private readonly stream: BridgeFrameStream;
  private includeScreenshots: boolean;
  private maxFps: number;
  private maxEvents: number;
  private readonly actionTimeoutMs: number;
  private readonly captureTimeoutMs: number;
  private readonly initialSnapshotTimeoutMs: number;
  private readonly onClosed: (session: BridgeSession, error: BridgeError | null) => void;
  private readonly now: () => number;
  private readonly listeners = new Set<(update: BridgeSessionUpdate) => void>();
  private finished = false;
  private remoteError: { code: string; message: string; at: number } | null = null;
  private readonly timedOutActionIds = new Set<string>();
  private readonly changeWaiters = new Set<ChangeWaiter>();
  private readonly pendingActions = new Map<string, PendingAction>();
  private readonly pendingCaptures: PendingCapture[] = [];
  /** Recently settled capture ids (bounded), so a late duplicate answer is ignored. */
  private readonly settledCaptureIds = new Set<string>();
  private actionChain: Promise<void> = Promise.resolve();
  private actionQueueDepth = 0;

  private constructor(options: BridgeSessionStartOptions) {
    this.peer = options.peer;
    this.peerId = options.peer.device.id;
    this.cache = options.cache;
    this.transportKind = options.prepared.endpoint.kind;
    this.endpoint = options.prepared.endpoint;
    this.phoneHello = options.prepared.phoneHello;
    this.latencyMs = options.prepared.latencyMs;
    this.localCapabilities = [...options.prepared.localCapabilities];
    const localSet = new Set(this.localCapabilities);
    this.receiveCapabilities = this.phoneHello.capabilities.filter((capability) => localSet.has(capability));
    this.captureIdNegotiated = this.receiveCapabilities.includes("capture-id");
    if (options.tunnel !== undefined) this.tunnel = options.tunnel;
    this.stream = options.prepared.stream;
    this.includeScreenshots = options.includeScreenshots;
    this.maxFps = options.maxFps;
    this.maxEvents = options.maxEvents;
    this.actionTimeoutMs = options.actionTimeoutMs;
    this.captureTimeoutMs = options.captureTimeoutMs;
    this.initialSnapshotTimeoutMs = options.initialSnapshotTimeoutMs;
    this.onClosed = options.onClosed;
    this.now = options.now ?? (() => Date.now());
  }

  static async start(options: BridgeSessionStartOptions): Promise<BridgeSession> {
    const session = new BridgeSession(options);
    try {
      await session.subscribeAndAwaitSnapshot();
    } catch (error) {
      session.finished = true;
      session.stream.close();
      throw toBridgeError(error, "unreachable");
    }
    session.startReaderLoop();
    return session;
  }

  get connected(): boolean {
    return !this.finished;
  }

  /** Observe resolved snapshots, events, and screenshots after cache updates. */
  addListener(listener: (update: BridgeSessionUpdate) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitUpdate(update: BridgeSessionUpdate): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(update);
      } catch {
        // Listener failures must never break the phone connection.
      }
    }
  }

  getSubscription(): BridgeSessionSubscription {
    return {
      includeScreenshots: this.includeScreenshots,
      maxFps: this.maxFps,
      maxEvents: this.maxEvents,
    };
  }

  /** Update streaming options on the live connection and send a fresh subscribe message. */
  async setSubscription(options: {
    includeScreenshots?: boolean;
    maxFps?: number;
    maxEvents?: number;
  }): Promise<BridgeSessionSubscription> {
    if (this.finished) {
      throw new BridgeError("not_connected", "device is not connected");
    }
    const candidate: Record<string, unknown> = {
      type: "subscribe",
      includeScreenshots: options.includeScreenshots ?? this.includeScreenshots,
      maxFps: options.maxFps ?? this.maxFps,
      maxEvents: options.maxEvents ?? this.maxEvents,
    };
    let message: BridgeMessage;
    try {
      message = validateBridgeMessage(candidate);
    } catch (error) {
      const mapped = toBridgeError(error, "invalid_argument");
      if (mapped.code === "protocol_error") {
        throw new BridgeError(
          "invalid_argument",
          mapped.message.replace(/^invalid bridge message: /, ""),
          { reason: mapped.reason },
        );
      }
      throw mapped;
    }
    if (message.type !== "subscribe") {
      throw new BridgeError("internal_error", "validated subscribe message has the wrong type");
    }
    await this.stream.send(message);
    this.includeScreenshots = message.includeScreenshots;
    this.maxFps = message.maxFps;
    this.maxEvents = message.maxEvents;
    this.cache.setMaxEvents(message.maxEvents);
    return this.getSubscription();
  }

  private async subscribeAndAwaitSnapshot(): Promise<void> {
    await this.stream.send({
      type: "subscribe",
      includeScreenshots: this.includeScreenshots,
      maxFps: this.maxFps,
      maxEvents: this.maxEvents,
    });
    const deadline = this.now() + this.initialSnapshotTimeoutMs;
    while (!this.cache.hasSnapshot()) {
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        throw new BridgeError(
          "timeout",
          `timed out after ${this.initialSnapshotTimeoutMs} ms waiting for the first snapshot after subscribe`,
          { reason: "initial_snapshot_timeout" },
        );
      }
      const message = await nextWithTimeout(
        this.stream,
        remaining,
        `timed out after ${this.initialSnapshotTimeoutMs} ms waiting for the first snapshot after subscribe`,
      );
      await this.handleMessage(message, true);
    }
  }

  private startReaderLoop(): void {
    void this.readLoop();
  }

  private async readLoop(): Promise<void> {
    try {
      while (!this.finished) {
        const message = await this.stream.nextMessage();
        await this.handleMessage(message, false);
      }
    } catch (error) {
      if (this.finished) return;
      this.fail(toBridgeError(error, "connection_closed"));
    }
  }

  private async handleMessage(message: BridgeMessage, strictRemoteError: boolean): Promise<void> {
    // Frames are decoded structurally; enforce negotiated capabilities here.
    message = validateBridgeMessage(message, { capabilities: this.receiveCapabilities });
    switch (message.type) {
      case "snapshot": {
        const snapshot = this.cache.applySnapshot(message);
        this.notifyChangeWaiters();
        this.emitUpdate({ type: "snapshot", snapshot });
        return;
      }
      case "event": {
        this.cache.addEvent(message);
        this.notifyChangeWaiters();
        this.emitUpdate({ type: "event", event: message });
        return;
      }
      case "screenshot": {
        let matchedIndex = -1;
        if (message.captureId !== undefined) {
          matchedIndex = this.pendingCaptures.findIndex((waiter) => waiter.id === message.captureId);
          if (matchedIndex < 0) {
            // A frame for a capture that already settled (answer, error, or
            // timeout) is a late answer: cache it like any frame, but never
            // throw or resolve the same capture twice. A capture id this PC
            // never issued stays a protocol error.
            if (!this.settledCaptureIds.delete(message.captureId)) {
              throw protocolError(
                `screenshot captureId "${message.captureId}" does not match an in-flight capture request`,
                "capture_id_mismatch",
              );
            }
          }
        } else if (!this.captureIdNegotiated) {
          // A v1 peer cannot echo capture ids, so a captureId-less frame answers the oldest pending capture.
          matchedIndex = 0;
        }
        this.cache.addScreenshot(message, this.now());
        const entry = this.cache.getScreenshot();
        if (entry !== null) this.emitUpdate({ type: "screenshot", screenshot: entry });
        // With capture-id negotiated a captureId-less frame is a streamed screenshot: it updates the
        // cache but must never consume a pending capture waiter. Otherwise the capture would resolve
        // with the wrong frame, and the phone's real answer would arrive with no waiter left, throwing
        // capture_id_mismatch and tearing the session down.
        const waiter = matchedIndex >= 0 ? this.pendingCaptures.splice(matchedIndex, 1)[0] : undefined;
        if (waiter !== undefined) {
          clearTimeout(waiter.timer);
          this.rememberSettledCapture(waiter.id);
          if (entry !== null) waiter.resolve(entry);
          else waiter.reject(new BridgeError("internal_error", "screenshot cache was empty after frame"));
        }
        return;
      }
      case "action.result": {
        this.resolveActionResult(message);
        return;
      }
      case "ping": {
        await this.stream.send({ type: "pong", nonce: message.nonce });
        return;
      }
      case "pong":
        return;
      case "error": {
        const mapped = mapRemoteError(message);
        this.remoteError = { code: mapped.code, message: mapped.message, at: this.now() };
        // A capture failure carries its id in the message text. Reject only the
        // matching waiter with the phone error; a late or unknown id is ignored
        // so it can neither resolve twice nor tear the session down. The
        // capture timeout stays the fallback when the phone answers nothing.
        if (!strictRemoteError) {
          const captureId = captureIdFromErrorMessage(message.message);
          if (captureId !== null) {
            this.rejectCaptureById(captureId, mapped);
            return;
          }
        }
        if (strictRemoteError || mapped.code === "permission_denied") throw mapped;
        return;
      }
      default:
        throw protocolError(`unexpected ${message.type} message from phone`, "unexpected_message");
    }
  }

  private notifyChangeWaiters(): void {
    if (this.changeWaiters.size === 0) return;
    for (const waiter of [...this.changeWaiters]) {
      if (!this.cache.hasChangeAfter(waiter.sinceSeq)) continue;
      this.changeWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(this.buildWaitResult(waiter.sinceSeq, false));
    }
  }

  private buildWaitResult(sinceSeq: number, timedOut: boolean): BridgeWaitResult {
    const changed = this.cache.hasChangeAfter(sinceSeq);
    const snapshot = changed ? this.cache.getSnapshot() : null;
    const slice = this.cache.eventsSince(sinceSeq);
    return {
      changed,
      timedOut,
      sinceSeq,
      latestSeq: this.cache.latestSeq,
      latestChangeSeq: this.cache.latestChangeSeq,
      snapshot,
      events: changed ? slice.events : [],
    };
  }

  waitForChange(sinceSeq: number, timeoutMs: number): Promise<BridgeWaitResult> {
    if (this.finished) {
      return Promise.reject(new BridgeError("not_connected", "device is not connected"));
    }
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
      return Promise.reject(
        new BridgeError("invalid_argument", "sinceSeq must be a non-negative safe integer"),
      );
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
      return Promise.reject(
        new BridgeError("invalid_argument", "timeoutMs must be a non-negative safe integer"),
      );
    }
    if (this.cache.hasChangeAfter(sinceSeq)) {
      return Promise.resolve(this.buildWaitResult(sinceSeq, false));
    }
    if (timeoutMs === 0) {
      return Promise.resolve(this.buildWaitResult(sinceSeq, true));
    }
    return new Promise<BridgeWaitResult>((resolvePromise, rejectPromise) => {
      const waiter: ChangeWaiter = {
        sinceSeq,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          if (!this.changeWaiters.delete(waiter)) return;
          waiter.resolve(this.buildWaitResult(sinceSeq, true));
        }, timeoutMs),
      };
      this.changeWaiters.add(waiter);
    });
  }

  queueAction(input: BridgeActionInput): Promise<BridgeActionResult> {
    if (this.finished) {
      return Promise.reject(new BridgeError("not_connected", "device is not connected"));
    }
    this.actionQueueDepth += 1;
    const run = this.actionChain.then(() => this.executeAction(input));
    this.actionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async executeAction(input: BridgeActionInput): Promise<BridgeActionResult> {
    try {
      if (this.finished) throw new BridgeError("not_connected", "device is not connected");
      const action = this.prepareAction(input);
      return await this.sendAction(action);
    } finally {
      this.actionQueueDepth -= 1;
    }
  }

  private prepareAction(input: BridgeActionInput): BridgeActionMessage {
    const candidate: Record<string, unknown> = {
      type: "action",
      id: randomUUID(),
      action: input.action,
    };
    if (input.ref !== undefined) candidate.ref = input.ref;
    if (input.x !== undefined) candidate.x = input.x;
    if (input.y !== undefined) candidate.y = input.y;
    if (input.text !== undefined) candidate.text = input.text;
    if (input.durationMs !== undefined) candidate.durationMs = input.durationMs;
    if (input.direction !== undefined) candidate.direction = input.direction;
    if (input.package !== undefined) candidate.package = input.package;
    if (input.url !== undefined) candidate.url = input.url;
    if (input.mode !== undefined) candidate.mode = input.mode;
    let message: BridgeMessage;
    try {
      message = validateBridgeMessage(candidate, { capabilities: this.phoneHello.capabilities });
    } catch (error) {
      const mapped = toBridgeError(error, "invalid_argument");
      if (mapped.code === "protocol_error" && mapped.reason === "invalid_message") {
        throw new BridgeError(
          "invalid_argument",
          mapped.message.replace(/^invalid bridge message: /, ""),
          { reason: mapped.reason },
        );
      }
      throw mapped;
    }
    if (message.type !== "action") {
      throw new BridgeError("internal_error", "validated action message has the wrong type");
    }
    if (message.ref !== undefined) this.cache.requireRef(message.ref);
    this.validateActionGeometry(message);
    return message;
  }

  private validateActionGeometry(message: BridgeActionMessage): void {
    if (message.action === "scroll") {
      if (typeof message.x === "number" && typeof message.y === "number") {
        const snapshot = this.cache.getSnapshot();
        if (snapshot === null) {
          throw new BridgeError("no_snapshot", "no snapshot is cached for this device yet");
        }
        const { width, height } = snapshot.screen;
        if (message.x >= width || message.y >= height) {
          throw new BridgeError(
            "invalid_argument",
            `scroll anchor (${message.x}, ${message.y}) is outside screen ${width}x${height}`,
            { details: { width, height } },
          );
        }
      }
      return;
    }
    if (message.action !== "tap" && message.action !== "longPress" && message.action !== "swipe") return;
    const snapshot = this.cache.getSnapshot();
    if (snapshot === null) {
      throw new BridgeError("no_snapshot", "no snapshot is cached for this device yet");
    }
    const { width, height } = snapshot.screen;
    if (message.action === "swipe") {
      if (!Array.isArray(message.x) || !Array.isArray(message.y)) {
        throw new BridgeError("invalid_argument", "swipe requires x and y [from, to] coordinate pairs");
      }
      const points: Array<[number, number]> = [
        [message.x[0], message.y[0]],
        [message.x[1], message.y[1]],
      ];
      for (const point of points) {
        if (point[0] >= width || point[1] >= height) {
          throw new BridgeError(
            "invalid_argument",
            `swipe coordinate (${point[0]}, ${point[1]}) is outside screen ${width}x${height}`,
            { details: { width, height } },
          );
        }
      }
      return;
    }
    if (typeof message.x === "number" && typeof message.y === "number") {
      if (message.x >= width || message.y >= height) {
        throw new BridgeError(
          "invalid_argument",
          `coordinates (${message.x}, ${message.y}) are outside screen ${width}x${height}`,
          { details: { width, height } },
        );
      }
    }
  }

  private sendAction(action: BridgeActionMessage): Promise<BridgeActionResult> {
    return new Promise<BridgeActionResult>((resolvePromise, rejectPromise) => {
      const sentAt = this.now();
      const timer = setTimeout(() => {
        if (!this.pendingActions.delete(action.id)) return;
        if (this.timedOutActionIds.size >= 64) {
          const oldest = this.timedOutActionIds.values().next().value;
          if (oldest !== undefined) this.timedOutActionIds.delete(oldest);
        }
        this.timedOutActionIds.add(action.id);
        rejectPromise(
          new BridgeError("timeout", `action ${action.action} timed out after ${this.actionTimeoutMs} ms`, {
            reason: "action_timeout",
            details: { id: action.id, action: action.action },
          }),
        );
      }, this.actionTimeoutMs);
      this.pendingActions.set(action.id, {
        actionName: action.action,
        sentAt,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
      });
      this.stream.send(action).catch((error: unknown) => {
        const pending = this.pendingActions.get(action.id);
        if (pending === undefined) return;
        this.pendingActions.delete(action.id);
        clearTimeout(pending.timer);
        pending.reject(toBridgeError(error, "connection_closed"));
      });
    });
  }

  private resolveActionResult(message: BridgeActionResultMessage): void {
    const pending = this.pendingActions.get(message.id);
    if (pending === undefined) {
      if (this.timedOutActionIds.delete(message.id)) return;
      throw protocolError(`action.result for unknown action id "${message.id}"`, "unknown_action_result");
    }
    this.pendingActions.delete(message.id);
    clearTimeout(pending.timer);
    const elapsedMs = message.elapsedMs ?? Math.max(0, this.now() - pending.sentAt);
    if (message.ok) {
      pending.resolve({ ok: true, id: message.id, action: pending.actionName, elapsedMs });
      return;
    }
    // Phone-supplied action error text reaches MCP results and logs; sanitize it the
    // same way as remote error messages so control characters cannot be embedded.
    // openUrl values can carry tokens or personal data in path, query, or fragment,
    // so never propagate phone error text for that action: keep only the closed code.
    const remote =
      pending.actionName !== "openUrl" && message.error !== undefined
        ? stripControlChars(message.error)
        : undefined;
    const details: Record<string, unknown> = {
      id: message.id,
      action: pending.actionName,
      remoteError: remote ?? null,
      elapsedMs,
    };
    if (message.code !== undefined) details.code = message.code;
    const codeSuffix = message.code !== undefined ? ` (${message.code})` : "";
    // Keep the wire code as the structured reason so reason-aware hints work
    // for v1.1 and v1.2 action.result codes.
    pending.reject(
      new BridgeError(
        "action_failed",
        remote
          ? `phone rejected ${pending.actionName}: ${remote}`
          : `phone rejected ${pending.actionName}${codeSuffix}`,
        { details, ...(message.code !== undefined ? { reason: message.code } : {}) },
      ),
    );
  }

  /** Reject one pending capture by id; unknown or already-settled ids are ignored. */
  private rejectCaptureById(id: string, error: BridgeError): boolean {
    const index = this.pendingCaptures.findIndex((waiter) => waiter.id === id);
    if (index < 0) return false;
    const waiter = this.pendingCaptures.splice(index, 1)[0];
    if (waiter === undefined) return false;
    clearTimeout(waiter.timer);
    this.rememberSettledCapture(waiter.id);
    waiter.reject(error);
    return true;
  }

  /** Keep only a bounded set of settled ids; the oldest is evicted first. */
  private rememberSettledCapture(id: string): void {
    if (this.settledCaptureIds.size >= 64) {
      const oldest = this.settledCaptureIds.values().next().value;
      if (oldest !== undefined) this.settledCaptureIds.delete(oldest);
    }
    this.settledCaptureIds.add(id);
  }

  captureScreenshot(): Promise<BridgeScreenshotEntry> {
    if (this.finished) {
      return Promise.reject(new BridgeError("not_connected", "device is not connected"));
    }
    const id = randomUUID();
    return new Promise<BridgeScreenshotEntry>((resolvePromise, rejectPromise) => {
      const waiter: PendingCapture = {
        id,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          const index = this.pendingCaptures.indexOf(waiter);
          if (index >= 0) {
            this.pendingCaptures.splice(index, 1);
            this.rememberSettledCapture(waiter.id);
          }
          rejectPromise(
            new BridgeError("timeout", `screenshot capture timed out after ${this.captureTimeoutMs} ms`, {
              reason: "capture_timeout",
            }),
          );
        }, this.captureTimeoutMs),
      };
      this.pendingCaptures.push(waiter);
      this.stream.send({ type: "capture", id }).catch((error: unknown) => {
        const index = this.pendingCaptures.indexOf(waiter);
        if (index >= 0) {
          this.pendingCaptures.splice(index, 1);
          this.rememberSettledCapture(waiter.id);
        }
        clearTimeout(waiter.timer);
        waiter.reject(toBridgeError(error, "connection_closed"));
      });
    });
  }

  getActionQueueDepth(): number {
    return this.actionQueueDepth;
  }

  getStatus(): BridgeConnectionStatus {
    const endpoint: BridgeConnectionStatus["endpoint"] = {
      kind: this.endpoint.kind,
      host: this.endpoint.host,
      port: this.endpoint.port,
    };
    if (this.endpoint.serial !== undefined) endpoint.serial = this.endpoint.serial;
    if (this.endpoint.source !== undefined) endpoint.source = this.endpoint.source;
    return {
      connected: this.connected,
      transport: this.transportKind,
      endpoint,
      latencyMs: this.latencyMs,
      phone: {
        protocol: this.phoneHello.protocol,
        device: { ...this.phoneHello.device },
        capabilities: [...this.phoneHello.capabilities],
      },
      subscription: this.getSubscription(),
      latestSeq: this.cache.latestSeq,
      latestChangeSeq: this.cache.latestChangeSeq,
      latestSnapshotSeq: this.cache.latestSnapshotSeq,
      snapshot: this.cache.getSnapshotMeta(),
      screenshot: this.cache.getScreenshotMeta(),
      eventCount: this.cache.eventCount,
      actionQueueDepth: this.actionQueueDepth,
      pendingActions: this.pendingActions.size,
      lastRemoteError: this.remoteError ? { ...this.remoteError } : null,
    };
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of [...this.changeWaiters]) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.changeWaiters.clear();
  }

  private rejectPending(error: Error): void {
    for (const pending of [...this.pendingActions.values()]) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingActions.clear();
    for (const waiter of this.pendingCaptures.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  private fail(error: BridgeError): void {
    if (this.finished) return;
    this.finished = true;
    this.stream.close(error);
    this.rejectWaiters(error);
    this.rejectPending(error);
    this.onClosed(this, error);
  }

  /** Intentional close; does not invoke onClosed. */
  close(): void {
    if (this.finished) return;
    this.finished = true;
    const error = new BridgeError("connection_closed", "bridge connection closed");
    this.stream.close(error);
    this.rejectWaiters(error);
    this.rejectPending(error);
  }
}
