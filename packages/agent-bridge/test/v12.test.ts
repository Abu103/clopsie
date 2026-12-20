/**
 * Issue #73 Agent Bridge v1.2 PC side: launchApp/openUrl/notificationShade/
 * imeAction wire shape, capability gating, policy tables, error codes, and
 * reason-aware hints.
 */
import { afterEach, describe, expect, it } from "vitest";
import { redactUrlToOrigin, validateLaunchPackage, validateOpenUrl } from "../src/action-policy.js";
import { BridgeError, bridgeErrorHint } from "../src/errors.js";
import { buildBridgeActionInput, parseEyeActInput } from "../src/eye-actions.js";
import type { EyeActInput } from "../src/eye-types.js";
import {
  BRIDGE_ACTION_ERROR_CODES,
  BRIDGE_ALL_CAPABILITIES,
  BRIDGE_DEFAULT_CAPABILITIES,
  BRIDGE_PC_DEFAULT_CAPABILITIES,
  BRIDGE_V1_2_CAPABILITIES,
  bridgeActionCapability,
  isBridgeV12Action,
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

const V12_CAPABILITIES = { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, ...BRIDGE_V1_2_CAPABILITIES] };

function expectProtocolError(fn: () => unknown): BridgeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    expect(bridgeError.code).toBe("protocol_error");
    return bridgeError;
  }
  throw new Error("expected protocol_error");
}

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

describe("Agent Bridge v1.2 protocol constants", () => {
  it("declares the four capabilities, gates the four actions, and keeps them off the PC hello", () => {
    expect([...BRIDGE_V1_2_CAPABILITIES]).toEqual([
      "launch-app",
      "open-url",
      "notification-shade",
      "ime-action",
    ]);
    for (const capability of BRIDGE_V1_2_CAPABILITIES) {
      expect(BRIDGE_ALL_CAPABILITIES).toContain(capability);
      expect(BRIDGE_PC_DEFAULT_CAPABILITIES).not.toContain(capability);
    }
    expect(bridgeActionCapability("launchApp")).toBe("launch-app");
    expect(bridgeActionCapability("openUrl")).toBe("open-url");
    expect(bridgeActionCapability("notificationShade")).toBe("notification-shade");
    expect(bridgeActionCapability("imeAction")).toBe("ime-action");
    expect(bridgeActionCapability("tap")).toBeNull();
    expect(isBridgeV12Action("launchApp")).toBe(true);
    expect(isBridgeV12Action("tap")).toBe(false);
  });

  it("adds the six v1.2 codes to the closed set and normalizes unknown codes to failed", () => {
    for (const code of [
      "app_not_found",
      "not_launchable",
      "invalid_url",
      "no_handler",
      "no_ime_target",
      "unsupported",
    ]) {
      expect(BRIDGE_ACTION_ERROR_CODES).toContain(code);
      expect(normalizeBridgeActionErrorCode(code)).toBe(code);
    }
    expect(normalizeBridgeActionErrorCode("some_future_code")).toBe("failed");
  });
});

