/** Pure node matching and coordinate helpers for the A03 benchmark. */

import type { EyeNodeSummary, EyeState } from "../src/index.js";
import type { NodeSelector, SelectorMatch } from "./types.js";

export function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function normalizedLines(node: EyeNodeSummary): string[] {
  const lines: string[] = [];
  if (node.label !== undefined) lines.push(normalizeText(node.label));
  if (node.text !== undefined && node.text !== node.label) lines.push(normalizeText(node.text));
  return lines;
}

export function selectorHasCriterion(selector: NodeSelector): boolean {
  return (
    (selector.names !== undefined && selector.names.length > 0) ||
    (selector.roles !== undefined && selector.roles.length > 0) ||
    (selector.requireFlags !== undefined && selector.requireFlags.length > 0) ||
    selector.requireEditable === true
  );
}

function nameMatches(node: EyeNodeSummary, names: readonly string[], match: SelectorMatch): boolean {
  const lines = normalizedLines(node);
  return names.some((name) => {
    const needle = normalizeText(name);
    return lines.some((line) => (match === "contains" ? line.includes(needle) : line === needle));
  });
}

export function matchesNodeSelector(node: EyeNodeSummary, selector: NodeSelector): boolean {
  if (!selectorHasCriterion(selector)) return false;
  if (selector.names !== undefined && selector.names.length > 0) {
    if (!nameMatches(node, selector.names, selector.match ?? "exact")) return false;
  }
  if (selector.roles !== undefined && selector.roles.length > 0) {
    if (!selector.roles.includes(node.role)) return false;
  }
  if (selector.requireFlags !== undefined) {
    if (selector.requireFlags.some((flag) => !node.flags.includes(flag))) return false;
  }
  if (selector.requireEditable === true && !node.flags.includes("editable")) return false;
  return true;
}

export function matchingNodes(state: EyeState, selector: NodeSelector): EyeNodeSummary[] {
  return state.interactive.filter((node) => matchesNodeSelector(node, selector));
}

/** First match in Eye state order, preferring nodes that carry preferFlags. */
export function findNode(state: EyeState, selector: NodeSelector): EyeNodeSummary | undefined {
  const matches = matchingNodes(state, selector);
  if (matches.length === 0) return undefined;
  if (selector.preferFlags !== undefined && selector.preferFlags.length > 0) {
    const preferred = matches.find((node) => selector.preferFlags?.every((flag) => node.flags.includes(flag)) === true);
    if (preferred !== undefined) return preferred;
  }
  return matches[0];
}

export function describeSelector(selector: NodeSelector): string {
  const parts: string[] = [];
  if (selector.names !== undefined && selector.names.length > 0) {
    parts.push(`${selector.match ?? "exact"} name(s) ${selector.names.map((name) => JSON.stringify(name)).join(", ")}`);
  }
  if (selector.roles !== undefined && selector.roles.length > 0) parts.push(`role(s) ${selector.roles.join(", ")}`);
  if (selector.requireFlags !== undefined && selector.requireFlags.length > 0) {
    parts.push(`flags ${selector.requireFlags.join("+")}`);
  }
  if (selector.requireEditable === true) parts.push("editable");
  return parts.length > 0 ? parts.join(", ") : "any interactive node";
}

export interface SwipeCoordinates {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function fraction(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${field} must be a fraction between 0 and 1`);
  }
  return value;
}

/** Convert screen fractions to integer pixel coordinates inside the current screen. */
export function swipeFractionCoordinates(
  state: Pick<EyeState, "screen">,
  from: readonly [number, number],
  to: readonly [number, number],
): SwipeCoordinates {
  const width = state.screen.width;
  const height = state.screen.height;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError("screen dimensions must be positive integers");
  }
  const clampX = (value: number): number => Math.min(width - 1, Math.max(0, Math.round(value * width)));
  const clampY = (value: number): number => Math.min(height - 1, Math.max(0, Math.round(value * height)));
  return {
    x1: clampX(fraction(from[0], "from[0]")),
    y1: clampY(fraction(from[1], "from[1]")),
    x2: clampX(fraction(to[0], "to[0]")),
    y2: clampY(fraction(to[1], "to[1]")),
  };
}