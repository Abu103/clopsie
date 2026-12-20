/**
 * Issue #73 Eye action parsing and summaries for the v1.2 actions. Rules live
 * in action-policy.ts and are shared with the wire validator.
 */
import { describe, expect, it } from "vitest";
import {
  buildBridgeActionInput,
  parseEyeActInput,
  summarizeBridgeActionInput,
  summarizeEyeActInput,
} from "../src/eye-actions.js";

const neverResolve = (ref: string): string => {
  throw new Error(`ref resolution must not run for ${ref}`);
};

function expectInvalid(fn: () => unknown): void {
  expect(fn).toThrowError(/invalid_argument|unknown|must|accepts|requires|does not/);
}

describe("v1.2 Eye action parsing", () => {
  it("accepts only the valid fields for each action", () => {
    expect(parseEyeActInput({ action: "launchApp", package: "com.android.settings" })).toEqual({
      action: "launchApp",
      package: "com.android.settings",
    });
    expect(
      parseEyeActInput({ action: "launchApp", package: "com.android.settings", settleTimeoutMs: 500 }),
    ).toEqual({ action: "launchApp", package: "com.android.settings", settleTimeoutMs: 500 });

    expect(parseEyeActInput({ action: "openUrl", url: "https://example.com/a?b=1" })).toEqual({
      action: "openUrl",
      url: "https://example.com/a?b=1",
    });

    expect(parseEyeActInput({ action: "notificationShade", mode: "open" })).toEqual({
      action: "notificationShade",
      mode: "open",
    });
    expect(parseEyeActInput({ action: "notificationShade", mode: "dismiss" })).toEqual({
      action: "notificationShade",
      mode: "dismiss",
    });

    expect(parseEyeActInput({ action: "imeAction" })).toEqual({ action: "imeAction" });
    expect(parseEyeActInput({ action: "imeAction", settleTimeoutMs: 50 })).toEqual({
      action: "imeAction",
      settleTimeoutMs: 50,
    });
  });

  it("rejects missing, extra, and cross-action fields", () => {
    expectInvalid(() => parseEyeActInput({ action: "launchApp" }));
    expectInvalid(() => parseEyeActInput({ action: "launchApp", package: "Settings" }));
    expectInvalid(() => parseEyeActInput({ action: "launchApp", package: "com.example.app", ref: "e2" }));
    expectInvalid(() => parseEyeActInput({ action: "launchApp", package: "com.example.app", text: "x" }));
    expectInvalid(() => parseEyeActInput({ action: "launchApp", package: "com.example.app", url: "https://example.com" }));

    expectInvalid(() => parseEyeActInput({ action: "openUrl" }));
    expectInvalid(() => parseEyeActInput({ action: "openUrl", url: "javascript:alert(1)" }));
    expectInvalid(() => parseEyeActInput({ action: "openUrl", url: "http://user:pass@example.com" }));
    expectInvalid(() => parseEyeActInput({ action: "openUrl", url: "https://example.com", package: "com.example.app" }));
    expectInvalid(() => parseEyeActInput({ action: "openUrl", url: "https://example.com", x: 1, y: 2 }));

    expectInvalid(() => parseEyeActInput({ action: "notificationShade" }));
    expectInvalid(() => parseEyeActInput({ action: "notificationShade", mode: "close" }));
    expectInvalid(() => parseEyeActInput({ action: "notificationShade", mode: "open", ref: "e2" }));
    expectInvalid(() => parseEyeActInput({ action: "notificationShade", mode: "open", url: "https://example.com" }));

    expectInvalid(() => parseEyeActInput({ action: "imeAction", text: "x" }));
    expectInvalid(() => parseEyeActInput({ action: "imeAction", ref: "e2" }));
    expectInvalid(() => parseEyeActInput({ action: "imeAction", mode: "open" }));
    expectInvalid(() => parseEyeActInput({ action: "imeAction", package: "com.example.app" }));

    expectInvalid(() => parseEyeActInput({ action: "launchApp", package: "com.example.app", bogus: true }));
    expectInvalid(() => parseEyeActInput({ action: "back", package: "com.example.app" }));
    expectInvalid(() => parseEyeActInput({ action: "tap", ref: "e2", url: "https://example.com" }));
  });

  it("builds the exact wire input without resolving a ref", () => {
    expect(
      buildBridgeActionInput(
        parseEyeActInput({ action: "launchApp", package: "com.android.settings" }),
        neverResolve,
      ),
    ).toEqual({ action: "launchApp", package: "com.android.settings" });

    expect(
      buildBridgeActionInput(
        parseEyeActInput({ action: "openUrl", url: "https://example.com:8443/p?q=1#f" }),
        neverResolve,
      ),
    ).toEqual({ action: "openUrl", url: "https://example.com:8443/p?q=1#f" });

    expect(
      buildBridgeActionInput(parseEyeActInput({ action: "notificationShade", mode: "dismiss" }), neverResolve),
    ).toEqual({ action: "notificationShade", mode: "dismiss" });

    expect(buildBridgeActionInput(parseEyeActInput({ action: "imeAction" }), neverResolve)).toEqual({
      action: "imeAction",
    });
  });

  it("summarizes without leaking the URL path, query, or fragment", () => {
    const url = "https://example.com:8443/secret/path?token=abc123#private";
    const eyeSummary = summarizeEyeActInput({ action: "openUrl", url });
    expect(eyeSummary).toBe("openUrl https://example.com:8443 (path/query redacted)");
    expect(eyeSummary).not.toContain("secret");
    expect(eyeSummary).not.toContain("token");
    expect(eyeSummary).not.toContain("private");

    const bridgeSummary = summarizeBridgeActionInput({ action: "openUrl", url });
    expect(bridgeSummary).toBe(eyeSummary);

    expect(summarizeEyeActInput({ action: "launchApp", package: "com.android.settings" })).toBe(
      "launchApp com.android.settings",
    );
    expect(summarizeBridgeActionInput({ action: "launchApp", package: "com.android.settings" })).toBe(
      "launchApp com.android.settings",
    );
    expect(summarizeEyeActInput({ action: "notificationShade", mode: "open" })).toBe(
      "notificationShade open",
    );
    expect(summarizeBridgeActionInput({ action: "imeAction" })).toBe("imeAction");
  });
});