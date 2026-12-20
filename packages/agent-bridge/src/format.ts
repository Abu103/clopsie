/** Compact, plain-text agent-facing formatting. No secrets or base64 blobs in text. */

import { sanitizeDisplayText } from "@clopsie/link-core";
import type {
  BridgeActionResult,
  BridgeEventMessage,
  BridgeResolvedSnapshot,
} from "./protocol.js";
import type { BridgeScreenshotMeta, BridgeSnapshotMeta } from "./state.js";

export function formatTimestamp(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp < 0) return "unknown time";
  try {
    return new Date(timestamp).toISOString();
  } catch {
    return String(timestamp);
  }
}

function quoteText(value: string, maxChars: number): string {
  const shortened = value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
  return JSON.stringify(shortened);
}

export function formatSnapshotText(
  snapshot: BridgeResolvedSnapshot,
  options: { maxNodes?: number } = {},
): string {
  const maxNodes = options.maxNodes ?? 120;
  const lines: string[] = [
    `Snapshot seq ${snapshot.seq} | ${sanitizeDisplayText(snapshot.package, 200)} | ${snapshot.screen.width}x${snapshot.screen.height} | ${snapshot.nodes.length} nodes | ${formatTimestamp(snapshot.timestamp)}`,
  ];
  for (const node of snapshot.nodes.slice(0, maxNodes)) {
    let line = `${node.ref} ${node.role}`;
    if (node.label !== undefined && node.label.length > 0) line += ` ${quoteText(node.label, 120)}`;
    line += ` @${node.bounds.join(",")}`;
    if (node.flags.length > 0) line += ` flags=${node.flags.join(",")}`;
    if (node.parent !== undefined) line += ` parent=${node.parent}`;
    if (node.text !== undefined && node.text.length > 0) line += ` text=${quoteText(node.text, 200)}`;
    lines.push(line);
  }
  if (snapshot.nodes.length > maxNodes) {
    lines.push(`... ${snapshot.nodes.length - maxNodes} more nodes in structuredContent`);
  }
  return lines.join("\n");
}

export function formatEventLine(event: BridgeEventMessage): string {
  let line = `seq ${event.seq} | ${sanitizeDisplayText(event.event, 64)} | ${sanitizeDisplayText(event.package, 200)}`;
  if (event.detail !== undefined) {
    line += ` | ${quoteText(JSON.stringify(event.detail), 240)}`;
  }
  return line;
}

export function formatEventsText(events: BridgeEventMessage[], options: { maxEvents?: number } = {}): string[] {
  const maxEvents = options.maxEvents ?? 100;
  const lines = events.slice(0, maxEvents).map(formatEventLine);
  if (events.length > maxEvents) lines.push(`... ${events.length - maxEvents} more events in structuredContent`);
  return lines;
}

export function formatScreenshotMeta(meta: BridgeScreenshotMeta): string {
  return `Screenshot JPEG ${meta.width}x${meta.height} | seq ${meta.seq} | ${meta.bytes} bytes | ${formatTimestamp(meta.timestamp)}`;
}

export function formatSnapshotMeta(meta: BridgeSnapshotMeta): string {
  return `snapshot seq ${meta.seq} (${meta.nodeCount} nodes)`;
}

export function formatActionResult(result: BridgeActionResult): string {
  return `Action ok: ${result.action} (id ${result.id}, ${result.elapsedMs} ms)`;
}
