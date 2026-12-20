/**
 * Loopback mock phone bridge implementing the phone side of Agent Bridge v1.
 * Test-only: binds loopback by default and speaks the same J-frame, TLS 1.3
 * mutual-certificate, hello, subscribe, snapshot/diff, event, screenshot,
 * capture, action, and ping/pong contract as the future Android service.
 */

import type { Server as TlsServer, TLSSocket } from "node:tls";
import {
  createLinkTlsServer,
  createSelfSignedIdentity,
  fingerprintMatches,
  peerFingerprintOfSocket,
  type DeviceIdentity,
  type LinkDevice,
} from "@clopsie/link-core";
import { BridgeError, toBridgeError } from "./errors.js";
import { BridgeFrameStream } from "./frame-stream.js";
import {
  BRIDGE_ALL_CAPABILITIES,
  BRIDGE_DEFAULT_CAPABILITIES,
  BRIDGE_PROTOCOL_VERSION,
  bridgeActionCapability,
  normalizeBridgeActionErrorCode,
  type BridgeActionMessage,
  type BridgeActionResultMessage,
  type BridgeErrorMessage,
  type BridgeEventMessage,
  type BridgeHelloMessage,
  type BridgeJsonValue,
  type BridgeMessage,
  type BridgeNode,
  type BridgeScreen,
  type BridgeScreenshotMessage,
  type BridgeSnapshotMessage,
} from "./protocol.js";
import { validateBridgeMessage, validateNodeTree } from "./validation.js";

export const MOCK_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01,
  0x00, 0x00, 0xff, 0xd9,
]);

export const MOCK_PHONE_DEVICE: LinkDevice = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Mock Pixel",
  platform: "android",
  version: "0.1.0",
};

export const MOCK_SNAPSHOT_NODES: BridgeNode[] = [
  {
    ref: "n1",
    role: "window",
    label: "Home",
    flags: ["enabled"],
    bounds: [0, 0, 1080, 2400],
  },
  {
    ref: "n2",
    role: "button",
    label: "Save",
    flags: ["clickable", "enabled"],
    bounds: [48, 1900, 672, 2010],
    parent: "n1",
    text: "Save",
  },
  {
    ref: "n3",
    role: "edit",
    label: "Search",
    flags: ["clickable", "editable", "enabled"],
    bounds: [48, 120, 1032, 220],
    parent: "n1",
  },
];

export interface MockBridgeInitialSnapshot {
  package?: string;
  screen?: BridgeScreen;
  nodes?: BridgeNode[];
  truncated?: boolean;
}

export interface MockBridgeOptions {
  device?: LinkDevice;
  identity?: DeviceIdentity;
  /** Bind host, loopback by default. A non-loopback host requires pairedClientFingerprints. */
  host?: string;
  port?: number;
  /** When non-empty, only these PC certificate fingerprints are accepted. */
  pairedClientFingerprints?: string[];
  initialSnapshot?: MockBridgeInitialSnapshot;
  screenshot?: { data?: Buffer; width?: number; height?: number };
  actionHandler?: MockActionHandler;
  /** When false, capture requests are recorded but not auto-answered (tests drive responses). */
  autoCapture?: boolean;
  /** Test-only: send v1.1 fields even when not negotiated, to test strict peer rejection. */
  forceV11Fields?: boolean;
  helloTimeoutMs?: number;
  capabilities?: readonly string[];
}

export interface MockActionContext {
  connectionId: number;
  deviceId: string;
}

export interface MockActionResult {
  ok: boolean;
  error?: string;
  /** v1.1 action.result code (sent only when both peers advertise action-error-code). */
  code?: string;
  /** v1.1 phone-reported elapsed time (sent only when both peers advertise action-error-code). */
  elapsedMs?: number;
}

export type MockActionHandler = (
  action: BridgeActionMessage,
  context: MockActionContext,
) => MockActionResult | Promise<MockActionResult>;

export interface MockBridgeAddress {
  host: string;
  port: number;
}

