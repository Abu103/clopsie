/**
 * Issue #77: a phone capture error answer carries the capture id in its message
 * ("capture <id>: ..." / "capture <id> refused: ..."). The PC must reject the
 * matching capture waiter with the phone error instead of waiting for the
 * capture timeout, ignore unknown or late ids, and clear the timer on close.
 */
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgePeerCache } from "../src/state.js";
import { BridgeError } from "../src/errors.js";
import { BridgeFrameDecoder, encodeBridgeFrame } from "../src/frames.js";
import { BridgeFrameStream } from "../src/frame-stream.js";
import {
  BRIDGE_DEFAULT_CAPABILITIES,
  BRIDGE_PC_DEFAULT_CAPABILITIES,
  type BridgeHelloMessage,
  type BridgeMessage,
} from "../src/protocol.js";
import { BridgeSession } from "../src/session.js";
import { validateBridgeMessage } from "../src/validation.js";
import {
  delay,
  phoneDevice,
  sampleNodes,
  setupBridge,
  waitFor,
  type BridgeFixture,
  type SetupBridgeOptions,
} from "./helpers.js";

const fixtures: BridgeFixture[] = [];

async function makeFixture(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const fixture = await setupBridge(options);
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
});

interface Observed<T> {
  settled: boolean;
  value: T | undefined;
  error: unknown;
  done: Promise<void>;
}

/** Attach handlers immediately so a rejection is never unhandled. */
function observe<T>(promise: Promise<T>): Observed<T> {
  const observed: Observed<T> = {
    settled: false,
    value: undefined,
    error: undefined,
    done: Promise.resolve(),
  };
  observed.done = promise.then(
    (value) => {
      observed.settled = true;
      observed.value = value;
    },
    (error: unknown) => {
      observed.settled = true;
      observed.error = error;
    },
  );
  return observed;
}

const CAPTURE_ID_CAPABILITIES = [...BRIDGE_DEFAULT_CAPABILITIES, "capture-id"] as const;

describe("issue 77 capture error correlation", () => {
  it("rejects only the matching capture waiter promptly with the phone code and message", async () => {
    const fixture = await makeFixture({
      mock: { capabilities: CAPTURE_ID_CAPABILITIES, autoCapture: false },
      bridge: { captureTimeoutMs: 5000 },
    });
    await fixture.bridge.connect();

    const first = observe(fixture.bridge.screenshot());
    const second = observe(fixture.bridge.screenshot());
    await waitFor(() => fixture.mock.capturesReceived.length === 2, 2000, "two capture requests");
    const [firstId, secondId] = fixture.mock.capturesReceived;
    expect(firstId).not.toBe(secondId);

    const secondFailure = "the capture queue is full";
    const startedAt = Date.now();
    await fixture.mock.pushError("busy", `capture ${secondId}: ${secondFailure}`);
    await waitFor(() => second.settled, 1000, "matching capture error rejection");

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(second.error).toBeInstanceOf(BridgeError);
    expect(second.error).toMatchObject({
      code: "remote_error",
      reason: undefined,
      details: { remoteCode: "busy" },
    });
    expect((second.error as BridgeError).message).toContain(secondFailure);
    expect((second.error as BridgeError).message).toContain(`capture ${secondId}`);

    // The unrelated waiter stays pending, and the session is not torn down.
    await delay(50);
    expect(first.settled).toBe(false);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(true);

    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x2a, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ captureId: firstId, data: frame });
    await waitFor(() => first.settled, 2000, "first capture answer");
    expect(first.error).toBeUndefined();
    expect(first.value?.screenshot.captureId).toBe(firstId);
    expect(first.value?.screenshot.data[4]).toBe(0x2a);

    // A duplicate frame for the capture that already failed is a late answer:
    // keep the session up and do not settle anything twice.
    await fixture.mock.pushScreenshot({
      captureId: secondId,
      data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x2b, 0xff, 0xd9]),
    });
    await delay(100);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(true);
  });

  it("ignores a capture error with an unknown id and keeps the session up", async () => {
    const fixture = await makeFixture({
      mock: { capabilities: CAPTURE_ID_CAPABILITIES, autoCapture: false },
      bridge: { captureTimeoutMs: 5000 },
    });
    await fixture.bridge.connect();

    const pending = observe(fixture.bridge.screenshot());
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");
    const captureId = fixture.mock.capturesReceived[0];

    // permission_denied would normally fail the session; a capture id means this
    // is a capture answer, and an unknown id must be ignored instead.
    await fixture.mock.pushError(
      "permission_denied",
      "capture 00000000-0000-4000-8000-000000000000: not an in-flight capture",
    );
    await delay(100);

    expect(pending.settled).toBe(false);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(true);

    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x3b, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ captureId, data: frame });
    await waitFor(() => pending.settled, 2000, "capture answer after ignored error");
    expect(pending.error).toBeUndefined();
    expect(pending.value?.screenshot.data[4]).toBe(0x3b);

    // A second frame for the same capture is late: ignore it without throwing.
    await fixture.mock.pushScreenshot({
      captureId,
      data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x3c, 0xff, 0xd9]),
    });
    await delay(100);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(true);

    // Repeated late frames for the same settled capture stay harmless.
    await fixture.mock.pushScreenshot({
      captureId,
      data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x3d, 0xff, 0xd9]),
    });
    await delay(100);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(true);
  });

  it("does not treat a prose capture error as a capture answer", async () => {
    const fixture = await makeFixture({
      mock: { capabilities: CAPTURE_ID_CAPABILITIES, autoCapture: false },
      bridge: { captureTimeoutMs: 5000 },
    });
    await fixture.bridge.connect();

    const pending = observe(fixture.bridge.screenshot());
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");

    // "capture failed:" is prose, not the phone's "capture <uuid>:" prefix.
    // A permission_denied error without a real capture id stays fatal, exactly
    // as it did before capture correlation existed.
    await fixture.mock.pushError("permission_denied", "capture failed: secure window");
    await waitFor(
      () => fixture.bridge.listDevices().devices[0].connected === false,
      1500,
      "fatal permission_denied",
    );
    await pending.done;
    expect(pending.error).toMatchObject({ code: "permission_denied" });
  });

  it("still times out without an answer and ignores a late error answer", async () => {
    const fixture = await makeFixture({
      mock: { capabilities: CAPTURE_ID_CAPABILITIES, autoCapture: false },
      bridge: { captureTimeoutMs: 150 },
    });
    await fixture.bridge.connect();

    const pending = observe(fixture.bridge.screenshot());
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");
    const captureId = fixture.mock.capturesReceived[0];

    await waitFor(() => pending.settled, 2000, "capture timeout");
    expect(pending.error).toBeInstanceOf(BridgeError);
    expect(pending.error).toMatchObject({ code: "timeout", reason: "capture_timeout" });

    // A late answer after the timeout has no waiter left: it must not throw,
    // resolve twice, or tear the session down.
    await fixture.mock.pushError("busy", `capture ${captureId}: answered too late`);
    await delay(100);
    const device = fixture.bridge.listDevices().devices[0];
    expect(device.connected).toBe(true);
    expect(device.lastError).toBeNull();
    expect(pending.error).toMatchObject({ code: "timeout", reason: "capture_timeout" });
  });
});

