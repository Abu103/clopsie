import { createHash } from "node:crypto";
import { VisionError } from "./errors.js";
import type { EnrichedKeyframe } from "./enrichment.js";
import type { EventEdgeKind, EventGraph } from "./graph.js";
import type { VisionEvent } from "./episodes.js";
import { encodeJpeg, hammingDistanceHex, histogramDistance, resizeImageMaxSide } from "./image.js";
import {
  DEFAULT_DETAIL_RESERVE_RATIO,
  DEFAULT_THUMBNAIL_COST_UNITS,
  DEFAULT_TOTAL_BUDGET_UNITS,
  MAX_THUMBNAILS,
  MIN_THUMBNAILS,
  THUMBNAIL_SIZE_PX,
} from "./limits.js";
import { collapseWhitespace, estimateTextUnits, normalizeComparableText, textSimilarity, truncateText } from "./text.js";
import type { VisualFrame } from "./types.js";

export interface TimelineEntry {
  id: string;
  index: number;
  startMs: number;
  endMs: number;
  kind: VisionEvent["kind"];
  caption: string;
  speechText: string;
  ocrSummary: string;
  packageName?: string;
  keyframeIds: string[];
  incoming: EventEdgeKind[];
  outgoing: EventEdgeKind[];
  thumbnailKeyframeIds: string[];
}

export interface BudgetThumbnail {
  keyframeId: string;
  eventId?: string;
  tMs: number;
  width: number;
  height: number;
  mimeType: "image/jpeg";
  data: Uint8Array;
  bytes: number;
  sha256: string;
  relevance: number;
  selectionScore: number;
  selectionRank: number;
}

export interface DetailBudget {
  totalUnits: number;
  reservedUnits: number;
  spendableUnits: number;
  timelineUnits: number;
  thumbnailUnits: number;
  usedUnits: number;
  remainingSpendableUnits: number;
  detailReserveRatio: number;
}

export interface BudgetPackOptions {
  selection?: "mmr" | "dpp";
  minThumbnails?: number;
  maxThumbnails?: number;
  thumbnailCount?: number;
  thumbnailMaxPx?: number;
  thumbnailQuality?: number;
  thumbnailCostUnits?: number;
  totalUnits?: number;
  detailReserveRatio?: number;
  maxTimelineEntries?: number;
  maxCaptionChars?: number;
  maxSpeechChars?: number;
  maxOcrChars?: number;
  mmrLambda?: number;
  dppSigma?: number;
}

export interface BudgetPackInput {
  graph: EventGraph;
  keyframes: readonly EnrichedKeyframe[];
  framesById: ReadonlyMap<string, VisualFrame>;
  /** Frames evicted by rolling retention before analysis; noted in the pack. */
  evictedFrames?: number;
  /** Subset of `evictedFrames` evicted by the retained-bytes budget; drives the note wording. */
  evictedFramesByBytes?: number;
}

export interface BudgetPack {
  selection: "mmr" | "dpp";
  timeline: TimelineEntry[];
  thumbnails: BudgetThumbnail[];
  eventsTotal: number;
  keyframesTotal: number;
  omittedEvents: number;
  detailBudget: DetailBudget;
  notes: string[];
}

export interface ResolvedPackerOptions {
  selection: "mmr" | "dpp";
  minThumbnails: number;
  maxThumbnails: number;
  thumbnailCount?: number;
  thumbnailMaxPx: number;
  thumbnailQuality: number;
  thumbnailCostUnits: number;
  totalUnits: number;
  detailReserveRatio: number;
  maxTimelineEntries: number;
  maxCaptionChars: number;
  maxSpeechChars: number;
  maxOcrChars: number;
  mmrLambda: number;
  dppSigma: number;
}

function invalid(message: string): VisionError {
  return new VisionError("invalid_argument", message);
}

function requireFinite(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw invalid(`${name} must be a finite number`);
  return value;
}