interface MockConnection {
  id: number;
  socket: TLSSocket;
  stream: BridgeFrameStream;
  sequence: number;
  subscribed: boolean;
  includeScreenshots: boolean;
  maxFps: number;
  maxEvents: number;
  lastSnapshotSeq: number;
  closed: boolean;
  fingerprint: string;
  clientCapabilities: string[];
}

function cloneNode(node: BridgeNode): BridgeNode {
  const copy: BridgeNode = {
    ref: node.ref,
    role: node.role,
    flags: [...node.flags],
    bounds: [node.bounds[0], node.bounds[1], node.bounds[2], node.bounds[3]],
  };
  if (node.label !== undefined) copy.label = node.label;
  if (node.parent !== undefined) copy.parent = node.parent;
  if (node.text !== undefined) copy.text = node.text;
  if (node.package !== undefined) copy.package = node.package;
  return copy;
}

function cloneAction(action: BridgeActionMessage): BridgeActionMessage {
  const copy: BridgeActionMessage = { type: "action", id: action.id, action: action.action };
  if (action.ref !== undefined) copy.ref = action.ref;
  if (action.x !== undefined) copy.x = Array.isArray(action.x) ? [action.x[0], action.x[1]] : action.x;
  if (action.y !== undefined) copy.y = Array.isArray(action.y) ? [action.y[0], action.y[1]] : action.y;
  if (action.text !== undefined) copy.text = action.text;
  if (action.durationMs !== undefined) copy.durationMs = action.durationMs;
  if (action.direction !== undefined) copy.direction = action.direction;
  if (action.package !== undefined) copy.package = action.package;
  if (action.url !== undefined) copy.url = action.url;
  if (action.mode !== undefined) copy.mode = action.mode;
  return copy;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** True for hosts Node binds to the loopback interface only. */
function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === "localhost" || value === "::1" || value === "[::1]") return true;
  return /^127(?:\.\d{1,3}){3}$/.test(value);
}

