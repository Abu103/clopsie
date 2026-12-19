import { VisionError } from "./errors.js";
import { normalizeComparableText, textSimilarity } from "./text.js";
import type { VisionEvent } from "./episodes.js";

export type EventEdgeKind = "next" | "sameText" | "sameApp" | "refersTo" | "causedBy";

export interface EventEdge {
  id: string;
  kind: EventEdgeKind;
  from: string;
  to: string;
  reason: string;
  weight?: number;
}

export interface EventGraph {
  nodes: VisionEvent[];
  edges: EventEdge[];
}

export interface EventGraphOptions {
  sameTextThreshold?: number;
  refersToWindowMs?: number;
  causedByWindowMs?: number;
  maxEdges?: number;
}

const EDGE_KIND_ORDER: readonly EventEdgeKind[] = ["next", "sameApp", "sameText", "refersTo", "causedBy"];
const DEICTIC_PATTERN = /\b(this|that|these|those|it|here|there)\b/i;

interface RawEdge {
  kind: EventEdgeKind;
  from: string;
  to: string;
  reason: string;
  weight?: number;
}

function tokensFor(text: string): string[] {
  const normalized = normalizeComparableText(text);
  if (normalized.length === 0) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of normalized.split(" ")) {
    if (token.length < 2 || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/**
 * Build the event graph. Nodes are events; edges are directed:
 * - next: chronological next event
 * - sameApp: previous event with the same package/app
 * - sameText: previous event with similar OCR/caption/speech text
 * - refersTo: deictic phrase points at the next (or previous) visual event
 * - causedBy: from a visual change to the earlier event whose accessibility action precedes it
 */
export function buildEventGraph(events: readonly VisionEvent[], options: EventGraphOptions = {}): EventGraph {
  const sameTextThreshold = options.sameTextThreshold ?? 0.8;
  const refersToWindowMs = options.refersToWindowMs ?? 4_000;
  const causedByWindowMs = options.causedByWindowMs ?? 3_000;
  const maxEdges = options.maxEdges ?? 5_000;
  if (!Number.isFinite(sameTextThreshold) || sameTextThreshold < 0 || sameTextThreshold > 1) {
    throw new VisionError("invalid_argument", "sameTextThreshold must be between 0 and 1");
  }
  if (!Number.isFinite(refersToWindowMs) || refersToWindowMs < 0) {
    throw new VisionError("invalid_argument", "refersToWindowMs must be a non-negative number");
  }
  if (!Number.isFinite(causedByWindowMs) || causedByWindowMs < 0) {
    throw new VisionError("invalid_argument", "causedByWindowMs must be a non-negative number");
  }
  if (!Number.isInteger(maxEdges) || maxEdges < 1) {
    throw new VisionError("invalid_argument", "maxEdges must be a positive integer");
  }

  const nodes = [...events].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id));
  const indexById = new Map<string, number>();
  nodes.forEach((node, index) => indexById.set(node.id, index));
  const edges = new Map<string, RawEdge>();
  const addEdge = (edge: RawEdge): void => {
    if (edge.from === edge.to) return;
    if (!indexById.has(edge.from) || !indexById.has(edge.to)) return;
    const key = `${edge.kind}\u0000${edge.from}\u0000${edge.to}`;
    if (edges.has(key)) return;
    edges.set(key, edge);
  };

  for (let i = 0; i + 1 < nodes.length; i += 1) {
    addEdge({ kind: "next", from: nodes[i].id, to: nodes[i + 1].id, reason: "next event in time" });
  }

  const lastByApp = new Map<string, string>();
  for (const node of nodes) {
    const app = node.packageName !== undefined && node.packageName.length > 0 ? node.packageName : node.appLabel;
    if (app === undefined || app.length === 0) continue;
    const previous = lastByApp.get(app);
    if (previous !== undefined) {
      addEdge({ kind: "sameApp", from: previous, to: node.id, reason: `same app ${app}` });
    }
    lastByApp.set(app, node.id);
  }

  const lastByToken = new Map<string, number>();
  for (let j = 0; j < nodes.length; j += 1) {
    const node = nodes[j];
    const tokens = tokensFor(node.text);
    if (tokens.length > 0) {
      const candidateIndices = new Set<number>();
      for (const token of tokens) {
        const candidate = lastByToken.get(token);
        if (candidate !== undefined) candidateIndices.add(candidate);
      }
      let bestIndex = -1;
      let bestSimilarity = 0;
      for (const i of candidateIndices) {
        const similarity = textSimilarity(nodes[i].text, node.text);
        if (similarity < sameTextThreshold) continue;
        if (similarity > bestSimilarity || (similarity === bestSimilarity && i > bestIndex)) {
          bestSimilarity = similarity;
          bestIndex = i;
        }
      }
      if (bestIndex >= 0) {
        addEdge({
          kind: "sameText",
          from: nodes[bestIndex].id,
          to: node.id,
          reason: `text similarity ${bestSimilarity.toFixed(2)}`,
          weight: Math.round(bestSimilarity * 1_000) / 1_000,
        });
      }
      for (const token of tokens) lastByToken.set(token, j);
    }
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const match = DEICTIC_PATTERN.exec(node.text);
    if (match === null) continue;
    let target: VisionEvent | undefined;
    for (let j = i + 1; j < nodes.length; j += 1) {
      if (nodes[j].keyframeIds.length === 0) continue;
      if (nodes[j].startMs - node.startMs > refersToWindowMs) break;
      target = nodes[j];
      break;
    }
    if (target === undefined) {
      for (let j = i - 1; j >= 0; j -= 1) {
        if (nodes[j].keyframeIds.length === 0) continue;
        if (node.startMs - nodes[j].endMs > refersToWindowMs) break;
        target = nodes[j];
        break;
      }
    }
    if (target !== undefined) {
      addEdge({
        kind: "refersTo",
        from: node.id,
        to: target.id,
        reason: `deictic phrase "${match[0].toLowerCase()}"`,
      });
    }
  }

  for (let j = 0; j < nodes.length; j += 1) {
    const node = nodes[j];
    if (node.keyframeIds.length === 0) continue;
    for (let i = j - 1; i >= 0; i -= 1) {
      const candidate = nodes[i];
      const gap = node.startMs - candidate.startMs;
      if (gap > causedByWindowMs) break;
      if (candidate.a11y.length === 0) continue;
      const kind = candidate.a11y[0].kind.length > 0 ? candidate.a11y[0].kind : "ui_event";
      addEdge({
        kind: "causedBy",
        from: node.id,
        to: candidate.id,
        reason: `visual change ${gap} ms after ${kind}`,
      });
      break;
    }
  }

  if (edges.size > maxEdges) {
    throw new VisionError("limit_exceeded", `Event graph has ${edges.size} edges; limit is ${maxEdges}`);
  }
  const ordered = [...edges.values()].sort((a, b) => {
    const fromDiff = (indexById.get(a.from) ?? 0) - (indexById.get(b.from) ?? 0);
    if (fromDiff !== 0) return fromDiff;
    const kindDiff = EDGE_KIND_ORDER.indexOf(a.kind) - EDGE_KIND_ORDER.indexOf(b.kind);
    if (kindDiff !== 0) return kindDiff;
    return (indexById.get(a.to) ?? 0) - (indexById.get(b.to) ?? 0);
  });
  return {
    nodes,
    edges: ordered.map((edge, index) => ({
      id: `edge_${String(index + 1).padStart(3, "0")}`,
      ...edge,
    })),
  };
}