function requireInteger(value: number, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function resolvePackerOptions(options: BudgetPackOptions = {}): ResolvedPackerOptions {
  const selection = options.selection ?? "mmr";
  if (selection !== "mmr" && selection !== "dpp") throw invalid('selection must be "mmr" or "dpp"');
  const minThumbnails = requireInteger(options.minThumbnails ?? MIN_THUMBNAILS, "minThumbnails", 1, MAX_THUMBNAILS);
  const maxThumbnails = requireInteger(options.maxThumbnails ?? MAX_THUMBNAILS, "maxThumbnails", 1, MAX_THUMBNAILS);
  if (minThumbnails > maxThumbnails) throw invalid("minThumbnails must not exceed maxThumbnails");
  let thumbnailCount: number | undefined;
  if (options.thumbnailCount !== undefined) {
    thumbnailCount = requireInteger(options.thumbnailCount, "thumbnailCount", minThumbnails, maxThumbnails);
  }
  const thumbnailMaxPx = requireInteger(options.thumbnailMaxPx ?? THUMBNAIL_SIZE_PX, "thumbnailMaxPx", 16, 2_048);
  const thumbnailQuality = requireInteger(options.thumbnailQuality ?? 80, "thumbnailQuality", 1, 100);
  const thumbnailCostUnits = requireFinite(
    options.thumbnailCostUnits ?? DEFAULT_THUMBNAIL_COST_UNITS,
    "thumbnailCostUnits",
  );
  if (thumbnailCostUnits < 0) throw invalid("thumbnailCostUnits must be >= 0");
  const totalUnits = requireFinite(options.totalUnits ?? DEFAULT_TOTAL_BUDGET_UNITS, "totalUnits");
  if (totalUnits <= 0) throw invalid("totalUnits must be > 0");
  const detailReserveRatio = requireFinite(
    options.detailReserveRatio ?? DEFAULT_DETAIL_RESERVE_RATIO,
    "detailReserveRatio",
  );
  if (detailReserveRatio < 0 || detailReserveRatio >= 1) throw invalid("detailReserveRatio must be in [0, 1)");
  const maxTimelineEntries = requireInteger(options.maxTimelineEntries ?? 24, "maxTimelineEntries", 1, 500);
  const maxCaptionChars = requireInteger(options.maxCaptionChars ?? 160, "maxCaptionChars", 16, 1_000);
  const maxSpeechChars = requireInteger(options.maxSpeechChars ?? 240, "maxSpeechChars", 16, 2_000);
  const maxOcrChars = requireInteger(options.maxOcrChars ?? 120, "maxOcrChars", 16, 2_000);
  const mmrLambda = requireFinite(options.mmrLambda ?? 0.7, "mmrLambda");
  if (mmrLambda < 0 || mmrLambda > 1) throw invalid("mmrLambda must be between 0 and 1");
  const dppSigma = requireFinite(options.dppSigma ?? 0.4, "dppSigma");
  if (dppSigma <= 0) throw invalid("dppSigma must be > 0");
  const resolved: ResolvedPackerOptions = {
    selection,
    minThumbnails,
    maxThumbnails,
    thumbnailMaxPx,
    thumbnailQuality,
    thumbnailCostUnits,
    totalUnits,
    detailReserveRatio,
    maxTimelineEntries,
    maxCaptionChars,
    maxSpeechChars,
    maxOcrChars,
    mmrLambda,
    dppSigma,
  };
  if (thumbnailCount !== undefined) resolved.thumbnailCount = thumbnailCount;
  return resolved;
}

interface Candidate {
  keyframe: EnrichedKeyframe;
  frame: VisualFrame;
  eventId?: string;
  event?: VisionEvent;
  relevance: number;
  text: string;
}

const REASON_WEIGHTS: Record<string, number> = {
  first: 0.7,
  key_moment: 0.8,
  visual_change: 0.6,
  ocr_diff: 0.85,
  a11y_event: 0.95,
  periodic_anchor: 0.25,
};

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Honest eviction provenance for the pack note: name the limit that caused each
 * eviction. `byBytes` of `total` evictions came from the retained-bytes budget;
 * the rest came from the frame-count cap. Eviction only happens in rolling
 * mode, so "evicted" already implies rolling retention.
 */
function retentionNote(total: number, byBytes: number): string {
  const safeByBytes = Math.max(0, Math.min(byBytes, total));
  const byCount = total - safeByBytes;
  const frameWord = total === 1 ? "frame" : "frames";
  const tail = "the timeline covers only the frames still buffered.";
  if (safeByBytes > 0 && byCount > 0) {
    return `${total} early ${frameWord} evicted (${safeByBytes} by the retained-bytes budget, ${byCount} by frame count); ${tail}`;
  }
  if (safeByBytes > 0) {
    return `${total} early ${frameWord} evicted by the retained-bytes budget; ${tail}`;
  }
  return `${total} early ${frameWord} evicted by frame count; ${tail}`;
}

function buildCandidates(input: BudgetPackInput): Candidate[] {
  const eventByKeyframe = new Map<string, VisionEvent>();
  const degree = new Map<string, number>();
  for (const node of input.graph.nodes) {
    for (const keyframeId of node.keyframeIds) {
      if (!eventByKeyframe.has(keyframeId)) eventByKeyframe.set(keyframeId, node);
    }
  }
  for (const edge of input.graph.edges) {
    degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
    degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  for (const keyframe of [...input.keyframes].sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id))) {
    if (seen.has(keyframe.id)) continue;
    seen.add(keyframe.id);
    const frame = input.framesById.get(keyframe.frameId);
    if (frame === undefined) {
      throw invalid(`Keyframe ${keyframe.id} references missing frame ${keyframe.frameId}`);
    }
    const event = eventByKeyframe.get(keyframe.id);
    const reasonScore = keyframe.reasons.reduce((max, reason) => Math.max(max, REASON_WEIGHTS[reason] ?? 0), 0);
    const speechLength = event === undefined ? 0 : event.speech.reduce((sum, segment) => sum + segment.text.length, 0);
    const textScore = clamp01((keyframe.caption.length + keyframe.ocrText.length + speechLength) / 300);
    const edgeScore = event === undefined ? 0 : clamp01((degree.get(event.id) ?? 0) / 6);
    const relevance = round6(clamp01(0.65 * reasonScore + 0.25 * textScore + 0.1 * edgeScore));
    const candidate: Candidate = {
      keyframe,
      frame,
      relevance,
      text: collapseWhitespace(`${keyframe.ocrText} ${keyframe.caption}`),
    };
    if (event !== undefined) {
      candidate.eventId = event.id;
      candidate.event = event;
    }
    candidates.push(candidate);
  }
  return candidates;
}