describe("Agent Bridge v1.2 wire validation", () => {
  it("accepts each action only with its own fields and canonicalizes the URL scheme", () => {
    expect(
      validateBridgeMessage(
        { type: "action", id: "a4", action: "launchApp", package: "com.android.settings" },
        V12_CAPABILITIES,
      ),
    ).toEqual({ type: "action", id: "a4", action: "launchApp", package: "com.android.settings" });

    const openUrl = validateBridgeMessage(
      { type: "action", id: "a5", action: "openUrl", url: "HTTPS://Example.com/Path?q=1" },
      V12_CAPABILITIES,
    );
    expect(openUrl).toMatchObject({ type: "action", action: "openUrl" });
    if (openUrl.type === "action") {
      expect(openUrl.url).toBe("https://example.com/Path?q=1");
    }

    expect(
      validateBridgeMessage(
        { type: "action", id: "a6", action: "notificationShade", mode: "open" },
        V12_CAPABILITIES,
      ),
    ).toMatchObject({ action: "notificationShade", mode: "open" });
    expect(
      validateBridgeMessage(
        { type: "action", id: "a7", action: "notificationShade", mode: "dismiss" },
        V12_CAPABILITIES,
      ),
    ).toMatchObject({ action: "notificationShade", mode: "dismiss" });
    expect(
      validateBridgeMessage({ type: "action", id: "a8", action: "imeAction" }, V12_CAPABILITIES),
    ).toEqual({ type: "action", id: "a8", action: "imeAction" });
  });

  it("treats unknown fields, wrong shapes, and an invalid mode as fatal protocol errors", () => {
    const invalid = [
      { type: "action", id: "a4", action: "launchApp", package: "com.example.app", ref: "n2" },
      { type: "action", id: "a4", action: "launchApp", package: "Settings" },
      { type: "action", id: "a4", action: "launchApp", package: "com..app" },
      { type: "action", id: "a5", action: "openUrl", url: "javascript:alert(1)" },
      { type: "action", id: "a5", action: "openUrl", url: "file:///sdcard/x" },
      { type: "action", id: "a5", action: "openUrl", url: "http://user:pass@example.com" },
      { type: "action", id: "a5", action: "openUrl", url: "https://example.com", package: "com.example" },
      { type: "action", id: "a6", action: "notificationShade", mode: "close" },
      { type: "action", id: "a6", action: "notificationShade", mode: "open", ref: "n2" },
      { type: "action", id: "a8", action: "imeAction", text: "x" },
      { type: "action", id: "a8", action: "imeAction", unknownField: true },
    ];
    for (const value of invalid) {
      expectProtocolError(() => validateBridgeMessage(value, V12_CAPABILITIES));
    }
  });

  it("rejects a v1.2 action the phone did not advertise", () => {
    const error = expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a4", action: "launchApp", package: "com.android.settings" },
        { capabilities: BRIDGE_DEFAULT_CAPABILITIES },
      ),
    );
    expect(error.message).toContain("launch-app");

    const shadeError = expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a6", action: "notificationShade", mode: "open" },
        { capabilities: BRIDGE_DEFAULT_CAPABILITIES },
      ),
    );
    expect(shadeError.message).toContain("notification-shade");
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action", id: "a8", action: "imeAction" },
        { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, "launch-app", "open-url"] },
      ),
    );
  });

  it("round-trips each v1.2 action through the mock bridge and records the wire fields", async () => {
    const fixture = await connectedEye({
      mock: { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, ...BRIDGE_V1_2_CAPABILITIES] },
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 200 } },
    });

    const actions: EyeActInput[] = [
      { action: "launchApp", package: "com.example.launcher" },
      { action: "openUrl", url: "https://example.com/path?q=1" },
      { action: "notificationShade", mode: "open" },
      { action: "imeAction" },
    ];
    for (const input of actions) {
      const result = await fixture.bridge.eyeAct(undefined, { ...input, settleTimeoutMs: 50 });
      expect(result.action.action).toBe(input.action);
      const sent = fixture.mock.receivedActions.at(-1);
      expect(sent).toMatchObject(input);
    }
    expect(fixture.mock.receivedActions).toHaveLength(4);
  });

  it("refuses to send a v1.2 action when the connected phone is older", async () => {
    const fixture = await connectedEye({
      mock: { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES] },
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 200 } },
    });
    const error = await fixture.bridge
      .eyeAct(undefined, { action: "launchApp", package: "com.example.launcher" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).code).toBe("unsupported");
    expect((error as BridgeError).reason).toBe("launch-app");
    expect((error as BridgeError).message).toContain("launch-app");
    expect((error as BridgeError).hint).toMatch(/launch-app/);
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("keeps the new action.result codes and sends them only when action-error-code is negotiated", () => {
    const validated = validateBridgeMessage(
      { type: "action.result", id: "a4", ok: false, error: "no launcher", code: "not_launchable", elapsedMs: 4 },
      { capabilities: ["action-error-code"] },
    );
    expect(validated).toMatchObject({ code: "not_launchable", elapsedMs: 4 });
    expectProtocolError(() =>
      validateBridgeMessage(
        { type: "action.result", id: "a4", ok: false, error: "no launcher", code: "not_launchable" },
        { capabilities: BRIDGE_DEFAULT_CAPABILITIES },
      ),
    );
  });
});

