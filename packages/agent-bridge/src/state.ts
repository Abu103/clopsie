/**
 * Per-peer in-memory cache: latest resolved snapshot, ref index, event ring
 * buffer, and latest JPEG screenshot. Diffs are applied atomically against
 * the previous snapshot sequence.
 */

import { BridgeError } from "./errors.js";
import {
  BRIDGE_DEFAULT_MAX_EVENTS,
  BRIDGE_MAX_EVENTS_LIMIT,
} from "./protocol.js";
import type {
  BridgeEventMessage,
  BridgeNode,
  BridgeScreen,
  BridgeScreenshotMessage,
  BridgeSnapshotMessage,
  BridgeResolvedSnapshot,
} from "./protocol.js";
import { validateNodeTree } from "./validation.js";

export interface BridgeScreenshotEntry {
  seq: number;
  timestamp: number;
  format: "jpeg";
  width: number;
  height: number;
  data: Buffer;
  receivedAt: number;
  captureId?: string;
}

export interface BridgeScreenshotMeta {
  seq: number;
  timestamp: number;
  format: "jpeg";
  width: number;
  height: number;
  bytes: number;
  receivedAt: number;
  captureId?: string;
}

export interface BridgeSnapshotMeta {
  seq: number;
  timestamp: number;
  package: string;
  screen: BridgeScreen;
  nodeCount: number;
  truncated?: boolean;
}

export interface BridgeEventsSlice {
  sinceSeq: number;
  events: BridgeEventMessage[];
  count: number;
  truncated: boolean;
  evictedThroughSeq: number;
  latestSeq: number;
  latestChangeSeq: number;
}

function cloneNode(node: BridgeNode): BridgeNode {
  const copy: BridgeNode = {
    ref: node.ref,
    role: node.role,
    flags: [...node.flags],
    bounds: [node.bounds[0], node.bounds[1], node.bounds[2], node.bounds[3]],
  };
  if (node.label !== undefined) copy.label = node.label;
  if (node.parent !== undefined) copy.parent = node.parent;
  if (node.text !== undefined) copy.text = node.text;
  if (node.package !== undefined) copy.package = node.package;
  return copy;
}

function cloneScreen(screen: BridgeScreen): BridgeScreen {
  return { width: screen.width, height: screen.height };
}

function normalizeMaxEvents(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > BRIDGE_MAX_EVENTS_LIMIT) {
    throw new BridgeError(
      "invalid_argument",
      `maxEvents must be an integer between 1 and ${BRIDGE_MAX_EVENTS_LIMIT}`,
    );
  }
  return value;
}

export class BridgePeerCache {
  private snapshot: BridgeResolvedSnapshot | null = null;
  private nodeMap = new Map<string, BridgeNode>();
  private events: BridgeEventMessage[] = [];
  private screenshot: BridgeScreenshotEntry | null = null;
  private maxEvents: number;
  private lastSeq = -1;
  private lastChangeSeq = -1;
  private evictedThroughSeq = -1;
  private lastSnapshotWasDiff = false;

  constructor(options: { maxEvents?: number } = {}) {
    this.maxEvents = normalizeMaxEvents(options.maxEvents ?? BRIDGE_DEFAULT_MAX_EVENTS);
  }

  setMaxEvents(maxEvents: number): void {
    this.maxEvents = normalizeMaxEvents(maxEvents);
    while (this.events.length > this.maxEvents) {
      const evicted = this.events.shift() as BridgeEventMessage;
      this.evictedThroughSeq = Math.max(this.evictedThroughSeq, evicted.seq);
    }
  }

  /** Reset per-connection sequence and state. Called when a new connection subscribes. */
  beginSession(): void {
    this.snapshot = null;
    this.nodeMap.clear();
    this.events = [];
    this.screenshot = null;
    this.lastSeq = -1;
    this.lastChangeSeq = -1;
    this.evictedThroughSeq = -1;
    this.lastSnapshotWasDiff = false;
  }

