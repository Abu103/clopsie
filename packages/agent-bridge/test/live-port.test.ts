import { afterEach, describe, expect, it } from "vitest";
import { createLiveDriverPort } from "../src/live-port.js";
import { MOCK_JPEG_BYTES } from "../src/mock-bridge.js";
import { BRIDGE_DEFAULT_CAPABILITIES } from "../src/protocol.js";
import { setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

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

describe("live driver bridge port", () => {
  it("subscribes at <=3 fps, forwards LiveIngest messages, and restores the subscription", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    const previous = fixture.bridge.getSessionSubscription();
    const port = createLiveDriverPort(fixture.bridge);
    const messages: Array<Record<string, unknown>> = [];
    const off = port.onMessage((message) => {
      messages.push(message as Record<string, unknown>);
    });

    await expect(port.subscribe({ includeScreenshots: true, maxFps: 4 })).rejects.toThrowError(/maxFps/);
    expect(fixture.bridge.getSessionSubscription()).toEqual(previous);

    await port.subscribe({ includeScreenshots: true, maxFps: 3 });
    expect(fixture.bridge.getSessionSubscription()).toMatchObject({
      includeScreenshots: true,
      maxFps: 3,
    });

    await waitFor(() => messages.some((message) => message.type === "snapshot"), 3_000, "snapshot");
    const snapshot = messages.find((message) => message.type === "snapshot");
    expect(snapshot).toMatchObject({
      type: "snapshot",
      package: "com.clopsie.mock",
      screen: { width: 1080, height: 2400 },
    });
    expect(Array.isArray(snapshot?.nodes)).toBe(true);
    expect((snapshot?.nodes as unknown[]).length).toBe(3);

    await fixture.mock.pushEvent({ event: "window", detail: { title: "Home" } });
    await fixture.mock.pushScreenshot({ data: MOCK_JPEG_BYTES, width: 16, height: 16 });
    await waitFor(
      () =>
        messages.some((message) => message.type === "event") &&
        messages.some((message) => message.type === "screenshot"),
      3_000,
      "event and screenshot",
    );
    const event = messages.find((message) => message.type === "event");
    expect(event).toMatchObject({
      type: "event",
      event: "window",
      package: "com.clopsie.mock",
      detail: { title: "Home" },
    });
    const screenshot = messages.find((message) => message.type === "screenshot");
    expect(screenshot).toMatchObject({
      type: "screenshot",
      format: "jpeg",
      width: 16,
      height: 16,
    });
    expect(Buffer.from(screenshot?.data as string, "base64").equals(MOCK_JPEG_BYTES)).toBe(true);

    off();
    const countBefore = messages.length;
    await fixture.mock.pushEvent({ event: "window", detail: { title: "After off" } });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    expect(messages.length).toBe(countBefore);

    await port.unsubscribe?.();
    expect(fixture.bridge.getSessionSubscription()).toEqual(previous);
  });

  it("maps driver actions to wire actions and propagates bridge refusals", async () => {
    const fixture = await makeFixture({
      mock: {
        capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "launch-app", "action-error-code"],
        actionHandler: (action) =>
          action.action === "type"
            ? { ok: false, error: "password field refused", code: "password_refused" }
            : { ok: true },
      },
    });
    await fixture.bridge.connect();
    const port = createLiveDriverPort(fixture.bridge);

    await expect(port.act({ action: "tap", ref: "n2" })).resolves.toEqual({ ok: true });
    await expect(
      port.act({ action: "swipe", x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 150 }),
    ).resolves.toEqual({ ok: true });
    await expect(port.act({ action: "launchApp", package: "com.example.app" })).resolves.toEqual({
      ok: true,
    });

    await waitFor(() => fixture.mock.receivedActions.length >= 3, 3_000, "three actions");
    expect(fixture.mock.receivedActions[0]).toMatchObject({ type: "action", action: "tap", ref: "n2" });
    expect(fixture.mock.receivedActions[1]).toMatchObject({
      type: "action",
      action: "swipe",
      x: [1, 3],
      y: [2, 4],
      durationMs: 150,
    });
    expect(fixture.mock.receivedActions[2]).toMatchObject({
      type: "action",
      action: "launchApp",
      package: "com.example.app",
    });

    const refused = await port.act({ action: "type", text: "secret", ref: "n3" });
    expect(refused).toMatchObject({ ok: false, code: "action_failed", reason: "password_refused" });
    expect(refused.message).toContain("password field refused");

    const stale = await port.act({ action: "tap", ref: "n999" });
    expect(stale).toMatchObject({ ok: false, code: "stale_ref" });
    expect(fixture.mock.receivedActions).toHaveLength(4);
  });
});
