import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import { diffEyeStates, EyeMaterializer, type EyeTreeDescription } from "../src/eye-state.js";
import type { EyeState } from "../src/eye-types.js";
import type { BridgeEventMessage, BridgeNode, BridgeResolvedSnapshot } from "../src/protocol.js";
import { validateBridgeMessage } from "../src/validation.js";

function baseNodes(): BridgeNode[] {
  return [
    {
      ref: "n1",
      role: "window",
      label: "Home",
      flags: ["enabled"],
      bounds: [0, 0, 1080, 2400],
    },
    {
      ref: "n2",
      role: "button",
      label: "Save",
      text: "Save",
      flags: ["clickable", "enabled"],
      bounds: [48, 1900, 672, 2010],
      parent: "n1",
    },
    {
      ref: "n3",
      role: "edit",
      label: "Search",
      flags: ["clickable", "editable", "enabled"],
      bounds: [48, 120, 1032, 220],
      parent: "n1",
    },
  ];
}

function snapshot(
  seq: number,
  nodes: BridgeNode[],
  packageName = "com.example.app",
  screen = { width: 1080, height: 2400 },
): BridgeResolvedSnapshot {
  const message = validateBridgeMessage({
    type: "snapshot",
    seq,
    timestamp: 1000 + seq,
    package: packageName,
    screen,
    nodes,
  });
  if (message.type !== "snapshot") throw new Error("expected snapshot");
  return {
    seq: message.seq,
    timestamp: message.timestamp,
    package: message.package,
    screen: message.screen,
    nodes: message.nodes,
  };
}

function eventMessage(seq: number, event: string, detail?: unknown): BridgeEventMessage {
  const raw: Record<string, unknown> = {
    type: "event",
    seq,
    timestamp: 1000 + seq,
    event,
    package: "com.example.app",
  };
  if (detail !== undefined) raw.detail = detail;
  const message = validateBridgeMessage(raw);
  if (message.type !== "event") throw new Error("expected event");
  return message;
}

function makeState(description: EyeTreeDescription, seq = 1, revision = 1): EyeState {
  return {
    seq,
    timestamp: 1000 + seq,
    revision,
    materializedAt: Date.now(),
    app: { package: description.package, title: description.title },
    screen: { width: description.screen.width, height: description.screen.height },
    focused: description.focused,
    visibleText: description.visibleText,
    interactive: description.interactive,
    ocrText: [],
    ocrRegions: [],
    frame: null,
    nodeCount: description.nodeCount,
    truncated: description.truncated,
  };
}

