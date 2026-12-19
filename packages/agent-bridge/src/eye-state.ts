/**
 * Eye materialized state: stable refs across snapshots, focused node, visible
 * text, bounded interactive node summaries, and state diffs.
 */

import { BridgeError } from "./errors.js";
import {
  EYE_STATE_MAX_INTERACTIVE,
  EYE_STATE_MAX_LABEL_CHARS,
  EYE_STATE_MAX_TEXT_CHARS,
  EYE_STATE_MAX_VISIBLE_TEXT,
  type EyeAppInfo,
  type EyeBounds,
  type EyeNodeSummary,
  type EyeOcrRegion,
  type EyeState,
  type EyeStateDiff,
  type EyeTextDelta,
  type EyeUpdatedNode,
} from "./eye-types.js";
import type {
  BridgeEventMessage,
  BridgeNode,
  BridgeResolvedSnapshot,
  BridgeScreen,
} from "./protocol.js";

const INTERACTIVE_FLAGS = new Set([
  "clickable",
  "long-clickable",
  "long_clickable",
  "editable",
  "focusable",
  "checkable",
  "checked",
  "scrollable",
  "actionable",
]);

const HIDDEN_FLAGS = new Set(["invisible", "hidden", "offscreen", "gone"]);

export interface EyeInternalNode {
  ref: string;
  phoneRef: string;
  role: string;
  label?: string;
  text?: string;
  bounds: EyeBounds;
  flags: string[];
  parentRef?: string;
  interactive: boolean;
}

export interface EyeMaterializedTree {
  package: string;
  screen: BridgeScreen;
  nodes: Map<string, EyeInternalNode>;
  wireToStable: Map<string, string>;
  order: string[];
  /** Phone-reported snapshot truncation (v1.1 snapshot-truncated). */
  truncated: boolean;
}