function nextMockMessage(stream: BridgeFrameStream, timeoutMs: number): Promise<BridgeMessage> {
  return new Promise<BridgeMessage>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(new BridgeError("timeout", "mock bridge timed out waiting for client hello"));
    }, Math.max(1, timeoutMs));
    stream.nextMessage().then(
      (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(message);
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

export class MockBridge {
  readonly identity: DeviceIdentity;
  readonly fingerprint: string;
  readonly device: LinkDevice;
  readonly receivedActions: BridgeActionMessage[] = [];
  readonly capturesReceived: string[] = [];
  readonly lastClientErrors: Array<{ code: string; message: string }> = [];
  readonly clientHelloCapabilities: string[][] = [];

  maxConcurrentActions = 0;

  private readonly host: string;
  private readonly requestedPort: number;
  private readonly pairedClientFingerprints: string[];
  private readonly actionHandler?: MockActionHandler;
  private readonly autoCapture: boolean;
  private readonly forceV11Fields: boolean;
  private readonly helloTimeoutMs: number;
  private readonly capabilities: string[];
  private readonly currentSnapshot: {
    package: string;
    screen: BridgeScreen;
    nodes: BridgeNode[];
    truncated?: boolean;
  };
  private readonly screenshotData: Buffer;
  private readonly screenshotWidth: number;
  private readonly screenshotHeight: number;
  private readonly connections = new Set<MockConnection>();
  private nextConnectionId = 1;
  private inFlightActions = 0;
  private server: TlsServer | null = null;
  private boundHost: string | null = null;
  private boundPort: number | null = null;

  constructor(options: MockBridgeOptions = {}) {
    this.identity = options.identity ?? createSelfSignedIdentity({ commonName: "clopsie-mock-bridge" });
    this.fingerprint = this.identity.fingerprint;
    this.device = { ...(options.device ?? MOCK_PHONE_DEVICE) };
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.pairedClientFingerprints = (options.pairedClientFingerprints ?? []).map((value) => value.trim());
    this.actionHandler = options.actionHandler;
    this.autoCapture = options.autoCapture !== false;
    this.forceV11Fields = options.forceV11Fields === true;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 5000;
    this.capabilities = [...(options.capabilities ?? BRIDGE_DEFAULT_CAPABILITIES)];

    const initial = options.initialSnapshot ?? {};
    const template: Record<string, unknown> = {
      type: "snapshot",
      seq: 1,
      timestamp: 0,
      package: initial.package ?? "com.clopsie.mock",
      screen: initial.screen ?? { width: 1080, height: 2400 },
      nodes: initial.nodes ?? MOCK_SNAPSHOT_NODES,
    };
    if (initial.truncated !== undefined) template.truncated = initial.truncated;
    const checked = validateBridgeMessage(template, { capabilities: this.validationCapabilities() });
    if (checked.type !== "snapshot") {
      throw new BridgeError("internal_error", "mock initial snapshot failed validation");
    }
    this.currentSnapshot = {
      package: checked.package,
      screen: { ...checked.screen },
      nodes: checked.nodes.map(cloneNode),
      ...(checked.truncated !== undefined ? { truncated: checked.truncated } : {}),
    };
    this.screenshotData = Buffer.from(options.screenshot?.data ?? MOCK_JPEG_BYTES);
    this.screenshotWidth = options.screenshot?.width ?? 1080;
    this.screenshotHeight = options.screenshot?.height ?? 2400;
  }

  get port(): number | null {
    return this.boundPort;
  }

  get address(): MockBridgeAddress | null {
    if (this.boundHost === null || this.boundPort === null) return null;
    return { host: this.boundHost, port: this.boundPort };
  }

  get connectionCount(): number {
    return this.connections.size;
  }

  get subscribedConnectionCount(): number {
    return [...this.connections].filter((connection) => connection.subscribed && !connection.closed).length;
  }

  async listen(port: number = this.requestedPort): Promise<MockBridgeAddress> {
    if (this.server !== null) {
      throw new BridgeError("invalid_argument", "mock bridge is already listening");
    }
    if (!isLoopbackHost(this.host) && this.pairedClientFingerprints.length === 0) {
      throw new BridgeError(
        "invalid_argument",
        "mock bridge refuses a non-loopback bind without a pairedClientFingerprints allowlist",
      );
    }
    const server = createLinkTlsServer(this.identity, (socket) => this.handleSocket(socket));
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
      server.listen(port, this.host);
    });
    server.on("error", () => {});
    const address = server.address();
    if (address === null || typeof address === "string") {
      server.close();
      throw new BridgeError("internal_error", "mock bridge did not bind a TCP port");
    }
    this.server = server;
    this.boundHost = this.host;
    this.boundPort = address.port;
    return { host: this.boundHost, port: this.boundPort };
  }

  private helloMessage(): BridgeHelloMessage {
    return {
      type: "hello",
      protocol: BRIDGE_PROTOCOL_VERSION,
      device: { ...this.device },
      capabilities: [...this.capabilities],
    };
  }

  private handleSocket(socket: TLSSocket): void {
    let peerFingerprint: string;
    try {
      peerFingerprint = peerFingerprintOfSocket(socket);
    } catch {
      socket.destroy();
      return;
    }
    const connection: MockConnection = {
      id: this.nextConnectionId,
      socket,
      stream: new BridgeFrameStream(socket),
      sequence: 0,
      subscribed: false,
      includeScreenshots: false,
      maxFps: 5,
      maxEvents: 500,
      lastSnapshotSeq: 0,
      closed: false,
      fingerprint: peerFingerprint,
      clientCapabilities: [],
    };
    this.nextConnectionId += 1;
    this.connections.add(connection);
    socket.once("close", () => {
      connection.closed = true;
      this.connections.delete(connection);
    });
    void this.serveConnection(connection)
      .catch(() => {})
      .finally(() => {
        connection.closed = true;
        connection.stream.close();
        this.connections.delete(connection);
        try {
          if (!socket.destroyed) socket.destroy();
        } catch {
          // Ignore destroy races.
        }
      });
  }

  private async serveConnection(connection: MockConnection): Promise<void> {
    await connection.stream.send(this.helloMessage());
    const first = await nextMockMessage(connection.stream, this.helloTimeoutMs);
    if (first.type === "error") {
      this.lastClientErrors.push({ code: first.code, message: first.message });
      return;
    }
    if (first.type !== "hello") {
      await this.trySendError(connection, "protocol_error", "expected hello as the first message");
      await this.waitForPeerClose(connection);
      return;
    }
    connection.clientCapabilities = [...first.capabilities];
    this.clientHelloCapabilities.push([...first.capabilities]);
    const paired =
      this.pairedClientFingerprints.length === 0 ||
      this.pairedClientFingerprints.some((allowed) => fingerprintMatches(connection.fingerprint, allowed));
    if (!paired) {
      await this.trySendError(connection, "unpaired", "PC certificate fingerprint is not paired with this mock phone");
      await this.waitForPeerClose(connection);
      return;
    }
    while (!connection.closed) {
      const message = await connection.stream.nextMessage();
      await this.handleMessage(connection, message);
    }
  }

  private async trySendError(connection: MockConnection, code: string, message: string): Promise<void> {
    const error: BridgeErrorMessage = { type: "error", code, message };
    try {
      await connection.stream.send(error);
    } catch {
      // Connection may already be gone.
    }
  }

  private async waitForPeerClose(connection: MockConnection, timeoutMs = 300): Promise<void> {
    const started = Date.now();
    while (!connection.closed && Date.now() - started < timeoutMs) {
      await delay(10);
    }
  }

  private async handleMessage(connection: MockConnection, message: BridgeMessage): Promise<void> {
    switch (message.type) {
      case "ping":
        await connection.stream.send({ type: "pong", nonce: message.nonce });
        return;
      case "pong":
        return;
      case "error":
        this.lastClientErrors.push({ code: message.code, message: message.message });
        return;
      case "subscribe":
        connection.includeScreenshots = message.includeScreenshots;
        connection.maxFps = message.maxFps;
        connection.maxEvents = message.maxEvents;
        connection.subscribed = true;
        await this.sendFullSnapshot(connection);
        return;
      case "action": {
        const requiredCapability = bridgeActionCapability(message.action);
        if (requiredCapability !== null && !this.capabilities.includes(requiredCapability)) {
          await this.trySendError(
            connection,
            "protocol_error",
            `action ${message.action} requires phone capability "${requiredCapability}"`,
          );
          return;
        }
        const copy = cloneAction(message);
        this.receivedActions.push(copy);
        void this.dispatchAction(connection, copy);
        return;
      }
      case "capture":
        this.capturesReceived.push(message.id);
        if (this.autoCapture) {
          await this.sendScreenshot(
            connection,
            this.screenshotData,
            this.screenshotWidth,
            this.screenshotHeight,
            message.id,
          );
        }
        return;
      default:
        await this.trySendError(connection, "protocol_error", `unexpected ${message.type} message from PC`);
        return;
    }
  }

  private async dispatchAction(connection: MockConnection, action: BridgeActionMessage): Promise<void> {
    this.inFlightActions += 1;
    if (this.inFlightActions > this.maxConcurrentActions) this.maxConcurrentActions = this.inFlightActions;
    let result: MockActionResult = { ok: true };
    try {
      if (this.actionHandler !== undefined) {
        result = await this.actionHandler(cloneAction(action), {
          connectionId: connection.id,
          deviceId: this.device.id,
        });
      }
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.inFlightActions -= 1;
    }
    if (connection.closed) return;
    const response: BridgeActionResultMessage = { type: "action.result", id: action.id, ok: result.ok === true };
    if (result.error !== undefined) response.error = result.error.slice(0, 1024);
    if (this.canSendV11(connection, "action-error-code")) {
      if (result.code !== undefined) response.code = normalizeBridgeActionErrorCode(result.code);
      if (result.elapsedMs !== undefined) response.elapsedMs = result.elapsedMs;
    }
    try {
      await connection.stream.send(response);
    } catch {
      // Connection closed while action was in flight.
    }
  }

  private validationCapabilities(): readonly string[] {
    return this.forceV11Fields ? BRIDGE_ALL_CAPABILITIES : this.capabilities;
  }

  private canSendV11(connection: MockConnection, capability: string): boolean {
    if (this.forceV11Fields) return true;
    return this.capabilities.includes(capability) && connection.clientCapabilities.includes(capability);
  }

  private wireNodes(connection: MockConnection, nodes: BridgeNode[]): BridgeNode[] {
    const includePackage = this.canSendV11(connection, "node-package");
    return nodes.map((node) => {
      const copy = cloneNode(node);
      if (!includePackage) delete copy.package;
      return copy;
    });
  }

  private nextSequence(connection: MockConnection): number {
    connection.sequence += 1;
    return connection.sequence;
  }

  private async sendFullSnapshot(connection: MockConnection): Promise<void> {
    const seq = this.nextSequence(connection);
    const message: BridgeSnapshotMessage = {
      type: "snapshot",
      seq,
      timestamp: Date.now(),
      package: this.currentSnapshot.package,
      screen: { ...this.currentSnapshot.screen },
      nodes: this.wireNodes(connection, this.currentSnapshot.nodes),
    };
    if (this.currentSnapshot.truncated === true && this.canSendV11(connection, "snapshot-truncated")) {
      message.truncated = true;
    }
    connection.lastSnapshotSeq = seq;
    await connection.stream.send(message);
  }

  private async sendScreenshot(
    connection: MockConnection,
    data: Buffer,
    width: number,
    height: number,
    captureId?: string,
  ): Promise<void> {
    const seq = this.nextSequence(connection);
    const message: BridgeScreenshotMessage = {
      type: "screenshot",
      seq,
      timestamp: Date.now(),
      format: "jpeg",
      width,
      height,
      data: data.toString("base64"),
    };
    if (captureId !== undefined && this.canSendV11(connection, "capture-id")) {
      message.captureId = captureId;
    }
    await connection.stream.send(message);
  }

  private subscribedConnections(): MockConnection[] {
    return [...this.connections].filter((connection) => connection.subscribed && !connection.closed);
  }

  /** Replace the tree and broadcast a full snapshot to subscribed connections. */
  async updateSnapshot(input: MockBridgeInitialSnapshot = {}): Promise<void> {
    const template: Record<string, unknown> = {
      type: "snapshot",
      seq: 1,
      timestamp: 0,
      package: input.package ?? this.currentSnapshot.package,
      screen: input.screen ?? this.currentSnapshot.screen,
      nodes: input.nodes ?? this.currentSnapshot.nodes,
    };
    const truncated = input.truncated ?? this.currentSnapshot.truncated;
    if (truncated !== undefined) template.truncated = truncated;
    const checked = validateBridgeMessage(template, { capabilities: this.validationCapabilities() });
    if (checked.type !== "snapshot") {
      throw new BridgeError("internal_error", "mock snapshot update failed validation");
    }
    this.currentSnapshot.package = checked.package;
    this.currentSnapshot.screen = { ...checked.screen };
    this.currentSnapshot.nodes = checked.nodes.map(cloneNode);
    if (checked.truncated !== undefined) this.currentSnapshot.truncated = checked.truncated;
    else delete this.currentSnapshot.truncated;
    for (const connection of this.subscribedConnections()) {
      try {
        await this.sendFullSnapshot(connection);
      } catch {
        // Connection ended during broadcast.
      }
    }
  }

  /** Apply a tree diff to mock state and broadcast a diff snapshot. */
  async pushDiff(upserts: BridgeNode[], removed: string[]): Promise<void> {
    const checked = validateBridgeMessage(
      {
        type: "snapshot",
        seq: 1,
        timestamp: 0,
        package: this.currentSnapshot.package,
        screen: this.currentSnapshot.screen,
        nodes: upserts,
        diff: { baseSeq: 0, removed },
      },
      { capabilities: this.validationCapabilities() },
    );
    if (checked.type !== "snapshot" || checked.diff === undefined) {
      throw new BridgeError("internal_error", "mock diff failed validation");
    }
    const nextMap = new Map(this.currentSnapshot.nodes.map((node) => [node.ref, node] as const));
    for (const ref of checked.diff.removed) nextMap.delete(ref);
    for (const node of checked.nodes) nextMap.set(node.ref, cloneNode(node));
    validateNodeTree(nextMap.values());
    this.currentSnapshot.nodes = [...nextMap.values()];
    for (const connection of this.subscribedConnections()) {
      if (connection.lastSnapshotSeq <= 0) {
        await this.sendFullSnapshot(connection);
        continue;
      }
      const seq = this.nextSequence(connection);
      const message: BridgeSnapshotMessage = {
        type: "snapshot",
        seq,
        timestamp: Date.now(),
        package: this.currentSnapshot.package,
        screen: { ...this.currentSnapshot.screen },
        nodes: this.wireNodes(connection, checked.nodes),
        diff: { baseSeq: connection.lastSnapshotSeq, removed: [...checked.diff.removed] },
      };
      if (this.currentSnapshot.truncated === true && this.canSendV11(connection, "snapshot-truncated")) {
        message.truncated = true;
      }
      connection.lastSnapshotSeq = seq;
      try {
        await connection.stream.send(message);
      } catch {
        // Connection ended during broadcast.
      }
    }
  }

  /** Broadcast one event to subscribed connections. */
  async pushEvent(input: { event: string; package?: string; detail?: BridgeJsonValue }): Promise<void> {
    const template: Record<string, unknown> = {
      type: "event",
      seq: 0,
      timestamp: 0,
      event: input.event,
      package: input.package ?? this.currentSnapshot.package,
    };
    if (input.detail !== undefined) template.detail = input.detail;
    const checked = validateBridgeMessage(template);
    if (checked.type !== "event") {
      throw new BridgeError("internal_error", "mock event failed validation");
    }
    for (const connection of this.subscribedConnections()) {
      const message: BridgeEventMessage = {
        type: "event",
        seq: this.nextSequence(connection),
        timestamp: Date.now(),
        event: checked.event,
        package: checked.package,
      };
      if (checked.detail !== undefined) message.detail = checked.detail;
      try {
        await connection.stream.send(message);
      } catch {
        // Connection ended during broadcast.
      }
    }
  }

  /** Broadcast a screenshot to subscribed connections. */
  async pushScreenshot(
    input: { data?: Buffer; width?: number; height?: number; captureId?: string } = {},
  ): Promise<void> {
    const data = input.data !== undefined ? Buffer.from(input.data) : this.screenshotData;
    const width = input.width ?? this.screenshotWidth;
    const height = input.height ?? this.screenshotHeight;
    const template: Record<string, unknown> = {
      type: "screenshot",
      seq: 0,
      timestamp: 0,
      format: "jpeg",
      width,
      height,
      data: data.toString("base64"),
    };
    if (input.captureId !== undefined) template.captureId = input.captureId;
    const checked = validateBridgeMessage(template, { capabilities: this.validationCapabilities() });
    if (checked.type !== "screenshot") {
      throw new BridgeError("internal_error", "mock screenshot failed validation");
    }
    for (const connection of this.subscribedConnections()) {
      try {
        await this.sendScreenshot(connection, data, width, height, input.captureId);
      } catch {
        // Connection ended during broadcast.
      }
    }
  }

  async pushError(code: string, message: string): Promise<void> {
    const checked = validateBridgeMessage({ type: "error", code, message });
    if (checked.type !== "error") {
      throw new BridgeError("internal_error", "mock error message failed validation");
    }
    for (const connection of this.subscribedConnections()) {
      try {
        await connection.stream.send(checked);
      } catch {
        // Connection ended during broadcast.
      }
    }
  }

  async waitForSubscription(timeoutMs = 3000): Promise<void> {
    const started = Date.now();
    while (this.subscribedConnectionCount === 0) {
      if (Date.now() - started > timeoutMs) {
        throw new Error("timed out waiting for a subscription on the mock bridge");
      }
      await delay(10);
    }
  }

  /** Simulate an unexpected connection drop without stopping the listener. */
  dropConnections(): void {
    for (const connection of [...this.connections]) {
      connection.closed = true;
      this.connections.delete(connection);
      try {
        connection.stream.close();
      } catch {
        // Ignore close races.
      }
      try {
        connection.socket.destroy();
      } catch {
        // Ignore destroy races.
      }
    }
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.dropConnections();
    if (server !== null) {
      try {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      } catch {
        // Ignore optional API errors.
      }
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    }
    this.boundHost = null;
    this.boundPort = null;
  }
}
