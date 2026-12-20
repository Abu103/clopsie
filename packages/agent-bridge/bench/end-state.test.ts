import { describe, expect, it } from "vitest";
import type { EyeNodeSummary } from "../src/index.js";
import { makeState } from "./test-support.js";
import {
  classifyVerificationFailure,
  endStatePassed,
  evaluateEndState,
} from "./end-state.js";
import { findNode, normalizeText, swipeFractionCoordinates } from "./selectors.js";

function node(overrides: Partial<EyeNodeSummary> = {}): EyeNodeSummary {
  return {
    ref: "e1",
    phoneRef: "n1",
    role: "switch",
    label: "Wi-Fi",
    bounds: [10, 10, 100, 100],
    flags: ["clickable", "checkable", "checked"],
    ...overrides,
  };
}

describe("end-state checks", () => {
  it("passes package, text, interactive, and focus checks", () => {
    const state = makeState({
      app: { package: "com.android.settings", title: "Settings" },
      visibleText: ["Battery", "Settings"],
      interactive: [node()],
      focused: node({ ref: "e2", role: "edit", label: "Search", flags: ["editable"] }),
    });
    const checks = evaluateEndState(state, {
      description: "fixture",
      packageAnyOf: ["com.android.settings"],
      visibleTextIncludes: ["Battery"],
      interactiveIncludes: ["Wi-Fi"],
      interactiveChecks: [{ names: ["Wi-Fi"], forbidFlags: ["unchecked"] }],
      focusedEditable: true,
      focusedTextIncludes: "Search",
      appTitleIncludes: "Settings",
    });
    expect(checks).toHaveLength(7);
    expect(endStatePassed(checks)).toBe(true);
  });

  it("fails package, text, flags, focus, and title checks with details", () => {
    const state = makeState({
      app: { package: "com.clopsie.mock", title: "Mock" },
      visibleText: ["Home"],
      interactive: [node({ flags: ["clickable", "checkable"] })],
    });
    const checks = evaluateEndState(state, {
      description: "fixture",
      packageAnyOf: ["com.android.settings"],
      visibleTextIncludes: ["Battery"],
      interactiveChecks: [{ names: ["Wi-Fi"], requireFlags: ["checked"] }],
      focusedEditable: true,
      appTitleIncludes: "Settings",
    });
    expect(endStatePassed(checks)).toBe(false);
    expect(checks.filter((entry) => !entry.ok).length).toBe(5);
    expect(checks.find((entry) => entry.scope === "focus")?.detail).toContain("no focused node");
  });

  it("classifies verifier misses", () => {
    const checks = evaluateEndState(makeState(), {
      description: "fixture",
      packageAnyOf: ["com.android.settings"],
    });
    expect(classifyVerificationFailure(checks, { settleTimedOut: false })).toBe("wrong_tap");
    expect(classifyVerificationFailure(checks, { settleTimedOut: true })).toBe("settle");
    const textMiss = evaluateEndState(makeState({ app: { package: "com.android.settings", title: "Settings" } }), {
      description: "fixture",
      visibleTextIncludes: ["Battery"],
    });
    expect(classifyVerificationFailure(textMiss, { settleTimedOut: false })).toBe("perception");
    expect(classifyVerificationFailure([], { settleTimedOut: false })).toBe("other");
  });
});

describe("selectors and coordinates", () => {
  it("normalizes and matches exact and contains selectors", () => {
    expect(normalizeText("  Search   settings ")).toBe("search settings");
    const state = makeState({
      interactive: [
        node({ ref: "e1", label: "Wi-Fi", flags: ["clickable"] }),
        node({ ref: "e2", label: "Wi-Fi", flags: ["clickable", "checkable"], text: "Wi-Fi" }),
      ],
    });
    expect(findNode(state, { names: ["wi-fi"], match: "exact" })?.ref).toBe("e1");
    expect(findNode(state, { names: ["wi-fi"], preferFlags: ["checkable"] })?.ref).toBe("e2");
    expect(findNode(state, { names: ["wifi"], match: "contains" })).toBeUndefined();
    expect(findNode(state, { requireFlags: ["checkable"] })?.ref).toBe("e2");
  });

  it("converts fractions to integer coordinates inside the screen", () => {
    const coordinates = swipeFractionCoordinates({ screen: { width: 720, height: 1600 } }, [0.5, 0.01], [0.5, 0.65]);
    expect(coordinates).toEqual({ x1: 360, y1: 16, x2: 360, y2: 1040 });
    expect(() =>
      swipeFractionCoordinates({ screen: { width: 720, height: 1600 } }, [-0.1, 0], [0.5, 0.5]),
    ).toThrow(RangeError);
  });
});