export interface EyeTreeDescription {
  package: string;
  title: string | null;
  screen: BridgeScreen;
  focused: EyeNodeSummary | null;
  visibleText: string[];
  interactive: EyeNodeSummary[];
  nodeCount: number;
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeOptional(value: string | undefined): string {
  return value === undefined ? "" : value.trim();
}

function boundsEqual(a: EyeBounds, b: EyeBounds): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function structureKey(
  packageName: string,
  parentRef: string | undefined,
  role: string,
  bounds: EyeBounds,
): string {
  return `${packageName}\u0000${parentRef ?? ""}\u0000${role}\u0000${bounds.join(",")}`;
}

export function isInteractiveNode(node: Pick<BridgeNode, "flags">): boolean {
  return node.flags.some((flag) => INTERACTIVE_FLAGS.has(flag.toLowerCase()));
}

function isFocusedFlag(flags: string[]): boolean {
  return flags.some((flag) => {
    const lower = flag.toLowerCase();
    return lower === "focused" || lower === "accessibilityfocused" || lower === "inputfocused";
  });
}

function isVisibleNode(node: Pick<EyeInternalNode, "bounds" | "flags">, screen: BridgeScreen): boolean {
  if (node.flags.some((flag) => HIDDEN_FLAGS.has(flag.toLowerCase()))) return false;
  const [left, top, right, bottom] = node.bounds;
  if (right <= left || bottom <= top) return false;
  if (left >= screen.width || top >= screen.height) return false;
  if (right <= 0 || bottom <= 0) return false;
  return true;
}

function clipText(value: string, maxChars: number): { value: string; truncated: boolean } {
  if (value.length <= maxChars) return { value, truncated: false };
  return { value: value.slice(0, maxChars), truncated: true };
}

function summarizeNode(node: EyeInternalNode): { summary: EyeNodeSummary; truncated: boolean } {
  let truncated = false;
  const summary: EyeNodeSummary = {
    ref: node.ref,
    phoneRef: node.phoneRef,
    role: node.role,
    bounds: [node.bounds[0], node.bounds[1], node.bounds[2], node.bounds[3]],
    flags: [...node.flags],
  };
  if (node.label !== undefined) {
    const clipped = clipText(node.label, EYE_STATE_MAX_LABEL_CHARS);
    summary.label = clipped.value;
    truncated = truncated || clipped.truncated;
  }
  if (node.text !== undefined) {
    const clipped = clipText(node.text, EYE_STATE_MAX_TEXT_CHARS);
    summary.text = clipped.value;
    truncated = truncated || clipped.truncated;
  }
  if (node.parentRef !== undefined) summary.parentRef = node.parentRef;
  return { summary, truncated };
}

export function cloneEyeNodeSummary(node: EyeNodeSummary): EyeNodeSummary {
  const copy: EyeNodeSummary = {
    ref: node.ref,
    phoneRef: node.phoneRef,
    role: node.role,
    bounds: [node.bounds[0], node.bounds[1], node.bounds[2], node.bounds[3]],
    flags: [...node.flags],
  };
  if (node.label !== undefined) copy.label = node.label;
  if (node.text !== undefined) copy.text = node.text;
  if (node.parentRef !== undefined) copy.parentRef = node.parentRef;
  return copy;
}

export function cloneOcrRegion(region: EyeOcrRegion): EyeOcrRegion {
  const copy: EyeOcrRegion = {
    text: region.text,
    bounds: [region.bounds[0], region.bounds[1], region.bounds[2], region.bounds[3]],
    regionHash: region.regionHash,
    frameSeq: region.frameSeq,
  };
  if (region.confidence !== undefined) copy.confidence = region.confidence;
  return copy;
}

export function cloneEyeState(state: EyeState): EyeState {
  return {
    seq: state.seq,
    timestamp: state.timestamp,
    revision: state.revision,
    materializedAt: state.materializedAt,
    app: { package: state.app.package, title: state.app.title },
    screen: { width: state.screen.width, height: state.screen.height },
    focused: state.focused ? cloneEyeNodeSummary(state.focused) : null,
    visibleText: [...state.visibleText],
    interactive: state.interactive.map(cloneEyeNodeSummary),
    ocrText: [...state.ocrText],
    ocrRegions: state.ocrRegions.map(cloneOcrRegion),
    frame: state.frame ? { ...state.frame } : null,
    nodeCount: state.nodeCount,
    truncated: state.truncated,
  };
}

function semanticNodeEqual(a: EyeNodeSummary, b: EyeNodeSummary): boolean {
  if (a.ref !== b.ref || a.role !== b.role) return false;
  if ((a.label ?? "") !== (b.label ?? "")) return false;
  if ((a.text ?? "") !== (b.text ?? "")) return false;
  if ((a.parentRef ?? "") !== (b.parentRef ?? "")) return false;
  if (!boundsEqual(a.bounds, b.bounds)) return false;
  return arraysEqual(a.flags, b.flags);
}

function nodeChanges(previous: EyeNodeSummary, next: EyeNodeSummary): string[] {
  const changes: string[] = [];
  if (previous.role !== next.role) changes.push("role");
  if ((previous.label ?? "") !== (next.label ?? "")) changes.push("label");
  if ((previous.text ?? "") !== (next.text ?? "")) changes.push("text");
  if ((previous.parentRef ?? "") !== (next.parentRef ?? "")) changes.push("parent");
  if (!boundsEqual(previous.bounds, next.bounds)) changes.push("bounds");
  if (!arraysEqual(previous.flags, next.flags)) changes.push("flags");
  return changes;
}

function textDelta(previous: string[], next: string[]): EyeTextDelta {
  const previousSet = new Set(previous);
  const nextSet = new Set(next);
  return {
    added: next.filter((value) => !previousSet.has(value)),
    removed: previous.filter((value) => !nextSet.has(value)),
  };
}

/** Compute the materialized diff between two eye states. */
export function diffEyeStates(
  previous: EyeState | null,
  next: EyeState,
  options: { events?: BridgeEventMessage[]; baseRevision?: number; baseSeq?: number | null } = {},
): EyeStateDiff {
  const events = options.events ? [...options.events] : [];
  const appChanged =
    previous === null ||
    previous.app.package !== next.app.package ||
    previous.app.title !== next.app.title;
  const screenChanged =
    previous === null ||
    previous.screen.width !== next.screen.width ||
    previous.screen.height !== next.screen.height;

  const previousFocusedRef = previous?.focused?.ref ?? null;
  const nextFocusedRef = next.focused?.ref ?? null;
  const focusedChanged =
    previous === null
      ? next.focused !== null
      : previous.focused === null
        ? next.focused !== null
        : next.focused === null
          ? true
          : !semanticNodeEqual(previous.focused, next.focused);
  const focus: { from: string | null; to: string | null } | null = focusedChanged
    ? { from: previousFocusedRef, to: nextFocusedRef }
    : null;

  const previousNodes = new Map<string, EyeNodeSummary>();
  for (const node of previous?.interactive ?? []) previousNodes.set(node.ref, node);
  const nextNodes = new Map<string, EyeNodeSummary>();
  for (const node of next.interactive) nextNodes.set(node.ref, node);

  const added: EyeNodeSummary[] = [];
  const updated: EyeUpdatedNode[] = [];
  if (previous === null) {
    for (const node of next.interactive) added.push(cloneEyeNodeSummary(node));
  } else {
    for (const node of next.interactive) {
      const before = previousNodes.get(node.ref);
      if (before === undefined) {
        added.push(cloneEyeNodeSummary(node));
        continue;
      }
      const changes = nodeChanges(before, node);
      if (changes.length > 0) {
        updated.push({
          ref: node.ref,
          phoneRef: node.phoneRef,
          changes,
          node: cloneEyeNodeSummary(node),
        });
      }
    }
  }
  const removed: EyeNodeSummary[] = [];
  for (const node of previous?.interactive ?? []) {
    if (!nextNodes.has(node.ref)) removed.push(cloneEyeNodeSummary(node));
  }

  const visibleText = textDelta(previous?.visibleText ?? [], next.visibleText);
  const ocrText = textDelta(previous?.ocrText ?? [], next.ocrText);
  const changed =
    appChanged ||
    screenChanged ||
    focus !== null ||
    added.length > 0 ||
    removed.length > 0 ||
    updated.length > 0 ||
    visibleText.added.length > 0 ||
    visibleText.removed.length > 0 ||
    ocrText.added.length > 0 ||
    ocrText.removed.length > 0 ||
    events.length > 0;

  return {
    baseSeq: options.baseSeq !== undefined ? options.baseSeq : (previous?.seq ?? null),
    seq: next.seq,
    baseRevision: options.baseRevision !== undefined ? options.baseRevision : (previous?.revision ?? 0),
    revision: next.revision,
    timestamp: next.timestamp,
    changed,
    appChanged,
    app: { package: next.app.package, title: next.app.title },
    screenChanged,
    screen: { width: next.screen.width, height: next.screen.height },
    focus,
    added,
    removed,
    updated,
    visibleText,
    ocrText,
    events,
  };
}

/** Materializes resolved snapshots and focus/window events into stable-ref descriptions. */
export class EyeMaterializer {
  private tree: EyeMaterializedTree | null = null;
  private nextStableId = 1;
  private assignedStableIds = 0;
  private focusFlagRef: string | null = null;
  private focusOverride: { ref: string | null } | null = null;
  private titleEvent: EyeAppInfo | null = null;

