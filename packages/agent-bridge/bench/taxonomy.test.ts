import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import {
  BenchmarkFailure,
  StepFailure,
  classifyBridgeError,
  describeFailure,
  isFailureCategory,
} from "./taxonomy.js";

describe("failure taxonomy mapping", () => {
  it("maps the stable bridge error codes", () => {
    expect(classifyBridgeError(new BridgeError("stale_ref", "gone"))).toBe("stale_ref");
    expect(classifyBridgeError(new BridgeError("timeout", "slow"))).toBe("timeout");
    expect(classifyBridgeError(new BridgeError("permission_denied", "no"))).toBe("permission");
    expect(classifyBridgeError(new BridgeError("package_denied", "guard"))).toBe("permission");
    expect(classifyBridgeError(new BridgeError("kill_switch", "stop"))).toBe("permission");
    expect(classifyBridgeError(new BridgeError("not_paired", "pair"))).toBe("setup");
    expect(classifyBridgeError(new BridgeError("invalid_argument", "bad"))).toBe("setup");
    expect(classifyBridgeError(new BridgeError("rate_limited", "slow down"))).toBe("other");
    expect(classifyBridgeError(new BridgeError("internal_error", "boom"))).toBe("other");
  });

  it("uses the phone action code inside action_failed", () => {
    expect(
      classifyBridgeError(
        new BridgeError("action_failed", "phone rejected tap", { details: { code: "stale_ref" } }),
      ),
    ).toBe("stale_ref");
    expect(
      classifyBridgeError(
        new BridgeError("action_failed", "phone rejected tap", { details: { code: "locked" } }),
      ),
    ).toBe("permission");
    expect(
      classifyBridgeError(
        new BridgeError("action_failed", "phone rejected tap", { details: { code: "secure_window" } }),
      ),
    ).toBe("permission");
    expect(
      classifyBridgeError(
        new BridgeError("action_failed", "phone rejected tap", { details: { code: "failed" } }),
      ),
    ).toBe("other");
  });

  it("unwraps benchmark and step failures", () => {
    const perception = new BenchmarkFailure("perception", "target not found");
    const step = new StepFailure(2, "tap", perception);
    expect(describeFailure(step)).toMatchObject({ category: "perception", message: "target not found" });
    expect(describeFailure(new Error("plain"))).toMatchObject({ category: "other", message: "plain" });
    expect(isFailureCategory("wrong_tap")).toBe(true);
    expect(isFailureCategory("cleanup")).toBe(false);
  });
});