function candidateSimilarity(a: Candidate, b: Candidate): number {
  const dHashDistance = hammingDistanceHex(a.keyframe.fingerprint.dHash, b.keyframe.fingerprint.dHash) / 64;
  const histDistance = histogramDistance(a.keyframe.fingerprint.histogram, b.keyframe.fingerprint.histogram);
  const visualSimilarity = clamp01(1 - 0.5 * dHashDistance - 0.5 * histDistance);
  const aText = normalizeComparableText(a.text);
  const bText = normalizeComparableText(b.text);
  const textSim = aText.length > 0 && bText.length > 0 ? textSimilarity(a.text, b.text) : 0;
  return clamp01(0.5 * visualSimilarity + 0.5 * textSim);
}

function betterPick(
  a: { score: number; candidate: Candidate },
  b: { score: number; candidate: Candidate },
): boolean {
  if (a.score !== b.score) return a.score > b.score;
  if (a.candidate.relevance !== b.candidate.relevance) return a.candidate.relevance > b.candidate.relevance;
  if (a.candidate.keyframe.tMs !== b.candidate.keyframe.tMs) return a.candidate.keyframe.tMs < b.candidate.keyframe.tMs;
  return a.candidate.keyframe.id.localeCompare(b.candidate.keyframe.id) < 0;
}

