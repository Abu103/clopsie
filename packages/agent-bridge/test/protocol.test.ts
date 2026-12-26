/**
 * Task C launchApp unknown-foreground code: the PC protocol closed set accepts
 * `foreground_unknown`, and an action.result carrying it surfaces as
 * action_failed with reason `foreground_unknown` and a reason-aware hint.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError, bridgeErrorHint } from "../src/errors.js";
import {
  BRIDGE_ACTION_ERROR_CODES,
  BRIDGE_DEFAULT_CAPABILITIES,
  BRIDGE_V1_2_CAPABILITIES,
  normalizeBridgeActionErrorCode,
} from "../src/protocol.js";
import { validateBridgeMessage } from "../src/validation.js";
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

async function connectedEye(options: SetupBridgeOptions): Promise<BridgeFixture> {
  const fixture = await makeFixture(options);
  await fixture.bridge.connect();
  await fixture.bridge.eyeStart(undefined, { maxFps: 5 });
  await waitFor(() => {
    try {
      return fixture.bridge.eyeState().state.revision > 0;
    } catch {
      return false;
    }
  }, 3000, "Eye state");
  return fixture;
}

describe("Agent Bridge foreground_unknown code", () => {
  it("adds foreground_unknown to the closed action.result code set", () => {
    expect(BRIDGE_ACTION_ERROR_CODES).toContain("foreground_unknown");
    expect(normalizeBridgeActionErrorCode("foreground_unknown")).toBe("foreground_unknown");
    expect(normalizeBridgeActionErrorCode("some_future_code")).toBe("failed");
  });

  it("accepts action.result code foreground_unknown when action-error-code is negotiated", () => {
    const validated = validateBridgeMessage(
      {
        type: "action.result",
        id: "a1",
        ok: false,
        error: "the foreground window could not be determined",
        code: "foreground_unknown",
        elapsedMs: 2001,
      },
      { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "action-error-code"] },
    );
    expect(validated).toMatchObject({ code: "foreground_unknown", elapsedMs: 2001 });
  });

  it("maps a phone launchApp foreground_unknown result to action_failed reason foreground_unknown", async () => {
    const fixture = await connectedEye({
      mock: {
        capabilities: [
          ...BRIDGE_DEFAULT_CAPABILITIES,
          "action-error-code",
          ...BRIDGE_V1_2_CAPABILITIES,
        ],
        actionHandler: (action) => {
          if (action.action === "launchApp") {
            return {
              ok: false,
              error: "the foreground window could not be determined within 2000 ms",
              code: "foreground_unknown",
            };
          }
          return { ok: true };
        },
      },
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 200 } },
    });

    const error = await fixture.bridge
      .eyeAct(undefined, {
        action: "launchApp",
        package: "com.example.launcher",
        settleTimeoutMs: 50,
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    expect(bridgeError.code).toBe("action_failed");
    expect(bridgeError.reason).toBe("foreground_unknown");
    expect(bridgeError.details?.code).toBe("foreground_unknown");
    expect(bridgeError.message).toContain("foreground window could not be determined");
    expect(bridgeErrorHint(bridgeError)).toMatch(/foreground/i);
  });
});
