import { createServer } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { AdbCommandResult, AdbRunner } from "@clopsie/link-core";
import { BridgeError } from "../src/errors.js";
import type { BridgeEndpoint } from "../src/endpoint.js";
import type { BridgeActionMessage } from "../src/protocol.js";
import { TlsBridgeTransport, type BridgeTransport, type BridgeTransportOpenOptions } from "../src/transport.js";
import type { MockActionResult } from "../src/mock-bridge.js";
import { delay, phoneDevice, setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

const fixtures: BridgeFixture[] = [];

async function makeFixture(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const fixture = await setupBridge(options);
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
});

class FakeAdbRunner implements AdbRunner {
  calls: string[][] = [];

  constructor(private readonly handler: (args: string[]) => AdbCommandResult) {}

  async run(args: string[]): Promise<AdbCommandResult> {
    this.calls.push([...args]);
    return this.handler(args);
  }
}

function adbOk(stdout = ""): AdbCommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

async function closedLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

class RecordingTransport implements BridgeTransport {
  readonly seen: BridgeEndpoint[] = [];

  constructor(
    private readonly inner: BridgeTransport,
    private readonly fail?: (endpoint: BridgeEndpoint) => Error | undefined,
  ) {}

  async open(options: BridgeTransportOpenOptions) {
    this.seen.push(options.endpoint);
    const error = this.fail?.(options.endpoint);
    if (error !== undefined) throw error;
    return this.inner.open(options);
  }
}

