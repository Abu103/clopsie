import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import { buildBridgeActionInput, parseEyeActInput } from "../src/eye-actions.js";
import type { MockActionResult } from "../src/mock-bridge.js";
import {
  BRIDGE_DEFAULT_CAPABILITIES,
  BRIDGE_PC_DEFAULT_CAPABILITIES,
  BRIDGE_V1_1_CAPABILITIES,
  type BridgeNode,
} from "../src/protocol.js";
import { validateBridgeMessage } from "../src/validation.js";
import { delay, setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

const TINY_JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";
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

function expectProtocolError(fn: () => unknown, reason?: string): BridgeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    expect(bridgeError.code).toBe("protocol_error");
    if (reason !== undefined) expect(bridgeError.reason).toBe(reason);
    return bridgeError;
  }
  throw new Error("expected protocol_error");
}

function baseNodes(): BridgeNode[] {
  return [
    { ref: "n1", role: "window", label: "Home", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
    {
      ref: "n2",
      role: "button",
      label: "Save",
      text: "Save",
      flags: ["clickable", "enabled"],
      bounds: [48, 1900, 672, 2010],
      parent: "n1",
    },
  ];
}

const SCROLL_ACTION = {
  type: "action",
  id: "a1",
  action: "scroll",
  ref: "n2",
  direction: "forward",
};

const FOCUS_ACTION = {
  type: "action",
  id: "a2",
  action: "focus",
  ref: "n2",
};

const SCREENSHOT_WITH_CAPTURE_ID = {
  type: "screenshot",
  seq: 4,
  timestamp: 1760000000300,
  format: "jpeg",
  width: 1080,
  height: 2400,
  data: TINY_JPEG_BASE64,
  captureId: "capture-1",
};

function snapshotWithTruncated() {
  return {
    type: "snapshot",
    seq: 1,
    timestamp: 1760000000000,
    package: "com.example.app",
    screen: { width: 1080, height: 2400 },
    nodes: baseNodes(),
    truncated: true,
  };
}

function snapshotWithNodePackage() {
  const nodes = baseNodes();
  nodes[1].package = "com.example.dialog";
  return {
    type: "snapshot",
    seq: 1,
    timestamp: 1760000000000,
    package: "com.example.app",
    screen: { width: 1080, height: 2400 },
    nodes,
  };
}

const ACTION_RESULT_WITH_CODE = {
  type: "action.result",
  id: "a1",
  ok: false,
  error: "ref n12 is stale",
  code: "stale_ref",
  elapsedMs: 12,
};

describe("Agent Bridge v1.1 hello capabilities", () => {
  it("advertises v1.1 receive capabilities in the PC hello and ignores unknown phone capabilities", async () => {
    const fixture = await makeFixture({
      mock: { capabilities: [...BRIDGE_V1_1_CAPABILITIES, "future-capability"] },
    });
    const connected = await fixture.bridge.connect();
    expect(fixture.mock.clientHelloCapabilities).toHaveLength(1);
    expect(fixture.mock.clientHelloCapabilities[0]).toEqual(expect.arrayContaining([...BRIDGE_PC_DEFAULT_CAPABILITIES]));
    expect(fixture.mock.clientHelloCapabilities[0]).toEqual(
      expect.arrayContaining(["capture-id", "node-package", "snapshot-truncated", "action-error-code"]),
    );
    expect(connected.phone.capabilities).toEqual(expect.arrayContaining([...BRIDGE_V1_1_CAPABILITIES]));
    expect(connected.phone.capabilities).toContain("future-capability");
  });

  it("accepts each capability when advertised and rejects it when not advertised", () => {
    expect(validateBridgeMessage(SCROLL_ACTION, { capabilities: ["scroll"] })).toMatchObject({
      type: "action",
      action: "scroll",
      ref: "n2",
      direction: "forward",
    });
    expectProtocolError(() => validateBridgeMessage(SCROLL_ACTION, { capabilities: BRIDGE_DEFAULT_CAPABILITIES }));

    expect(validateBridgeMessage(FOCUS_ACTION, { capabilities: ["focus"] })).toMatchObject({
      type: "action",
      action: "focus",
      ref: "n2",
    });
    expectProtocolError(() => validateBridgeMessage(FOCUS_ACTION, { capabilities: BRIDGE_DEFAULT_CAPABILITIES }));

    expect(
      validateBridgeMessage(SCREENSHOT_WITH_CAPTURE_ID, { capabilities: ["capture-id"] }),
    ).toMatchObject({ type: "screenshot", captureId: "capture-1" });
    expectProtocolError(() =>
      validateBridgeMessage(SCREENSHOT_WITH_CAPTURE_ID, { capabilities: BRIDGE_DEFAULT_CAPABILITIES }),
    );

    expect(
      validateBridgeMessage(snapshotWithNodePackage(), { capabilities: ["node-package"] }),
    ).toMatchObject({
      type: "snapshot",
      nodes: [
        expect.objectContaining({ ref: "n1" }),
        expect.objectContaining({ ref: "n2", package: "com.example.dialog" }),
      ],
    });
    expectProtocolError(() =>
      validateBridgeMessage(snapshotWithNodePackage(), { capabilities: BRIDGE_DEFAULT_CAPABILITIES }),
    );

    expect(
      validateBridgeMessage(snapshotWithTruncated(), { capabilities: ["snapshot-truncated"] }),
    ).toMatchObject({ type: "snapshot", truncated: true });
    expectProtocolError(() =>
      validateBridgeMessage(snapshotWithTruncated(), { capabilities: BRIDGE_DEFAULT_CAPABILITIES }),
    );

    expect(
      validateBridgeMessage(ACTION_RESULT_WITH_CODE, { capabilities: ["action-error-code"] }),
    ).toMatchObject({ type: "action.result", code: "stale_ref", elapsedMs: 12 });
    expectProtocolError(() =>
      validateBridgeMessage(ACTION_RESULT_WITH_CODE, { capabilities: BRIDGE_DEFAULT_CAPABILITIES }),
    );
  });

  it("degrades unknown action.result codes to failed without throwing and validates types", () => {
    const unknown = validateBridgeMessage(
      { ...ACTION_RESULT_WITH_CODE, code: "some_future_code" },
      { capabilities: ["action-error-code"] },
    );
    expect(unknown).toMatchObject({ type: "action.result", code: "failed", elapsedMs: 12 });
    expect(
      validateBridgeMessage(
        { type: "action.result", id: "a1", ok: false, error: "x", code: "not_actionable" },
        { capabilities: ["action-error-code"] },
      ),
    ).toMatchObject({ code: "failed" });
    expectProtocolError(() =>
      validateBridgeMessage(
        { ...ACTION_RESULT_WITH_CODE, code: 42 },
        { capabilities: ["action-error-code"] },
      ),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { ...ACTION_RESULT_WITH_CODE, elapsedMs: -1 },
        { capabilities: ["action-error-code"] },
      ),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { ...ACTION_RESULT_WITH_CODE, code: "x".repeat(65) },
        { capabilities: ["action-error-code"] },
      ),
    );
    expectProtocolError(() => validateBridgeMessage({ ...snapshotWithTruncated(), truncated: "yes" }, { capabilities: ["snapshot-truncated"] }));
    expectProtocolError(() =>
      validateBridgeMessage(
        { ...SCREENSHOT_WITH_CAPTURE_ID, captureId: "bad id" },
        { capabilities: ["capture-id"] },
      ),
    );
  });
});