  hasSnapshot(): boolean {
    return this.tree !== null;
  }

  get currentTree(): EyeMaterializedTree | null {
    return this.tree;
  }

  get stableRefCounts(): { assigned: number; current: number } {
    return {
      assigned: this.assignedStableIds,
      current: this.tree ? this.tree.nodes.size : 0,
    };
  }

  applySnapshot(snapshot: BridgeResolvedSnapshot): EyeTreeDescription {
    const previous = this.tree;
    const previousByStructure = new Map<string, string[]>();
    if (previous !== null) {
      for (const ref of previous.order) {
        const node = previous.nodes.get(ref);
        if (node === undefined) continue;
        const key = structureKey(previous.package, node.parentRef, node.role, node.bounds);
        const list = previousByStructure.get(key);
        if (list !== undefined) list.push(ref);
        else previousByStructure.set(key, [ref]);
      }
    }
    const usedPrevious = new Set<string>();
    const snapshotByWire = new Map<string, BridgeNode>();
    for (const node of snapshot.nodes) snapshotByWire.set(node.ref, node);
    const wireToStable = new Map<string, string>();
    const nodes = new Map<string, EyeInternalNode>();

    const allocateStable = (): string => {
      const stable = `e${this.nextStableId}`;
      this.nextStableId += 1;
      this.assignedStableIds += 1;
      return stable;
    };

    const resolve = (wireRef: string): string => {
      const cached = wireToStable.get(wireRef);
      if (cached !== undefined) return cached;
      const raw = snapshotByWire.get(wireRef);
      if (raw === undefined) {
        throw new BridgeError("internal_error", `resolved snapshot is missing node "${wireRef}"`);
      }
      const parentStable = raw.parent !== undefined ? resolve(raw.parent) : undefined;
      let stable: string | undefined;

      if (previous !== null && previous.package === snapshot.package) {
        const previousStable = previous.wireToStable.get(raw.ref);
        if (previousStable !== undefined && !usedPrevious.has(previousStable)) {
          const previousNode = previous.nodes.get(previousStable);
          if (previousNode !== undefined && previousNode.role === raw.role && previousNode.parentRef === parentStable) {
            stable = previousStable;
          }
        }
        if (stable === undefined) {
          const key = structureKey(snapshot.package, parentStable, raw.role, raw.bounds);
          const candidates = (previousByStructure.get(key) ?? []).filter((ref) => !usedPrevious.has(ref));
          if (candidates.length > 0) {
            const label = normalizeOptional(raw.label);
            const text = normalizeOptional(raw.text);
            const exact = candidates.find((ref) => {
              const candidate = previous.nodes.get(ref);
              if (candidate === undefined) return false;
              return normalizeOptional(candidate.label) === label && normalizeOptional(candidate.text) === text;
            });
            stable = exact ?? candidates[0];
          }
        }
      }
      if (stable === undefined) stable = allocateStable();
      if (previous?.nodes.has(stable) === true) usedPrevious.add(stable);

      wireToStable.set(wireRef, stable);
      const internal: EyeInternalNode = {
        ref: stable,
        phoneRef: raw.ref,
        role: raw.role,
        flags: [...raw.flags],
        bounds: [raw.bounds[0], raw.bounds[1], raw.bounds[2], raw.bounds[3]],
        interactive: isInteractiveNode(raw),
      };
      if (raw.label !== undefined) internal.label = raw.label;
      if (raw.text !== undefined) internal.text = raw.text;
      if (parentStable !== undefined) internal.parentRef = parentStable;
      nodes.set(stable, internal);
      return stable;
    };

    for (const node of snapshot.nodes) resolve(node.ref);
    const order = snapshot.nodes.map((node) => wireToStable.get(node.ref) as string);

    let focusFlagRef: string | null = null;
    for (const ref of order) {
      const node = nodes.get(ref);
      if (node !== undefined && isFocusedFlag(node.flags)) {
        focusFlagRef = ref;
        break;
      }
    }
    this.focusFlagRef = focusFlagRef;
    if (focusFlagRef !== null) this.focusOverride = null;
    let windowLabel: string | null = null;
    for (const ref of order) {
      const node = nodes.get(ref);
      if (node !== undefined && node.role.toLowerCase() === "window" && node.label !== undefined && node.label.trim().length > 0) {
        windowLabel = node.label.trim().slice(0, 256);
        break;
      }
    }
    if (previous === null || previous.package !== snapshot.package) {
      this.titleEvent = windowLabel !== null ? { package: snapshot.package, title: windowLabel } : null;
    } else if (windowLabel !== null) {
      this.titleEvent = { package: snapshot.package, title: windowLabel };
    }
    if (this.titleEvent !== null && this.titleEvent.package !== snapshot.package) {
      this.titleEvent = null;
    }

    this.tree = {
      package: snapshot.package,
      screen: { width: snapshot.screen.width, height: snapshot.screen.height },
      nodes,
      wireToStable,
      order,
      truncated: snapshot.truncated === true,
    };
    return this.describe();
  }