describe("Eye materialized state and stable refs", () => {
  it("materializes app, screen, title, visible text, focused node, and interactive refs", () => {
    const materializer = new EyeMaterializer();
    const desc = materializer.applySnapshot(snapshot(1, baseNodes()));
    expect(desc.package).toBe("com.example.app");
    expect(desc.title).toBe("Home");
    expect(desc.screen).toEqual({ width: 1080, height: 2400 });
    expect(desc.nodeCount).toBe(3);
    expect(desc.focused).toBeNull();
    expect(desc.visibleText).toEqual(["Home", "Save", "Search"]);
    expect(desc.interactive.map((node) => [node.ref, node.phoneRef, node.role, node.label])).toEqual([
      ["e2", "n2", "button", "Save"],
      ["e3", "n3", "edit", "Search"],
    ]);
    expect(desc.truncated).toBe(false);
    expect(materializer.stableRefCounts).toEqual({ assigned: 3, current: 3 });
  });

  it("keeps stable refs across label edits, removed nodes, and new nodes", () => {
    const materializer = new EyeMaterializer();
    materializer.applySnapshot(snapshot(1, baseNodes()));
    const nextNodes = baseNodes().filter((node) => node.ref !== "n3");
    const updatedButton = nextNodes.find((node) => node.ref === "n2") as BridgeNode;
    updatedButton.label = "Done";
    updatedButton.text = "Done";
    nextNodes.push({
      ref: "n4",
      role: "switch",
      label: "Wi-Fi",
      flags: ["clickable", "checked"],
      bounds: [10, 300, 200, 400],
      parent: "n1",
    });
    const desc = materializer.applySnapshot(snapshot(2, nextNodes));
    expect(desc.interactive.map((node) => [node.ref, node.phoneRef, node.label])).toEqual([
      ["e2", "n2", "Done"],
      ["e4", "n4", "Wi-Fi"],
    ]);
    expect(desc.focused).toBeNull();
    expect(materializer.resolveRef("e2")).toBe("n2");
    expect(materializer.resolveRef("n2")).toBe("n2");
    expect(() => materializer.resolveRef("e3")).toThrowError(BridgeError);
    try {
      materializer.resolveRef("e3");
    } catch (error) {
      expect((error as BridgeError).code).toBe("stale_ref");
    }
  });

  it("matches stable refs by structure when a full snapshot renumbers wire refs", () => {
    const materializer = new EyeMaterializer();
    materializer.applySnapshot(snapshot(1, baseNodes()));
    const renumbered: BridgeNode[] = [
      { ref: "r1", role: "window", label: "Home", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
      {
        ref: "r2",
        role: "button",
        label: "Archive",
        text: "Archive",
        flags: ["clickable", "enabled"],
        bounds: [48, 1900, 672, 2010],
        parent: "r1",
      },
      {
        ref: "r3",
        role: "edit",
        label: "Search",
        flags: ["clickable", "editable", "enabled"],
        bounds: [48, 120, 1032, 220],
        parent: "r1",
      },
    ];
    const desc = materializer.applySnapshot(snapshot(2, renumbered));
    expect(desc.interactive.map((node) => [node.ref, node.phoneRef, node.label])).toEqual([
      ["e2", "r2", "Archive"],
      ["e3", "r3", "Search"],
    ]);
    expect(materializer.resolveRef("e2")).toBe("r2");
    expect(materializer.resolveRef("r3")).toBe("r3");
    expect(() => materializer.resolveRef("e99")).toThrowError(BridgeError);
  });

  it("never reuses a removed stable ref for a new node", () => {
    const materializer = new EyeMaterializer();
    materializer.applySnapshot(snapshot(1, baseNodes()));
    const nodes = baseNodes().filter((node) => node.ref === "n1");
    nodes.push({
      ref: "n9",
      role: "button",
      label: "Retry",
      flags: ["clickable"],
      bounds: [10, 10, 200, 80],
      parent: "n1",
    });
    const desc = materializer.applySnapshot(snapshot(2, nodes));
    expect(desc.interactive.map((node) => node.ref)).toEqual(["e4"]);
    expect(materializer.stableRefCounts).toEqual({ assigned: 4, current: 2 });
    expect(() => materializer.resolveRef("e2")).toThrowError(BridgeError);
    expect(materializer.resolveRef("e4")).toBe("n9");
  });

  it("resolves focused node from flags and focus events, and title from window events", () => {
    const materializer = new EyeMaterializer();
    const focusedNodes = baseNodes();
    const edit = focusedNodes.find((node) => node.ref === "n3") as BridgeNode;
    edit.flags = ["clickable", "editable", "enabled", "focused"];
    const desc = materializer.applySnapshot(snapshot(1, focusedNodes));
    expect(desc.focused?.ref).toBe("e3");
    expect(desc.focused?.label).toBe("Search");

    expect(materializer.applyFocusEvent(eventMessage(2, "focus", { ref: "n2" }))).toBe(true);
    expect(materializer.describe().focused?.ref).toBe("e2");
    expect(materializer.applyFocusEvent(eventMessage(3, "focus", { ref: null }))).toBe(true);
    expect(materializer.describe().focused).toBeNull();
    expect(materializer.applyFocusEvent(eventMessage(4, "scroll", { ref: "n2" }))).toBe(false);

    expect(materializer.applyWindowEvent(eventMessage(5, "window", { title: "Settings" }))).toBe(true);
    expect(materializer.describe().title).toBe("Settings");
    const refreshed = materializer.applySnapshot(snapshot(6, focusedNodes));
    expect(refreshed.title).toBe("Home");
  });

  it("bounds interactive lists and marks truncated output", () => {
    const nodes: BridgeNode[] = [
      { ref: "w1", role: "window", label: "Many", flags: [], bounds: [0, 0, 1080, 2400] },
    ];
    for (let index = 0; index < 305; index += 1) {
      nodes.push({
        ref: `b${index}`,
        role: "button",
        label: `Button ${index}`,
        flags: ["clickable"],
        bounds: [0, index, 100, index + 1],
        parent: "w1",
      });
    }
    const materializer = new EyeMaterializer();
    const desc = materializer.applySnapshot(snapshot(1, nodes));
    expect(desc.interactive).toHaveLength(300);
    expect(desc.nodeCount).toBe(306);
    expect(desc.truncated).toBe(true);
  });
});

describe("Eye state diffing", () => {
  it("reports added, removed, updated, focus, visible text, and event changes", () => {
    const materializer = new EyeMaterializer();
    const prevDesc = materializer.applySnapshot(snapshot(1, baseNodes()));
    const prev = makeState(prevDesc, 1, 1);

    const nextNodes = baseNodes().filter((node) => node.ref !== "n3");
    const button = nextNodes.find((node) => node.ref === "n2") as BridgeNode;
    button.label = "Done";
    button.text = "Done";
    nextNodes.push({
      ref: "n4",
      role: "switch",
      label: "Wi-Fi",
      flags: ["clickable", "checked", "focused"],
      bounds: [10, 300, 200, 400],
      parent: "n1",
    });
    const nextDesc = materializer.applySnapshot(snapshot(2, nextNodes));
    const next = makeState(nextDesc, 2, 2);

    const diff = diffEyeStates(prev, next);
    expect(diff.changed).toBe(true);
    expect(diff.baseSeq).toBe(1);
    expect(diff.seq).toBe(2);
    expect(diff.baseRevision).toBe(1);
    expect(diff.revision).toBe(2);
    expect(diff.appChanged).toBe(false);
    expect(diff.screenChanged).toBe(false);
    expect(diff.focus).toEqual({ from: null, to: "e4" });
    expect(diff.added.map((node) => node.ref)).toEqual(["e4"]);
    expect(diff.removed.map((node) => node.ref)).toEqual(["e3"]);
    const updated = diff.updated.find((item) => item.ref === "e2");
    expect(updated?.changes).toEqual(expect.arrayContaining(["label", "text"]));
    expect(updated?.node.label).toBe("Done");
    expect(diff.visibleText).toEqual({ added: ["Done", "Wi-Fi"], removed: ["Save", "Search"] });
    expect(diff.ocrText).toEqual({ added: [], removed: [] });
    expect(diff.events).toEqual([]);

    const unchanged = diffEyeStates(next, next, { baseRevision: 2 });
    expect(unchanged.changed).toBe(false);
    expect(unchanged.focus).toBeNull();
    expect(unchanged.added).toEqual([]);
    expect(unchanged.removed).toEqual([]);
    expect(unchanged.updated).toEqual([]);

    const event = eventMessage(3, "content", { ref: "n2" });
    const withEvent = diffEyeStates(next, next, { events: [event] });
    expect(withEvent.changed).toBe(true);
    expect(withEvent.events).toHaveLength(1);

    const appChanged = diffEyeStates(prev, { ...next, app: { package: "com.other.app", title: "Other" } });
    expect(appChanged.appChanged).toBe(true);
    expect(appChanged.changed).toBe(true);

    const withBase = diffEyeStates(prev, next, { baseRevision: 7, baseSeq: 42 });
    expect(withBase.baseRevision).toBe(7);
    expect(withBase.baseSeq).toBe(42);
  });

  it("detects OCR text changes and screen changes", () => {
    const materializer = new EyeMaterializer();
    const desc = materializer.applySnapshot(snapshot(1, baseNodes()));
    const prev = makeState(desc, 1, 1);
    const next: EyeState = {
      ...makeState(desc, 1, 2),
      ocrText: ["Hello OCR"],
      ocrRegions: [
        { text: "Hello OCR", bounds: [1, 2, 3, 4], regionHash: "abc", frameSeq: 2 },
      ],
      screen: { width: 720, height: 1280 },
      timestamp: 2000,
    };
    const diff = diffEyeStates(prev, next);
    expect(diff.screenChanged).toBe(true);
    expect(diff.ocrText).toEqual({ added: ["Hello OCR"], removed: [] });
    expect(diff.changed).toBe(true);
  });
});
