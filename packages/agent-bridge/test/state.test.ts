import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import type {
  BridgeEventMessage,
  BridgeNode,
  BridgeScreenshotMessage,
  BridgeSnapshotMessage,
} from "../src/protocol.js";
import { BridgePeerCache } from "../src/state.js";
import { validateBridgeMessage } from "../src/validation.js";

const TINY_JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==";

function baseNodes(): BridgeNode[] {
  return [
    { ref: "n1", role: "window", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
    { ref: "n2", role: "button", label: "Save", flags: ["clickable", "enabled"], bounds: [48, 1900, 672, 2010], parent: "n1" },
    { ref: "n3", role: "edit", label: "Search", flags: ["editable", "enabled"], bounds: [48, 120, 1032, 220], parent: "n1" },
  ];
}

function fullSnapshot(seq: number, nodes: BridgeNode[] = baseNodes()): BridgeSnapshotMessage {
  const message = validateBridgeMessage({
    type: "snapshot",
    seq,
    timestamp: 1000 + seq,
    package: "com.clopsie.mock",
    screen: { width: 1080, height: 2400 },
    nodes,
  });
  if (message.type !== "snapshot") throw new Error("expected snapshot");
  return message;
}

function diffSnapshot(
  seq: number,
  baseSeq: number,
  nodes: BridgeNode[],
  removed: string[],
): BridgeSnapshotMessage {
  const message = validateBridgeMessage({
    type: "snapshot",
    seq,
    timestamp: 1000 + seq,
    package: "com.clopsie.mock",
    screen: { width: 1080, height: 2400 },
    nodes,
    diff: { baseSeq, removed },
  });
  if (message.type !== "snapshot") throw new Error("expected snapshot");
  return message;
}

function eventMessage(seq: number, name = "content", detail?: unknown): BridgeEventMessage {
  const raw: Record<string, unknown> = {
    type: "event",
    seq,
    timestamp: 1000 + seq,
    event: name,
    package: "com.clopsie.mock",
  };
  if (detail !== undefined) raw.detail = detail;
  const message = validateBridgeMessage(raw);
  if (message.type !== "event") throw new Error("expected event");
  return message;
}

function screenshotMessage(seq: number, data = TINY_JPEG_BASE64): BridgeScreenshotMessage {
  const message = validateBridgeMessage({
    type: "screenshot",
    seq,
    timestamp: 1000 + seq,
    format: "jpeg",
    width: 1080,
    height: 2400,
    data,
  });
  if (message.type !== "screenshot") throw new Error("expected screenshot");
  return message;
}

function expectBridgeError(fn: () => unknown, code: string, reason?: string): BridgeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    expect(bridgeError.code).toBe(code);
    if (reason !== undefined) expect(bridgeError.reason).toBe(reason);
    return bridgeError;
  }
  throw new Error("expected BridgeError");
}