  applyFocusEvent(event: BridgeEventMessage): boolean {
    if (event.event.toLowerCase() !== "focus") return false;
    if (event.detail === null) {
      this.focusOverride = { ref: null };
      return true;
    }
    if (!isRecord(event.detail)) return false;
    if (!Object.prototype.hasOwnProperty.call(event.detail, "ref")) return false;
    const rawRef = event.detail.ref;
    if (rawRef === null) {
      this.focusOverride = { ref: null };
      return true;
    }
    if (typeof rawRef !== "string") return false;
    const tree = this.tree;
    if (tree === null) {
      this.focusOverride = { ref: null };
      return true;
    }
    const stable = tree.nodes.has(rawRef) ? rawRef : tree.wireToStable.get(rawRef);
    this.focusOverride = { ref: stable !== undefined && tree.nodes.has(stable) ? stable : null };
    return true;
  }

  applyWindowEvent(event: BridgeEventMessage): boolean {
    const name = event.event.toLowerCase();
    if (name !== "window" && !name.startsWith("window")) return false;
    let title: string | null = null;
    if (typeof event.detail === "string") {
      title = event.detail.trim();
    } else if (isRecord(event.detail)) {
      for (const key of ["title", "label", "name"]) {
        const value = event.detail[key];
        if (typeof value === "string" && value.trim().length > 0) {
          title = value.trim();
          break;
        }
      }
    }
    if (title === null || title.length === 0) return false;
    this.titleEvent = { package: event.package, title: title.slice(0, 256) };
    return true;
  }