describe("Agent Bridge v1.2 action policy", () => {
  const validPackages = ["com.android.settings", "org.clopsie.app", "a.b", "A1.b_2"];
  const invalidPackages = [
    "",
    "settings",
    ".com.example",
    "com..example",
    "com.1example",
    "com.example.",
    "com.example-app",
    `com.${"a".repeat(252)}`,
    "com.example\napp",
  ];

  it("accepts and rejects packages against the contract pattern", () => {
    for (const value of validPackages) expect(validateLaunchPackage(value)).toBe(value);
    for (const value of invalidPackages) {
      expect(() => validateLaunchPackage(value)).toThrowError(/package/);
    }
  });

  it("accepts only absolute http/https URLs with a host and no credentials or control characters", () => {
    expect(validateOpenUrl("https://example.com/a?b=1#c")).toBe("https://example.com/a?b=1#c");
    expect(validateOpenUrl("HTTP://example.com:8080/x")).toBe("http://example.com:8080/x");
    expect(validateOpenUrl("https://127.0.0.1:9/x")).toBe("https://127.0.0.1:9/x");

    const invalid = [
      "",
      "example.com",
      "/relative",
      "//example.com",
      "ftp://example.com",
      "javascript:alert(1)",
      "file:///sdcard/x",
      "content://x/y",
      "data:text/html,x",
      "intent://x#Intent;end",
      "tel:+100",
      "sms:+100",
      "mailto:a@b.c",
      "http://user:pass@example.com",
      "http://@example.com",
      "https://exa mple.com",
      "https://example.com/a\nb",
      "https://example.com\\@evil.example",
      `https://example.com/${"a".repeat(2048)}`,
    ];
    for (const value of invalid) {
      expect(() => validateOpenUrl(value), value).toThrowError(/url/);
    }
  });

  it("redacts a URL to its origin for summaries", () => {
    expect(redactUrlToOrigin("https://example.com:8443/secret?token=abc#frag")).toBe(
      "https://example.com:8443",
    );
    expect(redactUrlToOrigin("not a url")).toBe("(invalid URL)");
  });

  it("builds the wire message from parsed Eye input and summarizes it without the URL path", () => {
    const launch = parseEyeActInput({ action: "launchApp", package: "com.android.settings" });
    expect(buildBridgeActionInput(launch, () => "n1")).toEqual({
      action: "launchApp",
      package: "com.android.settings",
    });

    const open = parseEyeActInput({
      action: "openUrl",
      url: "https://example.com:8443/secret?token=abc#frag",
    });
    expect(buildBridgeActionInput(open, () => "n1")).toEqual({
      action: "openUrl",
      url: "https://example.com:8443/secret?token=abc#frag",
    });

    const shade = parseEyeActInput({ action: "notificationShade", mode: "dismiss" });
    expect(buildBridgeActionInput(shade, () => "n1")).toEqual({
      action: "notificationShade",
      mode: "dismiss",
    });

    expect(buildBridgeActionInput(parseEyeActInput({ action: "imeAction" }), () => "n1")).toEqual({
      action: "imeAction",
    });
  });
});

describe("Agent Bridge v1.2 reason-aware hints", () => {
  it("uses the wire code in reason to pick an actionable hint", () => {
    const cases: Array<[string, RegExp]> = [
      ["app_not_found", /package name/i],
      ["not_launchable", /launcher/i],
      ["invalid_url", /http or https/i],
      ["no_handler", /browser/i],
      ["no_ime_target", /editable field/i],
      ["unsupported", /API 30|API 31/i],
    ];
    for (const [reason, expected] of cases) {
      const error = new BridgeError("action_failed", "phone rejected action", { reason });
      expect(bridgeErrorHint(error)).toMatch(expected);
    }
    const withoutReason = new BridgeError("action_failed", "phone rejected action");
    expect(bridgeErrorHint(withoutReason)).toMatch(/rejected the action/i);
  });
});