describe("issue 77 capture timer lifecycle", () => {
  it("clears the capture timeout on close", async () => {
    const phoneToSession = new PassThrough();
    const sessionToPhone = new PassThrough();
    const stream = new BridgeFrameStream(phoneToSession, sessionToPhone);
    const phoneHello: BridgeHelloMessage = {
      type: "hello",
      protocol: 1,
      device: { ...phoneDevice },
      capabilities: [...CAPTURE_ID_CAPABILITIES],
    };

    phoneToSession.write(
      encodeBridgeFrame(
        validateBridgeMessage({
          type: "snapshot",
          seq: 1,
          timestamp: Date.now(),
          package: "com.clopsie.mock",
          screen: { width: 1080, height: 2400 },
          nodes: sampleNodes(),
        }),
      ),
    );

    const session = await BridgeSession.start({
      peer: { device: { ...phoneDevice }, fingerprint: "test-peer", pairedAt: Date.now() },
      prepared: {
        stream,
        endpoint: { kind: "lan", host: "127.0.0.1", port: 47924 },
        phoneHello,
        latencyMs: 0,
        localCapabilities: [...BRIDGE_PC_DEFAULT_CAPABILITIES],
      },
      cache: new BridgePeerCache(),
      includeScreenshots: false,
      maxFps: 5,
      maxEvents: 500,
      actionTimeoutMs: 1000,
      captureTimeoutMs: 5000,
      initialSnapshotTimeoutMs: 1000,
      onClosed: () => {},
    });

    // Drain the outbound capture frame so the stream write is observed.
    const decoder = new BridgeFrameDecoder();
    const outbound: BridgeMessage[] = [];
    sessionToPhone.on("data", (chunk: Buffer) => {
      outbound.push(...decoder.push(chunk));
    });

    vi.useFakeTimers();
    const pending = observe(session.captureScreenshot());
    await vi.advanceTimersByTimeAsync(0);
    expect(outbound.some((message) => message.type === "capture")).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);

    session.close();
    await pending.done;
    expect(pending.error).toMatchObject({ code: "connection_closed" });
    expect(vi.getTimerCount()).toBe(0);

    // Advancing past the capture timeout must not schedule or fire anything else.
    await vi.advanceTimersByTimeAsync(5000);
    expect(pending.error).toMatchObject({ code: "connection_closed" });
  });
});