describe("Agent Bridge v1.1 scroll and focus actions", () => {
  it("validates scroll ref/anchor exclusivity and focus ref-only shape", () => {
    const capabilities = { capabilities: ["scroll", "focus"] };
    expect(
      validateBridgeMessage({ type: "action", id: "a1", action: "scroll", direction: "forward" }, capabilities),
    ).toMatchObject({ action: "scroll", direction: "forward" });
    expect(
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "backward", x: 10, y: 20 },
        capabilities,
      ),
    ).toMatchObject({ action: "scroll", direction: "backward", x: 10, y: 20 });
    expect(
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "left", ref: "n2" },
        capabilities,
      ),
    ).toMatchObject({ action: "scroll", direction: "left", ref: "n2" });
    expect(
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "right", x: 0, y: 0 },
        capabilities,
      ),
    ).toMatchObject({ action: "scroll", direction: "right", x: 0, y: 0 });

    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a1", action: "scroll", ref: "n2" }, capabilities),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "diagonal" },
        capabilities,
      ),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "forward", ref: "n2", x: 10, y: 20 },
        capabilities,
      ),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "forward", ref: "n2", x: 10 },
        capabilities,
      ),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a1", action: "scroll", direction: "forward", x: 10 }, capabilities),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a1", action: "scroll", direction: "forward", y: 10 }, capabilities),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "forward", ref: "n2", text: "x" },
        capabilities,
      ),
    );
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a1", action: "scroll", direction: "forward", ref: "n2", durationMs: 100 },
        capabilities,
      ),
    );

    expect(
      validateBridgeMessage({ type: "action", id: "a2", action: "focus", ref: "n2" }, capabilities),
    ).toMatchObject({ action: "focus", ref: "n2" });
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a2", action: "focus" }, capabilities),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a2", action: "focus", ref: "n2", x: 1, y: 2 }, capabilities),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a2", action: "focus", ref: "n2", text: "x" }, capabilities),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a2", action: "focus", ref: "n2", durationMs: 50 }, capabilities),
    );

    expect(() => parseEyeActInput({ action: "scroll", direction: "forward", ref: "e2", x: 1, y: 2 })).toThrow();
    expect(() => parseEyeActInput({ action: "scroll", direction: "forward", x: 1 })).toThrow();
    expect(() => parseEyeActInput({ action: "scroll", direction: "forward", text: "x" })).toThrow();
    expect(() => parseEyeActInput({ action: "scroll", ref: "e2" })).toThrow();
    expect(() => parseEyeActInput({ action: "focus" })).toThrow();
    expect(() => parseEyeActInput({ action: "focus", ref: "e2", y: 2 })).toThrow();
    expect(
      buildBridgeActionInput(parseEyeActInput({ action: "scroll", direction: "backward", x: 10, y: 20 }), (ref) => ref),
    ).toEqual({ action: "scroll", direction: "backward", x: 10, y: 20 });
    expect(
      buildBridgeActionInput(parseEyeActInput({ action: "focus", ref: "e2" }), () => "n2"),
    ).toEqual({ action: "focus", ref: "n2" });
  });

  it("sends scroll and focus only when the phone advertised them", async () => {
    const fixture = await makeFixture({
      mock: { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "scroll", "focus"] },
      bridge: { eye: { settleTimeoutMs: 50 } },
    });
    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();

    const scrollRef = await fixture.bridge.eyeAct(undefined, {
      action: "scroll",
      direction: "forward",
      ref: "e2",
    });
    expect(scrollRef.action).toMatchObject({ ok: true, action: "scroll" });
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({
      type: "action",
      action: "scroll",
      direction: "forward",
      ref: "n2",
    });
    expect(fixture.mock.receivedActions.at(-1)?.x).toBeUndefined();

    await fixture.bridge.eyeAct(undefined, { action: "scroll", direction: "backward", x: 100, y: 200 });
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({
      action: "scroll",
      direction: "backward",
      x: 100,
      y: 200,
    });
    expect(fixture.mock.receivedActions.at(-1)?.ref).toBeUndefined();

    await fixture.bridge.eyeAct(undefined, { action: "scroll", direction: "left" });
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({ action: "scroll", direction: "left" });
    expect(fixture.mock.receivedActions.at(-1)?.ref).toBeUndefined();

    await fixture.bridge.eyeAct(undefined, { action: "focus", ref: "e2" });
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({ action: "focus", ref: "n2" });

    const beforeOutOfBounds = fixture.mock.receivedActions.length;
    await expect(
      fixture.bridge.eyeAct(undefined, { action: "scroll", direction: "forward", x: 5000, y: 10 }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(fixture.mock.receivedActions).toHaveLength(beforeOutOfBounds);

    const legacy = await makeFixture({ bridge: { eye: { settleTimeoutMs: 50 } } });
    await legacy.bridge.connect();
    await legacy.bridge.eyeStart();
    await expect(
      legacy.bridge.eyeAct(undefined, { action: "scroll", direction: "forward", ref: "e2" }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    await expect(
      legacy.bridge.eyeAct(undefined, { action: "focus", ref: "e2" }),
    ).rejects.toMatchObject({ code: "invalid_argument" });
    expect(legacy.mock.receivedActions).toHaveLength(0);
  });
});

describe("Agent Bridge v1.1 screenshot captureId correlation", () => {
  it("resolves concurrent captures by captureId even out of order and echoes the id", async () => {
    const fixture = await makeFixture({
      mock: {
        capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "capture-id"],
        autoCapture: false,
      },
    });
    await fixture.bridge.connect();
    const first = fixture.bridge.screenshot();
    const second = fixture.bridge.screenshot();
    await waitFor(() => fixture.mock.capturesReceived.length === 2, 2000, "two capture requests");
    const [firstId, secondId] = fixture.mock.capturesReceived;
    expect(firstId).not.toBe(secondId);

    const frameSecond = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x0b, 0xff, 0xd9]);
    const frameFirst = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x0a, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ captureId: secondId, data: frameSecond });
    const secondResult = await second;
    expect(secondResult.screenshot.captureId).toBe(secondId);
    expect(secondResult.meta.captureId).toBe(secondId);
    expect(secondResult.screenshot.data[4]).toBe(0x0b);

    await fixture.mock.pushScreenshot({ captureId: firstId, data: frameFirst });
    const firstResult = await first;
    expect(firstResult.screenshot.captureId).toBe(firstId);
    expect(firstResult.meta.captureId).toBe(firstId);
    expect(firstResult.screenshot.data[4]).toBe(0x0a);

    const legacyEcho = await makeFixture({
      mock: { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "capture-id"] },
    });
    await legacyEcho.bridge.connect();
    const shot = await legacyEcho.bridge.screenshot();
    expect(legacyEcho.mock.capturesReceived).toHaveLength(1);
    expect(shot.screenshot.captureId).toBe(legacyEcho.mock.capturesReceived[0]);
    expect(shot.meta.captureId).toBe(legacyEcho.mock.capturesReceived[0]);
  });

  it("rejects a capture response whose id does not match an in-flight request", async () => {
    const fixture = await makeFixture({
      mock: {
        capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "capture-id"],
        autoCapture: false,
      },
    });
    await fixture.bridge.connect();
    const pending = fixture.bridge.screenshot();
    // Attach the rejection handler before the frame arrives so the rejection is never unhandled.
    const rejection = expect(pending).rejects.toMatchObject({
      code: "protocol_error",
      reason: "capture_id_mismatch",
    });
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");
    await fixture.mock.pushScreenshot({ captureId: "wrong-capture-id" });
    await rejection;
    await waitFor(() => fixture.bridge.listDevices().devices[0].connected === false, 2000, "mismatch disconnect");
    expect(fixture.bridge.listDevices().devices[0].lastError?.code).toBe("protocol_error");
  });

  it("rejects captureId from a phone that did not advertise capture-id", async () => {
    const fixture = await makeFixture({
      mock: { forceV11Fields: true, autoCapture: false },
    });
    await fixture.bridge.connect();
    const pending = fixture.bridge.screenshot();
    const rejection = expect(pending).rejects.toMatchObject({ code: "protocol_error" });
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");
    await fixture.mock.pushScreenshot({ captureId: fixture.mock.capturesReceived[0] });
    await rejection;
    expect(fixture.bridge.listDevices().devices[0].lastError?.code).toBe("protocol_error");
  });

  it("keeps a pending capture waiter when a streamed captureId-less frame interleaves (capture-id negotiated)", async () => {
    const fixture = await makeFixture({
      mock: {
        capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "capture-id"],
        autoCapture: false,
      },
    });
    await fixture.bridge.connect();
    let settled = false;
    const pending = fixture.bridge.screenshot().then(
      (result) => {
        settled = true;
        return result;
      },
      (error: unknown) => {
        settled = true;
        throw error;
      },
    );
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");
    const captureId = fixture.mock.capturesReceived[0];

    // A streamed screenshot without captureId updates the cache but must never consume the waiter.
    const streamFrame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ data: streamFrame });
    await waitFor(
      () => fixture.bridge.listDevices().devices[0].screenshot?.seq === 2,
      2000,
      "streamed screenshot cached",
    );
    expect(settled).toBe(false);

    // The phone's real capture answer still resolves the waiter by id, with the capture frame.
    const captureFrame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ captureId, data: captureFrame });
    const result = await pending;
    expect(settled).toBe(true);
    expect(result.screenshot.captureId).toBe(captureId);
    expect(result.meta.captureId).toBe(captureId);
    expect(result.screenshot.data[4]).toBe(0x02);
    const device = fixture.bridge.listDevices().devices[0];
    expect(device.connected).toBe(true);
    expect(device.lastError).toBeNull();
  });

  it("still matches captureId-less capture answers FIFO for v1 peers", async () => {
    const fixture = await makeFixture({ mock: { autoCapture: false } });
    await fixture.bridge.connect();
    const pending = fixture.bridge.screenshot();
    await waitFor(() => fixture.mock.capturesReceived.length === 1, 2000, "capture request");

    // A v1 phone answers a capture with a captureId-less screenshot; the waiter resolves FIFO.
    const frame = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x03, 0xff, 0xd9]);
    await fixture.mock.pushScreenshot({ data: frame });
    const result = await pending;
    expect(result.screenshot.captureId).toBeUndefined();
    expect(result.screenshot.data[4]).toBe(0x03);

    // A captureId-less frame with no pending capture only updates the cache and keeps the session up.
    await fixture.mock.pushScreenshot({ data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x04, 0xff, 0xd9]) });
    await waitFor(
      () => fixture.bridge.listDevices().devices[0].screenshot?.seq === 3,
      2000,
      "second streamed screenshot cached",
    );
    const device = fixture.bridge.listDevices().devices[0];
    expect(device.connected).toBe(true);
    expect(device.lastError).toBeNull();
  });
});