  /** Highest sequence seen on the current connection (0 when none). */
  get latestSeq(): number {
    return this.lastSeq >= 0 ? this.lastSeq : 0;
  }

  /** Highest snapshot/event sequence on the current connection (0 when none). */
  get latestChangeSeq(): number {
    return this.lastChangeSeq >= 0 ? this.lastChangeSeq : 0;
  }

  get latestSnapshotSeq(): number | null {
    return this.snapshot ? this.snapshot.seq : null;
  }

  get eventCount(): number {
    return this.events.length;
  }

  get evictedEventSeq(): number {
    return this.evictedThroughSeq;
  }

  get snapshotWasDiff(): boolean {
    return this.lastSnapshotWasDiff;
  }

  getSnapshot(): BridgeResolvedSnapshot | null {
    if (!this.snapshot) return null;
    const snapshot: BridgeResolvedSnapshot = {
      seq: this.snapshot.seq,
      timestamp: this.snapshot.timestamp,
      package: this.snapshot.package,
      screen: cloneScreen(this.snapshot.screen),
      nodes: this.snapshot.nodes.map(cloneNode),
    };
    if (this.snapshot.truncated !== undefined) snapshot.truncated = this.snapshot.truncated;
    return snapshot;
  }

  getSnapshotMeta(): BridgeSnapshotMeta | null {
    if (!this.snapshot) return null;
    const meta: BridgeSnapshotMeta = {
      seq: this.snapshot.seq,
      timestamp: this.snapshot.timestamp,
      package: this.snapshot.package,
      screen: cloneScreen(this.snapshot.screen),
      nodeCount: this.snapshot.nodes.length,
    };
    if (this.snapshot.truncated !== undefined) meta.truncated = this.snapshot.truncated;
    return meta;
  }

  hasSnapshot(): boolean {
    return this.snapshot !== null;
  }

  hasChangeAfter(seq: number): boolean {
    return this.lastChangeSeq >= 0 && this.lastChangeSeq > seq;
  }

  findNode(ref: string): BridgeNode | null {
    const node = this.nodeMap.get(ref);
    return node ? cloneNode(node) : null;
  }

  /**
   * Validate an action ref against the latest cached tree before sending.
   * Throws actionable stale_ref or no_snapshot errors.
   */
  requireRef(ref: string): BridgeNode {
    if (!this.snapshot) {
      throw new BridgeError("no_snapshot", "no snapshot is cached for this device yet");
    }
    const node = this.nodeMap.get(ref);
    if (!node) {
      throw new BridgeError(
        "stale_ref",
        `ref "${ref}" is not in the latest snapshot (seq ${this.snapshot.seq})`,
        { details: { ref, seq: this.snapshot.seq, nodeCount: this.snapshot.nodes.length } },
      );
    }
    return cloneNode(node);
  }

  private assertMonotonic(seq: number): void {
    if (this.lastSeq >= 0 && seq < this.lastSeq) {
      throw new BridgeError(
        "protocol_error",
        `sequence ${seq} is older than the last sequence ${this.lastSeq}`,
        { reason: "non_monotonic_sequence" },
      );
    }
  }

  private recordSequence(seq: number): void {
    this.lastSeq = seq;
  }

  private recordChangeSequence(seq: number): void {
    if (seq > this.lastChangeSeq) this.lastChangeSeq = seq;
  }