describe("BridgePeerCache", () => {
  it("caches the latest full snapshot and validates refs against it", () => {
    const cache = new BridgePeerCache();
    expect(cache.latestSeq).toBe(0);
    expect(cache.getSnapshot()).toBeNull();
    expectBridgeError(() => cache.requireRef("n1"), "no_snapshot");

    const snapshot = cache.applySnapshot(fullSnapshot(1));
    expect(snapshot.seq).toBe(1);
    expect(snapshot.nodes).toHaveLength(3);
    expect(cache.latestSeq).toBe(1);
    expect(cache.latestChangeSeq).toBe(1);
    expect(cache.latestSnapshotSeq).toBe(1);
    expect(cache.snapshotWasDiff).toBe(false);
    expect(cache.requireRef("n2").label).toBe("Save");
    expectBridgeError(() => cache.requireRef("n999"), "stale_ref");

    const view = cache.getSnapshot();
    expect(view).not.toBeNull();
    view!.nodes[0].label = "mutated";
    expect(cache.requireRef("n1").label).toBeUndefined();
  });

  it("applies diffs atomically, updates nodes, removes refs, and rejects stale base sequences", () => {
    const cache = new BridgePeerCache();
    cache.applySnapshot(fullSnapshot(1));
    cache.addEvent(eventMessage(2, "content"));

    const applied = cache.applySnapshot(
      diffSnapshot(
        3,
        1,
        [
          {
            ref: "n2",
            role: "button",
            label: "Done",
            flags: ["clickable", "enabled"],
            bounds: [48, 1900, 672, 2010],
            parent: "n1",
          },
          {
            ref: "n4",
            role: "text",
            flags: [],
            bounds: [10, 10, 100, 40],
            parent: "n2",
          },
        ],
        ["n3"],
      ),
    );
    expect(applied.seq).toBe(3);
    expect(applied.nodes.map((node) => node.ref)).toEqual(["n1", "n2", "n4"]);
    expect(cache.snapshotWasDiff).toBe(true);
    expect(cache.requireRef("n2").label).toBe("Done");
    expect(cache.requireRef("n4").parent).toBe("n2");
    expectBridgeError(() => cache.requireRef("n3"), "stale_ref");

    expectBridgeError(() => cache.applySnapshot(diffSnapshot(4, 1, [], ["n1"])), "protocol_error", "snapshot_diff_mismatch");
    expect(cache.latestSnapshotSeq).toBe(3);
    expect(cache.requireRef("n1")).toBeTruthy();
  });

  it("rejects diffs without a base snapshot and leaves the cache unchanged on invalid trees", () => {
    const cache = new BridgePeerCache();
    expectBridgeError(
      () => cache.applySnapshot(diffSnapshot(1, 0, [], [])),
      "protocol_error",
      "snapshot_diff_without_base",
    );

    cache.applySnapshot(fullSnapshot(1));
    expectBridgeError(
      () =>
        cache.applySnapshot(
          diffSnapshot(
            2,
            1,
            [{ ref: "n2", role: "button", flags: [], bounds: [0, 0, 10, 10], parent: "missing" }],
            [],
          ),
        ),
      "protocol_error",
    );
    expect(cache.latestSnapshotSeq).toBe(1);
    expect(cache.latestSeq).toBe(1);
    expect(cache.requireRef("n2").parent).toBe("n1");

    const replaced = cache.applySnapshot(fullSnapshot(3, [{ ref: "r1", role: "root", flags: [], bounds: [0, 0, 10, 10] }]));
    expect(replaced.nodes.map((node) => node.ref)).toEqual(["r1"]);
    expect(cache.snapshotWasDiff).toBe(false);
    expectBridgeError(() => cache.requireRef("n1"), "stale_ref");
  });

  it("rejects non-monotonic sequences", () => {
    const cache = new BridgePeerCache();
    cache.applySnapshot(fullSnapshot(5));
    expectBridgeError(() => cache.addEvent(eventMessage(4)), "protocol_error", "non_monotonic_sequence");
    cache.addEvent(eventMessage(5));
    expect(cache.latestSeq).toBe(5);
    expect(cache.eventCount).toBe(1);
  });

  it("caps the event ring buffer and reports eviction on old sinceSeq values", () => {
    const cache = new BridgePeerCache({ maxEvents: 3 });
    cache.applySnapshot(fullSnapshot(1));
    for (let seq = 2; seq <= 5; seq += 1) cache.addEvent(eventMessage(seq));

    expect(cache.eventCount).toBe(3);
    const all = cache.eventsSince(0);
    expect(all.events.map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(all.truncated).toBe(true);
    expect(all.evictedThroughSeq).toBe(2);

    const afterTwo = cache.eventsSince(2);
    expect(afterTwo.events.map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(afterTwo.truncated).toBe(false);

    const afterFour = cache.eventsSince(4);
    expect(afterFour.events.map((event) => event.seq)).toEqual([5]);
    expect(afterFour.latestSeq).toBe(5);
    expect(afterFour.latestChangeSeq).toBe(5);
  });

  it("defaults the event ring to 500 events", () => {
    const cache = new BridgePeerCache();
    cache.applySnapshot(fullSnapshot(1));
    for (let seq = 2; seq <= 502; seq += 1) cache.addEvent(eventMessage(seq));
    expect(cache.eventCount).toBe(500);
    expect(cache.eventsSince(0).events[0].seq).toBe(3);
    expect(cache.eventsSince(0).truncated).toBe(true);
  });

  it("caches the latest JPEG screenshot and rejects invalid bytes", () => {
    const cache = new BridgePeerCache();
    cache.addScreenshot(screenshotMessage(1), 12345);
    const first = cache.getScreenshot();
    expect(first).not.toBeNull();
    expect(first!.width).toBe(1080);
    expect(first!.data.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(cache.getScreenshotMeta()).toMatchObject({ seq: 1, format: "jpeg", bytes: first!.data.length });

    const before = first!.data;
    before[3] = 0x00;
    expect(cache.getScreenshot()!.data[3]).not.toBe(0x00);

    expectBridgeError(
      () =>
        cache.addScreenshot({
          type: "screenshot",
          seq: 2,
          timestamp: 1,
          format: "jpeg",
          width: 10,
          height: 10,
          data: Buffer.from("hello").toString("base64"),
        }),
      "protocol_error",
      "invalid_screenshot",
    );
    expect(cache.getScreenshotMeta()?.seq).toBe(1);
  });

  it("resets sequence and state on beginSession for reconnect", () => {
    const cache = new BridgePeerCache();
    cache.applySnapshot(fullSnapshot(3));
    cache.addEvent(eventMessage(4));
    cache.addScreenshot(screenshotMessage(5));
    expect(cache.getSnapshot()).not.toBeNull();
    expect(cache.getScreenshot()).not.toBeNull();

    cache.beginSession();
    expect(cache.latestSeq).toBe(0);
    expect(cache.latestChangeSeq).toBe(0);
    expect(cache.latestSnapshotSeq).toBeNull();
    expect(cache.getSnapshot()).toBeNull();
    expect(cache.getScreenshot()).toBeNull();
    expect(cache.eventCount).toBe(0);
    expectBridgeError(() => cache.requireRef("n1"), "no_snapshot");

    const fresh = cache.applySnapshot(fullSnapshot(1));
    expect(fresh.seq).toBe(1);
    expect(cache.latestSeq).toBe(1);
  });
});