function selectMmr(
  candidates: Candidate[],
  count: number,
  lambda: number,
): Array<{ candidate: Candidate; score: number }> {
  const remaining = [...candidates];
  const selected: Array<{ candidate: Candidate; score: number }> = [];
  while (selected.length < count && remaining.length > 0) {
    let bestIndex = 0;
    let bestPick: { score: number; candidate: Candidate } | null = null;
    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i];
      let score: number;
      if (selected.length === 0) {
        score = candidate.relevance;
      } else {
        let maxSimilarity = 0;
        for (const item of selected) {
          const similarity = candidateSimilarity(candidate, item.candidate);
          if (similarity > maxSimilarity) maxSimilarity = similarity;
        }
        score = lambda * candidate.relevance - (1 - lambda) * maxSimilarity;
      }
      const pick = { score, candidate };
      if (bestPick === null || betterPick(pick, bestPick)) {
        bestPick = pick;
        bestIndex = i;
      }
    }
    if (bestPick === null) break;
    selected.push({ candidate: bestPick.candidate, score: round6(bestPick.score) });
    remaining.splice(bestIndex, 1);
  }
  return selected;
}

function solveLinear(matrix: number[][], vector: number[]): number[] {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-12) return new Array<number>(n).fill(0);
    if (pivot !== col) {
      const tmp = a[col];
      a[col] = a[pivot];
      a[pivot] = tmp;
    }
    const divisor = a[col][col];
    for (let row = col + 1; row < n; row += 1) {
      const factor = a[row][col] / divisor;
      if (factor === 0) continue;
      for (let k = col; k <= n; k += 1) a[row][k] -= factor * a[col][k];
    }
  }
  const result = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let sum = a[row][n];
    for (let col = row + 1; col < n; col += 1) sum -= a[row][col] * result[col];
    result[row] = sum / a[row][row];
  }
  return result;
}

function selectDpp(
  candidates: Candidate[],
  count: number,
  sigma: number,
): Array<{ candidate: Candidate; score: number }> {
  const remaining = [...candidates];
  const selected: Array<{ candidate: Candidate; score: number }> = [];
  const kernel = (a: Candidate, b: Candidate): number => {
    if (a === b) return 1;
    const distance = 1 - candidateSimilarity(a, b);
    return Math.exp(-(distance * distance) / (2 * sigma * sigma));
  };
  const entry = (a: Candidate, b: Candidate): number => a.relevance * b.relevance * kernel(a, b);
  while (selected.length < count && remaining.length > 0) {
    let bestIndex = 0;
    let bestPick: { score: number; candidate: Candidate } | null = null;
    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i];
      const diag = candidate.relevance * candidate.relevance;
      let conditional: number;
      if (selected.length === 0) {
        conditional = diag;
      } else {
        const k = selected.length;
        const matrix: number[][] = [];
        for (let r = 0; r < k; r += 1) {
          const row: number[] = [];
          for (let c = 0; c < k; c += 1) {
            row.push(entry(selected[r].candidate, selected[c].candidate) + (r === c ? 1e-9 : 0));
          }
          matrix.push(row);
        }
        const vector: number[] = [];
        for (let r = 0; r < k; r += 1) vector.push(entry(candidate, selected[r].candidate));
        const solution = solveLinear(matrix, vector);
        let explained = 0;
        for (let r = 0; r < k; r += 1) explained += vector[r] * solution[r];
        conditional = diag - explained;
      }
      if (!Number.isFinite(conditional) || conditional < 0) conditional = 0;
      const pick = { score: round6(Math.sqrt(conditional)), candidate };
      if (bestPick === null || betterPick(pick, bestPick)) {
        bestPick = pick;
        bestIndex = i;
      }
    }
    if (bestPick === null) break;
    selected.push({ candidate: bestPick.candidate, score: bestPick.score });
    remaining.splice(bestIndex, 1);
  }
  return selected;
}

interface TimelineLimits {
  captionChars: number;
  speechChars: number;
  ocrChars: number;
}

