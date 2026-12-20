/** End-state evaluation and failure classification for benchmark tasks. */

import type { EyeNodeSummary, EyeState } from "../src/index.js";
import type {
  EndStateCheckResult,
  EndStateCheckScope,
  ExpectedEndState,
  FailureCategory,
  NodeSelector,
} from "./types.js";
import { findNode, matchingNodes, matchesNodeSelector, normalizeText } from "./selectors.js";

function normalizedList(values: readonly string[]): string[] {
  return values.map(normalizeText).filter((value) => value.length > 0);
}

function textLines(state: EyeState): string[] {
  return [...state.visibleText, ...state.ocrText].map(normalizeText);
}

function nodeText(node: EyeNodeSummary): string[] {
  return [node.label ?? "", node.text ?? ""].map(normalizeText).filter((value) => value.length > 0);
}

function includesAnyLine(lines: readonly string[], needle: string): boolean {
  const normalized = normalizeText(needle);
  return normalized.length > 0 && lines.some((line) => line.includes(normalized));
}

function check(
  scope: EndStateCheckScope,
  label: string,
  ok: boolean,
  detail: string,
): EndStateCheckResult {
  return { scope, check: label, ok, detail };
}

function selectorLabel(selector: NodeSelector): string {
  if (selector.names !== undefined && selector.names.length > 0) {
    return selector.names.join(" or ");
  }
  if (selector.requireFlags !== undefined && selector.requireFlags.length > 0) {
    return `flags ${selector.requireFlags.join("+")}`;
  }
  return "selector";
}

export function evaluateEndState(state: EyeState, expected: ExpectedEndState): EndStateCheckResult[] {
  const results: EndStateCheckResult[] = [];
  const actualPackage = normalizeText(state.app.package);

  if (expected.packageAnyOf !== undefined && expected.packageAnyOf.length > 0) {
    const allowed = normalizedList(expected.packageAnyOf);
    results.push(
      check(
        "package",
        `package is one of ${expected.packageAnyOf.join(", ")}`,
        allowed.includes(actualPackage),
        `actual package: ${state.app.package}`,
      ),
    );
  }

  if (expected.packageNotAnyOf !== undefined && expected.packageNotAnyOf.length > 0) {
    const forbidden = normalizedList(expected.packageNotAnyOf);
    results.push(
      check(
        "package",
        `package is not ${expected.packageNotAnyOf.join(", ")}`,
        !forbidden.includes(actualPackage),
        `actual package: ${state.app.package}`,
      ),
    );
  }

  if (expected.appTitleIncludes !== undefined) {
    const title = normalizeText(state.app.title ?? "");
    const needle = normalizeText(expected.appTitleIncludes);
    results.push(
      check(
        "title",
        `app title includes ${JSON.stringify(expected.appTitleIncludes)}`,
        needle.length > 0 && title.includes(needle),
        `actual title: ${state.app.title ?? "(none)"}`,
      ),
    );
  }

  if (expected.visibleTextIncludes !== undefined) {
    const lines = textLines(state);
    for (const needle of expected.visibleTextIncludes) {
      results.push(
        check(
          "text",
          `visible text includes ${JSON.stringify(needle)}`,
          includesAnyLine(lines, needle),
          includesAnyLine(lines, needle) ? "found in visible or OCR text" : "missing from visible and OCR text",
        ),
      );
    }
  }

  if (expected.visibleTextExcludes !== undefined) {
    const lines = textLines(state);
    for (const needle of expected.visibleTextExcludes) {
      const present = includesAnyLine(lines, needle);
      results.push(
        check(
          "text",
          `visible text excludes ${JSON.stringify(needle)}`,
          !present,
          present ? "still present in visible or OCR text" : "not present",
        ),
      );
    }
  }

  if (expected.interactiveIncludes !== undefined) {
    for (const needle of expected.interactiveIncludes) {
      const found = state.interactive.some((node) => includesAnyLine(nodeText(node), needle));
      results.push(
        check(
          "interactive",
          `interactive node includes ${JSON.stringify(needle)}`,
          found,
          found ? "found" : "not found among interactive nodes",
        ),
      );
    }
  }

  if (expected.interactiveChecks !== undefined) {
    for (const selector of expected.interactiveChecks) {
      const matches = matchingNodes(state, selector);
      const satisfying = matches.filter((node) => {
        if (selector.forbidFlags !== undefined && selector.forbidFlags.some((flag) => node.flags.includes(flag))) {
          return false;
        }
        return true;
      });
      const found = satisfying.length > 0;
      const required = selector.requireFlags !== undefined && selector.requireFlags.length > 0
        ? ` with ${selector.requireFlags.join("+")}`
        : "";
      const forbidden = selector.forbidFlags !== undefined && selector.forbidFlags.length > 0
        ? ` without ${selector.forbidFlags.join("+")}`
        : "";
      results.push(
        check(
          "interactive",
          `interactive ${selectorLabel(selector)}${required}${forbidden}`,
          found,
          found
            ? `matched ${satisfying[0]?.role ?? "node"} ${satisfying[0]?.label ?? satisfying[0]?.text ?? ""}`.trim()
            : matches.length === 0
              ? "no node matched the selector"
              : "node matched but the required or forbidden flags did not",
        ),
      );
    }
  }

  if (expected.focusedEditable === true) {
    const focused = state.focused;
    const ok = focused !== null && focused.flags.includes("editable");
    results.push(
      check(
        "focus",
        "focused node is editable",
        ok,
        focused === null ? "no focused node" : `focused role: ${focused.role}`,
      ),
    );
  }

  if (expected.focusedTextIncludes !== undefined) {
    const focused = state.focused;
    const lines = focused === null ? [] : nodeText(focused);
    const ok = includesAnyLine(lines, expected.focusedTextIncludes);
    results.push(
      check(
        "focus",
        `focused text includes ${JSON.stringify(expected.focusedTextIncludes)}`,
        ok,
        focused === null ? "no focused node" : ok ? "found on focused node" : "not found on focused node",
      ),
    );
  }

  return results;
}

export function endStatePassed(checks: readonly EndStateCheckResult[]): boolean {
  return checks.length > 0 && checks.every((entry) => entry.ok);
}

/**
 * Classify a final verification miss. A package or app-title miss means the
 * policy navigated somewhere else (wrong_tap). A text/focus/interactive miss on
 * the right app is a perception miss. A settle timeout that left the old screen
 * in place is a settle miss.
 */
export function classifyVerificationFailure(
  checks: readonly EndStateCheckResult[],
  options: { settleTimedOut: boolean },
): FailureCategory {
  if (checks.length === 0) return "other";
  if (options.settleTimedOut) return "settle";
  const structural = checks.some(
    (entry) => !entry.ok && (entry.scope === "package" || entry.scope === "title"),
  );
  return structural ? "wrong_tap" : "perception";
}

/** Convenience helper used by tests and reports. */
export function matchesExpectedNode(node: EyeNodeSummary, selector: NodeSelector): boolean {
  return matchesNodeSelector(node, selector);
}

export { findNode };