  applySnapshot(message: BridgeSnapshotMessage): BridgeResolvedSnapshot {
    this.assertMonotonic(message.seq);

    if (message.diff) {
      if (!this.snapshot) {
        throw new BridgeError(
          "protocol_error",
          `diff snapshot seq ${message.seq} arrived without a previous snapshot`,
          { reason: "snapshot_diff_without_base" },
        );
      }
      if (message.diff.baseSeq !== this.snapshot.seq) {
        throw new BridgeError(
          "protocol_error",
          `diff snapshot baseSeq ${message.diff.baseSeq} does not match cached snapshot seq ${this.snapshot.seq}`,
          { reason: "snapshot_diff_mismatch", details: { baseSeq: message.diff.baseSeq, cachedSeq: this.snapshot.seq } },
        );
      }
      const nextMap = new Map<string, BridgeNode>(this.nodeMap);
      for (const ref of message.diff.removed) nextMap.delete(ref);
      for (const node of message.nodes) nextMap.set(node.ref, node);
      validateNodeTree(nextMap.values());
      this.nodeMap = nextMap;
      this.snapshot = {
        seq: message.seq,
        timestamp: message.timestamp,
        package: message.package,
        screen: cloneScreen(message.screen),
        nodes: [...nextMap.values()],
        ...(message.truncated !== undefined ? { truncated: message.truncated } : {}),
      };
      this.lastSnapshotWasDiff = true;
    } else {
      const map = validateNodeTree(message.nodes);
      this.nodeMap = map;
      this.snapshot = {
        seq: message.seq,
        timestamp: message.timestamp,
        package: message.package,
        screen: cloneScreen(message.screen),
        nodes: [...message.nodes],
        ...(message.truncated !== undefined ? { truncated: message.truncated } : {}),
      };
      this.lastSnapshotWasDiff = false;
    }

    this.recordSequence(message.seq);
    this.recordChangeSequence(message.seq);
    return this.getSnapshot() as BridgeResolvedSnapshot;
  }

  addEvent(message: BridgeEventMessage): void {
    this.assertMonotonic(message.seq);
    this.events.push(message);
    while (this.events.length > this.maxEvents) {
      const evicted = this.events.shift() as BridgeEventMessage;
      this.evictedThroughSeq = Math.max(this.evictedThroughSeq, evicted.seq);
    }
    this.recordSequence(message.seq);
    this.recordChangeSequence(message.seq);
  }

  addScreenshot(message: BridgeScreenshotMessage, receivedAt: number = Date.now()): void {
    this.assertMonotonic(message.seq);
    const data = Buffer.from(message.data, "base64");
    if (data.length === 0 || data.length < 3 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
      throw new BridgeError("protocol_error", "screenshot frame does not contain valid JPEG bytes", {
        reason: "invalid_screenshot",
      });
    }
    this.screenshot = {
      seq: message.seq,
      timestamp: message.timestamp,
      format: "jpeg",
      width: message.width,
      height: message.height,
      data,
      receivedAt,
      ...(message.captureId !== undefined ? { captureId: message.captureId } : {}),
    };
    this.recordSequence(message.seq);
  }

  getScreenshot(): BridgeScreenshotEntry | null {
    if (!this.screenshot) return null;
    return { ...this.screenshot, data: Buffer.from(this.screenshot.data) };
  }

  getScreenshotMeta(): BridgeScreenshotMeta | null {
    if (!this.screenshot) return null;
    const meta: BridgeScreenshotMeta = {
      seq: this.screenshot.seq,
      timestamp: this.screenshot.timestamp,
      format: this.screenshot.format,
      width: this.screenshot.width,
      height: this.screenshot.height,
      bytes: this.screenshot.data.length,
      receivedAt: this.screenshot.receivedAt,
    };
    if (this.screenshot.captureId !== undefined) meta.captureId = this.screenshot.captureId;
    return meta;
  }

  eventsSince(sinceSeq: number): BridgeEventsSlice {
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
      throw new BridgeError("invalid_argument", "sinceSeq must be a non-negative safe integer");
    }
    const events = this.events.filter((event) => event.seq > sinceSeq);
    return {
      sinceSeq,
      events,
      count: events.length,
      truncated: this.evictedThroughSeq > sinceSeq,
      evictedThroughSeq: this.evictedThroughSeq,
      latestSeq: this.latestSeq,
      latestChangeSeq: this.latestChangeSeq,
    };
  }
}