function makeTimelineEntry(
  event: VisionEvent,
  index: number,
  graph: EventGraph,
  limits: TimelineLimits,
): TimelineEntry {
  const incoming: EventEdgeKind[] = [];
  const outgoing: EventEdgeKind[] = [];
  for (const edge of graph.edges) {
    if (edge.to === event.id && !incoming.includes(edge.kind)) incoming.push(edge.kind);
    if (edge.from === event.id && !outgoing.includes(edge.kind)) outgoing.push(edge.kind);
  }
  const speechText = truncateText(
    event.speech.map((segment) => segment.text).join(" / "),
    limits.speechChars,
  );
  const entry: TimelineEntry = {
    id: event.id,
    index,
    startMs: event.startMs,
    endMs: event.endMs,
    kind: event.kind,
    caption: truncateText(event.caption, limits.captionChars),
    speechText: limits.speechChars > 0 ? speechText : "",
    ocrSummary: limits.ocrChars > 0 ? truncateText(event.ocrText, limits.ocrChars) : "",
    keyframeIds: [...event.keyframeIds],
    incoming,
    outgoing,
    thumbnailKeyframeIds: [],
  };
  if (event.packageName !== undefined) entry.packageName = event.packageName;
  return entry;
}

function timelineEntryUnits(entry: TimelineEntry): number {
  return (
    16 +
    estimateTextUnits(entry.caption) +
    estimateTextUnits(entry.speechText) +
    estimateTextUnits(entry.ocrSummary) +
    (entry.packageName === undefined ? 0 : estimateTextUnits(entry.packageName))
  );
}

/**
 * Pack a timeline plus 3-6 thumbnails at 768 px (or the available keyframe
 * count when fewer exist) chosen by MMR or DPP. A share of totalUnits is
 * reserved for follow-up detail and never spent here.
 */