describe("Agent Bridge v1.1 snapshots, action results, and v1 regression", () => {
  it("propagates snapshot truncated and node package when advertised", async () => {
    const nodes = baseNodes();
    nodes[0].package = "com.example.app";
    nodes[1].package = "com.example.dialog";
    const fixture = await makeFixture({
      mock: {
        capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "snapshot-truncated", "node-package"],
        initialSnapshot: { truncated: true, nodes },
      },
    });
    const connected = await fixture.bridge.connect();
    expect(connected.snapshot?.truncated).toBe(true);
    const snapshot = fixture.bridge.getSnapshot().snapshot;
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.nodes.find((node) => node.ref === "n2")?.package).toBe("com.example.dialog");
    expect(fixture.bridge.listDevices().devices[0].snapshot?.truncated).toBe(true);

    await fixture.bridge.eyeStart();
    expect(fixture.bridge.eyeState().state.truncated).toBe(true);
  });

  it("rejects snapshot v1.1 fields from a phone that did not advertise the capability", async () => {
    const fixture = await makeFixture({
      mock: { forceV11Fields: true, initialSnapshot: { truncated: true } },
    });
    await expect(fixture.bridge.connect()).rejects.toMatchObject({ code: "protocol_error" });
  });

  it("reports action.result code and elapsedMs, degrading unknown codes to failed", async () => {
    let handlerResult: MockActionResult = {
      ok: false,
      error: "ref n12 is stale",
      code: "stale_ref",
      elapsedMs: 12,
    };
    const fixture = await makeFixture({
      mock: {
        capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "action-error-code"],
        actionHandler: () => handlerResult,
      },
    });
    await fixture.bridge.connect();
    await expect(fixture.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({
      code: "action_failed",
      details: { code: "stale_ref", elapsedMs: 12 },
    });

    handlerResult = { ok: false, error: "weird", code: "some_future_code", elapsedMs: 3 };
    await expect(fixture.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({
      code: "action_failed",
      details: { code: "failed", elapsedMs: 3 },
    });

    handlerResult = { ok: true, elapsedMs: 7 };
    const ok = await fixture.bridge.tap(undefined, { ref: "n2" });
    expect(ok.result.elapsedMs).toBe(7);
  });

  it("keeps a v1 peer working end to end with FIFO captures and no v1.1 fields", async () => {
    const fixture = await makeFixture();
    const connected = await fixture.bridge.connect();
    expect(connected.phone.protocol).toBe(1);
    expect(connected.phone.capabilities).toEqual([...BRIDGE_DEFAULT_CAPABILITIES]);
    expect(connected.latestSnapshotSeq).toBe(1);

    await fixture.bridge.tap(undefined, { ref: "n2" });
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({ action: "tap", ref: "n2" });

    const waiting = fixture.bridge.waitForChange(undefined, 1, 1000);
    await delay(20);
    await fixture.mock.pushDiff(
      [
        {
          ref: "n2",
          role: "button",
          label: "Done",
          text: "Done",
          flags: ["clickable", "enabled"],
          bounds: [48, 1900, 672, 2010],
          parent: "n1",
        },
      ],
      [],
    );
    const changed = await waiting;
    expect(changed.changed).toBe(true);
    expect(changed.snapshot?.nodes.find((node) => node.ref === "n2")?.label).toBe("Done");

    const shot = await fixture.bridge.screenshot();
    expect(shot.meta.width).toBe(1080);
    expect(shot.meta.height).toBe(2400);
    expect(shot.screenshot.captureId).toBeUndefined();
    expect(shot.meta.captureId).toBeUndefined();
    expect(shot.screenshot.data.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });
});