  describe(): EyeTreeDescription {
    const tree = this.tree;
    if (tree === null) {
      throw new BridgeError("no_snapshot", "no snapshot has been materialized yet");
    }
    let truncated = tree.truncated;
    let title: string | null =
      this.titleEvent !== null && this.titleEvent.package === tree.package ? this.titleEvent.title : null;
    if (title === null) {
      for (const ref of tree.order) {
        const node = tree.nodes.get(ref);
        if (node !== undefined && node.role.toLowerCase() === "window" && node.label !== undefined && node.label.trim().length > 0) {
          title = node.label.trim().slice(0, 256);
          break;
        }
      }
    }

    const assignedFocusedRef =
      this.focusOverride !== null
        ? this.focusOverride.ref !== null && tree.nodes.has(this.focusOverride.ref)
          ? this.focusOverride.ref
          : null
        : this.focusFlagRef !== null && tree.nodes.has(this.focusFlagRef)
          ? this.focusFlagRef
          : null;
    let focused: EyeNodeSummary | null = null;
    if (assignedFocusedRef !== null) {
      const focusedNode = tree.nodes.get(assignedFocusedRef);
      if (focusedNode !== undefined) {
        const summarized = summarizeNode(focusedNode);
        focused = summarized.summary;
        truncated = truncated || summarized.truncated;
      }
    }

    const visibleText: string[] = [];
    const seenText = new Set<string>();
    let visibleLimitHit = false;
    for (const ref of tree.order) {
      const node = tree.nodes.get(ref);
      if (node === undefined) continue;
      if (!isVisibleNode(node, tree.screen)) continue;
      for (const candidate of [node.text, node.label]) {
        if (candidate === undefined) continue;
        const trimmed = candidate.trim();
        if (trimmed.length === 0 || seenText.has(trimmed)) continue;
        seenText.add(trimmed);
        if (visibleText.length >= EYE_STATE_MAX_VISIBLE_TEXT) {
          visibleLimitHit = true;
          break;
        }
        const clipped = clipText(trimmed, EYE_STATE_MAX_LABEL_CHARS);
        if (clipped.truncated) truncated = true;
        visibleText.push(clipped.value);
      }
      if (visibleLimitHit) break;
    }
    if (visibleLimitHit) truncated = true;

    const interactive: EyeNodeSummary[] = [];
    let interactiveLimitHit = false;
    for (const ref of tree.order) {
      const node = tree.nodes.get(ref);
      if (node === undefined || !node.interactive) continue;
      if (interactive.length >= EYE_STATE_MAX_INTERACTIVE) {
        interactiveLimitHit = true;
        break;
      }
      const summarized = summarizeNode(node);
      interactive.push(summarized.summary);
      truncated = truncated || summarized.truncated;
    }
    if (interactiveLimitHit) truncated = true;

    return {
      package: tree.package,
      title,
      screen: { width: tree.screen.width, height: tree.screen.height },
      focused,
      visibleText,
      interactive,
      nodeCount: tree.nodes.size,
      truncated,
    };
  }

  /**
   * Resolve a stable Eye ref (preferred) or a current wire ref to the wire ref
   * validated and sent by the bridge session.
   */
  resolveRef(ref: string): string {
    const tree = this.tree;
    if (tree === null) {
      throw new BridgeError("no_snapshot", "no snapshot is available for ref resolution");
    }
    const stableNode = tree.nodes.get(ref);
    if (stableNode !== undefined) return stableNode.phoneRef;
    if (tree.wireToStable.has(ref)) return ref;
    throw new BridgeError(
      "stale_ref",
      `ref "${ref}" is not in the current Eye state (node count ${tree.nodes.size})`,
      {
        reason: "stale_eye_ref",
        hint: "Call eye_state to get current stable refs, then retry eye_act.",
        details: { ref, stableRefCount: tree.nodes.size },
      },
    );
  }
}