export function packBudget(input: BudgetPackInput, options: BudgetPackOptions = {}): BudgetPack {
  const opts = resolvePackerOptions(options);
  const notes: string[] = [];
  const evictedFrames = input.evictedFrames ?? 0;
  if (evictedFrames > 0) {
    notes.push(retentionNote(evictedFrames, input.evictedFramesByBytes ?? 0));
  }
  const candidates = buildCandidates(input);
  const events = [...input.graph.nodes].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  const totalUnits = opts.totalUnits;
  const reservedUnits = Math.floor(totalUnits * opts.detailReserveRatio);
  const spendableUnits = totalUnits - reservedUnits;
  if (spendableUnits <= 0) {
    throw new VisionError("limit_exceeded", "Budget leaves no spendable units after the detail reserve");
  }
  const minTarget = Math.min(candidates.length, opts.minThumbnails);
  const requestedTarget = Math.min(candidates.length, opts.thumbnailCount ?? opts.maxThumbnails);
  let target = requestedTarget;
  while (target > minTarget && target * opts.thumbnailCostUnits > spendableUnits * 0.6) {
    target -= 1;
  }
  if (target * opts.thumbnailCostUnits > spendableUnits) {
    throw new VisionError(
      "limit_exceeded",
      `Budget ${totalUnits} units cannot fit ${target} thumbnails at ${opts.thumbnailCostUnits} units each plus the ${reservedUnits} unit detail reserve`,
      { hint: "Raise totalUnits, lower thumbnailCostUnits, or lower detailReserveRatio." },
    );
  }
  if (target < requestedTarget) {
    notes.push(`Thumbnail count reduced from ${requestedTarget} to ${target} to fit the budget.`);
  }
  if (candidates.length < opts.minThumbnails) {
    notes.push(
      `Only ${candidates.length} keyframes available; returning ${candidates.length} thumbnails instead of at least ${opts.minThumbnails}.`,
    );
  }
  const thumbnailUnits = target * opts.thumbnailCostUnits;
  const remainingForTimeline = Math.max(0, spendableUnits - thumbnailUnits);

  const selection =
    opts.selection === "mmr"
      ? selectMmr(candidates, target, opts.mmrLambda)
      : selectDpp(candidates, target, opts.dppSigma);

  const thumbnails: BudgetThumbnail[] = [];
  for (let rank = 0; rank < selection.length; rank += 1) {
    const { candidate, score } = selection[rank];
    const resized = resizeImageMaxSide(
      { width: candidate.frame.width, height: candidate.frame.height, data: candidate.frame.rgba },
      opts.thumbnailMaxPx,
    );
    const bytes = encodeJpeg(resized, opts.thumbnailQuality);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const thumbnail: BudgetThumbnail = {
      keyframeId: candidate.keyframe.id,
      tMs: candidate.keyframe.tMs,
      width: resized.width,
      height: resized.height,
      mimeType: "image/jpeg",
      data: bytes,
      bytes: bytes.byteLength,
      sha256,
      relevance: candidate.relevance,
      selectionScore: score,
      selectionRank: rank,
    };
    if (candidate.eventId !== undefined) thumbnail.eventId = candidate.eventId;
    thumbnails.push(thumbnail);
  }
  thumbnails.sort((a, b) => a.tMs - b.tMs || a.keyframeId.localeCompare(b.keyframeId));

  const selectedByEvent = new Map<string, string[]>();
  for (const thumbnail of thumbnails) {
    if (thumbnail.eventId === undefined) continue;
    const existing = selectedByEvent.get(thumbnail.eventId) ?? [];
    existing.push(thumbnail.keyframeId);
    selectedByEvent.set(thumbnail.eventId, existing);
  }

  const fullLimits: TimelineLimits = {
    captionChars: opts.maxCaptionChars,
    speechChars: opts.maxSpeechChars,
    ocrChars: opts.maxOcrChars,
  };
  const minimalLimits: TimelineLimits = {
    captionChars: Math.min(opts.maxCaptionChars, 60),
    speechChars: 0,
    ocrChars: 0,
  };
  const timeline: TimelineEntry[] = [];
  let timelineUnits = 0;
  for (let i = 0; i < events.length; i += 1) {
    if (timeline.length >= opts.maxTimelineEntries) break;
    const event = events[i];
    let entry = makeTimelineEntry(event, i, input.graph, fullLimits);
    let cost = timelineEntryUnits(entry);
    if (timelineUnits + cost > remainingForTimeline) {
      entry = makeTimelineEntry(event, i, input.graph, minimalLimits);
      cost = timelineEntryUnits(entry);
      if (timelineUnits + cost > remainingForTimeline) break;
    }
    const eventThumbs = selectedByEvent.get(event.id);
    if (eventThumbs !== undefined) entry.thumbnailKeyframeIds = eventThumbs;
    timeline.push(entry);
    timelineUnits += cost;
  }
  const omittedEvents = events.length - timeline.length;
  if (omittedEvents > 0) {
    notes.push(`Timeline budget omitted ${omittedEvents} event${omittedEvents === 1 ? "" : "s"}.`);
  }
  const usedUnits = timelineUnits + thumbnailUnits;
  const detailBudget: DetailBudget = {
    totalUnits,
    reservedUnits,
    spendableUnits,
    timelineUnits,
    thumbnailUnits,
    usedUnits,
    remainingSpendableUnits: spendableUnits - usedUnits,
    detailReserveRatio: opts.detailReserveRatio,
  };
  return {
    selection: opts.selection,
    timeline,
    thumbnails,
    eventsTotal: events.length,
    keyframesTotal: input.keyframes.length,
    omittedEvents,
    detailBudget,
    notes,
  };
}

/** Produce a compact text timeline for an agent, with one line per event. */
export function formatTimelineEntryLine(entry: TimelineEntry): string {
  const clock = `${String(Math.floor(entry.startMs / 60_000)).padStart(2, "0")}:${String(
    Math.floor((entry.startMs % 60_000) / 1000),
  ).padStart(2, "0")}.${String(Math.round(entry.startMs % 1000)).padStart(3, "0")}`;
  const text = entry.caption || entry.speechText || entry.ocrSummary;
  const suffix = entry.thumbnailKeyframeIds.length > 0 ? ` [thumb ${entry.thumbnailKeyframeIds.join(",")}]` : "";
  return `${clock} ${entry.id} [${entry.kind}] ${text}${suffix}`;
}