describe("AgentBridge over the loopback mock phone bridge", () => {
  it("lists paired devices, connects over pinned TLS, caches the snapshot, and reports status", async () => {
    const fixture = await makeFixture();
    const listing = fixture.bridge.listDevices();
    expect(listing.devices).toHaveLength(1);
    expect(listing.devices[0]).toMatchObject({
      connected: false,
      fingerprint: fixture.mock.fingerprint,
      latestSeq: 0,
    });
    expect(listing.devices[0].endpoints.lan).toEqual([
      { host: fixture.endpoint.host, port: fixture.endpoint.port, source: "lastLan" },
    ]);

    const connected = await fixture.bridge.connect();
    expect(connected.connected).toBe(true);
    expect(connected.transport).toBe("lan");
    expect(connected.device.id).toBe(phoneDevice.id);
    expect(connected.endpoint.host).toBe(fixture.endpoint.host);
    expect(connected.endpoint.port).toBe(fixture.endpoint.port);
    expect(connected.latencyMs).toBeGreaterThanOrEqual(0);
    expect(connected.phone.device.id).toBe(phoneDevice.id);
    expect(connected.phone.protocol).toBe(1);
    expect(connected.latestSeq).toBe(1);
    expect(connected.snapshot).toMatchObject({ seq: 1, nodeCount: 3, package: "com.clopsie.mock" });
    expect(fixture.mock.subscribedConnectionCount).toBe(1);

    const snapshot = fixture.bridge.getSnapshot();
    expect(snapshot.nodeCount).toBe(3);
    expect(snapshot.diffApplied).toBe(false);
    expect(snapshot.snapshot.nodes.map((node) => node.ref)).toEqual(["n1", "n2", "n3"]);

    const status = fixture.bridge.status();
    expect(status.activeConnections).toBe(1);
    expect(status.devices[0].connected).toBe(true);
    expect(status.devices[0].connection?.snapshot?.nodeCount).toBe(3);
    expect(status.server.fingerprint).toBe(fixture.pcIdentity.fingerprint);

    const disconnected = await fixture.bridge.disconnect();
    expect(disconnected.disconnected).toEqual([{ id: phoneDevice.id, name: phoneDevice.name }]);
    expect(disconnected.activeConnections).toBe(0);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(false);
    expect(() => fixture.bridge.getSnapshot()).toThrowError(BridgeError);
    try {
      fixture.bridge.getSnapshot();
    } catch (error) {
      expect((error as BridgeError).code).toBe("not_connected");
    }
  });

  it("validates refs and geometry before sending and serializes actions with correlated results", async () => {
    const pending: Array<{ action: BridgeActionMessage; resolve: (result: MockActionResult) => void }> = [];
    const fixture = await makeFixture({
      mock: {
        actionHandler: (action) =>
          new Promise<MockActionResult>((resolvePromise) => {
            pending.push({ action, resolve: resolvePromise });
          }),
      },
    });
    await fixture.bridge.connect();

    await expect(fixture.bridge.tap(undefined, { ref: "n999" })).rejects.toMatchObject({ code: "stale_ref" });
    await expect(fixture.bridge.tap(undefined, { x: 5000, y: 10 })).rejects.toMatchObject({
      code: "invalid_argument",
    });
    expect(fixture.mock.receivedActions).toHaveLength(0);

    const first = fixture.bridge.tap(undefined, { ref: "n2" });
    const second = fixture.bridge.longPress(undefined, { ref: "n2", durationMs: 750 });
    const settled = Promise.allSettled([first, second]);
    await waitFor(() => pending.length === 1, 2000, "first action arrival");
    await delay(40);
    expect(fixture.mock.receivedActions).toHaveLength(1);
    expect(fixture.mock.maxConcurrentActions).toBe(1);
    expect(pending[0].action).toMatchObject({ type: "action", action: "tap", ref: "n2" });
    expect(pending[0].action.x).toBeUndefined();
    const firstId = pending[0].action.id;

    pending[0].resolve({ ok: true });
    await waitFor(() => pending.length === 2, 2000, "second action arrival");
    expect(fixture.mock.maxConcurrentActions).toBe(1);
    expect(pending[1].action).toMatchObject({ type: "action", action: "longPress", ref: "n2", durationMs: 750 });
    expect(pending[1].action.id).not.toBe(firstId);
    const secondId = pending[1].action.id;
    pending[1].resolve({ ok: false, error: "node disabled" });

    const outcome = await settled;
    expect(outcome[0].status).toBe("fulfilled");
    if (outcome[0].status === "fulfilled") {
      expect(outcome[0].value.device.id).toBe(phoneDevice.id);
      expect(outcome[0].value.result).toMatchObject({ ok: true, action: "tap", id: firstId });
      expect(outcome[0].value.result.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    expect(outcome[1].status).toBe("rejected");
    if (outcome[1].status === "rejected") {
      expect(outcome[1].reason).toBeInstanceOf(BridgeError);
      const error = outcome[1].reason as BridgeError;
      expect(error.code).toBe("action_failed");
      expect(error.message).toContain("node disabled");
      expect(error.details?.id).toBe(secondId);
      expect(error.details?.action).toBe("longPress");
    }
    expect(fixture.bridge.listDevices().devices[0].connection?.actionQueueDepth).toBe(0);
  });

  it("sends tap, longPress, swipe, type, and navigation wire shapes", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();

    await fixture.bridge.tap(undefined, { x: 100, y: 200 });
    await fixture.bridge.longPress(undefined, { x: 150, y: 250, durationMs: 600 });
    await fixture.bridge.swipe(undefined, { x1: 100, y1: 900, x2: 1000, y2: 200, durationMs: 250 });
    await fixture.bridge.typeText(undefined, { text: "hello", ref: "n3" });
    await fixture.bridge.pressKey(undefined, "back");
    await expect(fixture.bridge.tap(undefined, { x: 1080, y: 10 })).rejects.toMatchObject({
      code: "invalid_argument",
    });

    expect(fixture.mock.receivedActions).toHaveLength(5);
    expect(fixture.mock.receivedActions[0]).toMatchObject({ type: "action", action: "tap", x: 100, y: 200 });
    expect(fixture.mock.receivedActions[1]).toMatchObject({
      type: "action",
      action: "longPress",
      x: 150,
      y: 250,
      durationMs: 600,
    });
    expect(fixture.mock.receivedActions[2]).toMatchObject({
      type: "action",
      action: "swipe",
      x: [100, 1000],
      y: [900, 200],
      durationMs: 250,
    });
    expect(fixture.mock.receivedActions[3]).toMatchObject({
      type: "action",
      action: "type",
      text: "hello",
      ref: "n3",
    });
    expect(fixture.mock.receivedActions[4]).toMatchObject({ type: "action", action: "back" });
  });

  it("resolves wait_for_change from incoming frames and reports timeouts without polling", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();

    const waiting = fixture.bridge.waitForChange(undefined, 1, 1000);
    await delay(30);
    expect(fixture.mock.capturesReceived).toHaveLength(0);
    await fixture.mock.pushEvent({ event: "content", detail: { ref: "n2", changed: "enabled" } });
    const changed = await waiting;
    expect(changed).toMatchObject({ changed: true, timedOut: false, sinceSeq: 1, latestSeq: 2 });
    expect(changed.device.id).toBe(phoneDevice.id);
    expect(changed.events).toHaveLength(1);
    expect(changed.events[0]).toMatchObject({ seq: 2, event: "content", package: "com.clopsie.mock" });
    expect(changed.snapshot?.seq).toBe(1);
    expect(fixture.mock.capturesReceived).toHaveLength(0);

    const timedOut = await fixture.bridge.waitForChange(undefined, 2, 30);
    expect(timedOut).toMatchObject({ changed: false, timedOut: true, latestSeq: 2 });
    expect(timedOut.snapshot).toBeNull();
    expect(timedOut.events).toEqual([]);

    const immediate = await fixture.bridge.waitForChange(undefined, 1, 1000);
    expect(immediate.changed).toBe(true);
    expect(immediate.latestSeq).toBe(2);

    const pendingDrop = fixture.bridge.waitForChange(undefined, 2, 5000);
    fixture.mock.dropConnections();
    await expect(pendingDrop).rejects.toMatchObject({ code: "connection_closed" });
  });

  it("applies diff snapshots, serves a capture screenshot, and reports events_since", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();

    await fixture.mock.pushEvent({ event: "window", detail: { activity: "Main" } });
    await fixture.mock.pushDiff(
      [
        {
          ref: "n2",
          role: "button",
          label: "Done",
          flags: ["clickable", "enabled"],
          bounds: [48, 1900, 672, 2010],
          parent: "n1",
        },
        { ref: "n4", role: "text", label: "Status", flags: [], bounds: [10, 10, 500, 50], parent: "n1" },
      ],
      ["n3"],
    );
    await waitFor(
      () => fixture.bridge.listDevices().devices[0].latestChangeSeq === 3,
      2000,
      "diff snapshot applied",
    );
    const wait = await fixture.bridge.waitForChange(undefined, 1, 1000);
    expect(wait.changed).toBe(true);
    expect(wait.snapshot?.seq).toBe(3);
    expect(wait.snapshot?.nodes.map((node) => node.ref)).toEqual(["n1", "n2", "n4"]);
    expect(wait.snapshot?.nodes.find((node) => node.ref === "n2")?.label).toBe("Done");
    expect(wait.events.map((event) => event.seq)).toEqual([2]);

    const snapshot = fixture.bridge.getSnapshot();
    expect(snapshot.diffApplied).toBe(true);
    await expect(fixture.bridge.tap(undefined, { ref: "n3" })).rejects.toMatchObject({ code: "stale_ref" });
    await fixture.bridge.tap(undefined, { ref: "n4" });

    const screenshot = await fixture.bridge.screenshot();
    expect(fixture.mock.capturesReceived).toHaveLength(1);
    expect(screenshot.meta.width).toBe(1080);
    expect(screenshot.meta.height).toBe(2400);
    expect(screenshot.meta.bytes).toBeGreaterThan(0);
    expect(screenshot.screenshot.data.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(fixture.bridge.listDevices().devices[0].screenshot?.seq).toBe(screenshot.meta.seq);

    const events = fixture.bridge.eventsSince(undefined, 0);
    expect(events.count).toBe(1);
    expect(events.events[0].event).toBe("window");
    expect(events.latestSeq).toBe(screenshot.meta.seq);
    const none = fixture.bridge.eventsSince(undefined, screenshot.meta.seq);
    expect(none.count).toBe(0);
  });

  it("reconnect requests a fresh snapshot, restarts sequences, clears events, and reconnects cleanly", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    await fixture.mock.pushEvent({ event: "focus", detail: { ref: "n2" } });
    await waitFor(
      () => fixture.bridge.listDevices().devices[0].latestChangeSeq === 2,
      2000,
      "focus event applied",
    );
    expect(fixture.bridge.eventsSince(undefined, 0).count).toBe(1);

    fixture.mock.dropConnections();
    await waitFor(() => fixture.bridge.listDevices().devices[0].connected === false, 2000, "disconnect");
    expect(fixture.bridge.listDevices().devices[0].lastError?.code).toBe("connection_closed");

    await fixture.mock.updateSnapshot({
      nodes: [
        { ref: "r1", role: "window", label: "Fresh", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
        { ref: "r2", role: "button", label: "Retry", flags: ["clickable"], bounds: [10, 10, 200, 80], parent: "r1" },
      ],
    });
    const reconnected = await fixture.bridge.connect();
    expect(reconnected.latestSeq).toBe(1);
    expect(reconnected.snapshot).toMatchObject({ seq: 1, nodeCount: 2 });
    expect(fixture.bridge.getSnapshot().snapshot.nodes.map((node) => node.ref)).toEqual(["r1", "r2"]);
    expect(fixture.bridge.eventsSince(undefined, 0).count).toBe(0);
    await fixture.bridge.tap(undefined, { ref: "r2" });

    const secondConnect = await fixture.bridge.connect(undefined, { transport: "lan" });
    expect(secondConnect.latestSeq).toBe(1);
    expect(secondConnect.transport).toBe("lan");
  });

  it("maps permission denied, fingerprint mismatch, unreachable, and not-paired errors", async () => {
    const rejected = await makeFixture({ mock: { pairedClientFingerprints: ["0".repeat(64)] } });
    const denied = await rejected.bridge.connect().catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(BridgeError);
    expect((denied as BridgeError).code).toBe("permission_denied");
    expect((denied as BridgeError).hint).toBeTruthy();
    expect(rejected.bridge.listDevices().devices[0].lastError?.code).toBe("permission_denied");

    const mismatch = await makeFixture({ peerFingerprintOverride: "f".repeat(64) });
    await expect(mismatch.bridge.connect()).rejects.toMatchObject({ code: "fingerprint_mismatch" });

    const unreachable = await makeFixture();
    await unreachable.mock.close();
    const unreachableError = await unreachable.bridge.connect().catch((error: unknown) => error);
    expect(unreachableError).toBeInstanceOf(BridgeError);
    expect((unreachableError as BridgeError).code).toBe("unreachable");
    expect((unreachableError as BridgeError).details?.attempts).toBeTruthy();

    const unpaired = await makeFixture({ noPair: true });
    expect(unpaired.bridge.listDevices().devices).toEqual([]);
    await expect(unpaired.bridge.connect()).rejects.toMatchObject({ code: "not_paired" });
    await expect(unpaired.bridge.tap(undefined, { ref: "n1" })).rejects.toMatchObject({ code: "not_paired" });
  });

  it("records recoverable phone errors in status without dropping the session", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    await fixture.mock.pushError("screen_locked", "phone is locked");
    await waitFor(
      () => fixture.bridge.listDevices().devices[0].connection?.lastRemoteError?.message.includes("screen_locked") === true,
      2000,
      "remote error recorded",
    );
    const remoteError = fixture.bridge.listDevices().devices[0].connection?.lastRemoteError;
    expect(remoteError?.code).toBe("remote_error");
    await fixture.bridge.tap(undefined, { ref: "n2" });
  });

  it("selects ADB candidates with Link-style scoring, failover, and tunnel cleanup", async () => {
    const deadPort = await closedLoopbackPort();
    let mockPort = 0;
    let adbAvailable = true;
    const runner = new FakeAdbRunner((args) => {
      if (args[0] === "version") return adbOk("Android Debug Bridge version 1.0.41\n");
      if (args[0] === "devices") {
        return adbOk(
          adbAvailable
            ? "List of devices attached\nSERIAL-1 device product:phone model:Mock transport_id:1\n"
            : "List of devices attached\n",
        );
      }
      if (args.includes("forward") && args.includes("tcp:0")) {
        return adbAvailable ? adbOk(`${mockPort}\n`) : { stdout: "", stderr: "device offline", exitCode: 1 };
      }
      return adbOk();
    });
    const fixture = await makeFixture({ adb: { runner } });
    mockPort = fixture.endpoint.port;
    await fixture.peerStore.update(phoneDevice.id, {
      lastLan: { host: "127.0.0.1", port: deadPort },
      endpoints: [{ transport: "lan", host: "127.0.0.1", port: deadPort, source: "test" }],
    });

    const connected = await fixture.bridge.connect();
    expect(connected.transport).toBe("adb");
    expect(connected.endpoint).toMatchObject({ kind: "adb", host: "127.0.0.1", serial: "SERIAL-1" });
    expect(runner.calls).toContainEqual(["-s", "SERIAL-1", "forward", "tcp:0", "tcp:47924"]);
    await fixture.bridge.tap(undefined, { ref: "n2" });

    fixture.mock.dropConnections();
    await waitFor(() => fixture.bridge.listDevices().devices[0].connected === false, 2000, "drop");
    await waitFor(
      () => runner.calls.some((call) => call.includes("forward") && call.includes("--remove")),
      2000,
      "ADB tunnel cleanup",
    );

    await fixture.peerStore.update(phoneDevice.id, {
      lastLan: { host: fixture.endpoint.host, port: fixture.endpoint.port },
      endpoints: [{ transport: "lan", host: fixture.endpoint.host, port: fixture.endpoint.port, source: "test" }],
    });
    adbAvailable = false;
    const reconnected = await fixture.bridge.connect();
    expect(reconnected.transport).toBe("lan");

    await fixture.bridge.disconnect();
  });

  it("does not touch ADB when LAN is forced and reports adb_unavailable for no authorized device", async () => {
    const runner = new FakeAdbRunner((args) => {
      if (args[0] === "version") return adbOk("Android Debug Bridge version 1.0.41\n");
      if (args[0] === "devices") return adbOk("List of devices attached\n");
      return adbOk();
    });
    const fixture = await makeFixture({ adb: { runner } });
    const connected = await fixture.bridge.connect(undefined, { transport: "lan" });
    expect(connected.transport).toBe("lan");
    expect(runner.calls).toHaveLength(0);

    await fixture.bridge.disconnect();
    const error = await fixture.bridge.connect(undefined, { transport: "adb" }).catch((unknown) => unknown);
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).code).toBe("adb_unavailable");
    expect((error as BridgeError).message).toContain("no authorized ADB device");
  });

  it("uses an injected transport for endpoint selection without bypassing pinning", async () => {
    const recording = new RecordingTransport(new TlsBridgeTransport());
    const fixture = await makeFixture({ bridge: { transport: recording } });
    const connected = await fixture.bridge.connect();
    expect(connected.transport).toBe("lan");
    expect(recording.seen).toHaveLength(1);
    expect(recording.seen[0]).toMatchObject({
      kind: "lan",
      host: fixture.endpoint.host,
      port: fixture.endpoint.port,
    });
  });
});
