import { afterEach, describe, expect, it } from "vitest";
import { setupBridge, waitFor, type BridgeFixture } from "../test/helpers.js";
import { AgentBridgeDriver } from "./driver.js";

const fixtures: BridgeFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
});

describe("AgentBridgeDriver against the loopback mock bridge", () => {
  it("maps connect, eye start, state, action, screenshot, and stop to the real bridge surface", async () => {
    const fixture = await setupBridge({
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 200 } },
    });
    fixtures.push(fixture);
    const driver = new AgentBridgeDriver(fixture.bridge, { device: fixture.peerRecord.device.name });

    await driver.connect();
    await driver.eyeStart();
    const state = await driver.eyeState();
    expect(state.app.package).toBe("com.clopsie.mock");
    const save = state.interactive.find((node) => node.label === "Save");
    expect(save?.ref).toBe("e2");

    const action = await driver.eyeAct({ action: "tap", ref: save?.ref, settleTimeoutMs: 200 });
    expect(action.action).toMatchObject({ ok: true, action: "tap" });
    expect(action.state.revision).toBeGreaterThanOrEqual(1);

    const screenshot = await driver.screenshot();
    expect(screenshot.bytes).toBeGreaterThan(0);
    expect(screenshot.width).toBe(1080);

    expect(driver.status().sensitivePackages.length).toBeGreaterThan(0);
    await driver.stop();
    await waitFor(() => fixture.mock.connectionCount === 0, 2_000, "mock connection close");
  });
});