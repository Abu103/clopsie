import { VisionError } from "./errors.js";
import type { EnrichedKeyframe } from "./enrichment.js";
import { collapseWhitespace, formatClock, truncateText } from "./text.js";
import type { A11yEvent, TranscriptSegment } from "./types.js";

export type VisionEventKind = "visual" | "speech" | "action" | "mixed";

export interface VisionEvent {
  id: string;
  startMs: number;
  endMs: number;
  kind: VisionEventKind;
  keyframeIds: string[];
  captions: string[];
  caption: string;
  speech: TranscriptSegment[];
  a11y: A11yEvent[];
  ocrText: string;
  packageName?: string;
  appLabel?: string;
  /** Combined raw text used by the event graph (OCR, captions, speech, a11y text). */
  text: string;
}

export interface SegmentEpisodesOptions {
  /** Adjacent seeds within this gap merge into one episode. Default 1500 ms. */
  mergeGapMs?: number;
  maxCaptionChars?: number;
}

export interface SegmentEpisodesInput {
  keyframes: readonly EnrichedKeyframe[];
  speech?: readonly TranscriptSegment[];
  a11y?: readonly A11yEvent[];
}

function describeA11y(events: readonly A11yEvent[]): string {
  for (const event of events) {
    if (event.text !== undefined && event.text.trim().length > 0) return collapseWhitespace(event.text);
  }
  for (const event of events) {
    if (event.kind === "click") {
      const detail = event.detail;
      const x = detail?.x;
      const y = detail?.y;
      if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
        return `Click at (${Math.round(x)}, ${Math.round(y)})`;
      }
      return "Click";
    }
    if (event.kind === "snapshot" || event.kind === "snapshot.diff") return "Screen content changed";
    if (event.kind.trim().length > 0) return truncateText(event.kind, 80);
  }
  return "UI event";
}

interface Seed {
  startMs: number;
  endMs: number;
  order: number;
  index: number;
  type: "visual" | "action" | "speech";
  keyframe?: EnrichedKeyframe;
  speech?: TranscriptSegment;
  a11y?: A11yEvent;
  packageName?: string;
  appLabel?: string;
}

interface EpisodeDraft {
  startMs: number;
  endMs: number;
  keyframes: EnrichedKeyframe[];
  speech: TranscriptSegment[];
  a11y: A11yEvent[];
  packageName?: string;
  appLabel?: string;
}

function eventFromDraft(draft: EpisodeDraft, index: number, maxCaptionChars: number): VisionEvent {
  const keyframes = [...draft.keyframes].sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id));
  const speech = [...draft.speech].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const a11y = [...draft.a11y].sort((a, b) => a.tMs - b.tMs);
  const keyframeIds: string[] = [];
  for (const keyframe of keyframes) {
    if (!keyframeIds.includes(keyframe.id)) keyframeIds.push(keyframe.id);
  }
  const captions: string[] = [];
  for (const keyframe of keyframes) {
    const caption = collapseWhitespace(keyframe.caption);
    if (caption.length > 0 && !captions.includes(caption)) captions.push(caption);
  }
  const ocrParts: string[] = [];
  for (const keyframe of keyframes) {
    const ocr = collapseWhitespace(keyframe.ocrText);
    if (ocr.length > 0 && !ocrParts.includes(ocr)) ocrParts.push(ocr);
  }
  const ocrText = truncateText(ocrParts.join(" | "), 4_000);
  const hasVisual = keyframes.length > 0;
  const hasSpeech = speech.length > 0;
  const kind: VisionEventKind = hasVisual && hasSpeech ? "mixed" : hasVisual ? "visual" : hasSpeech ? "speech" : "action";
  let caption: string;
  if (captions.length > 0) {
    caption = truncateText(captions.join(" / "), maxCaptionChars);
  } else if (hasSpeech) {
    caption = truncateText(speech.map((segment) => segment.text).join(" / "), maxCaptionChars);
  } else if (a11y.length > 0) {
    caption = truncateText(describeA11y(a11y), maxCaptionChars);
  } else {
    caption = `Event at ${formatClock(draft.startMs)}`;
  }
  const textParts: string[] = [];
  if (ocrText.length > 0) textParts.push(ocrText);
  for (const value of captions) textParts.push(value);
  for (const segment of speech) textParts.push(segment.text);
  for (const event of a11y) {
    if (event.text !== undefined) textParts.push(event.text);
  }
  const combinedText = truncateText(textParts.join(" "), 4_000);
  const event: VisionEvent = {
    id: `ev_${String(index + 1).padStart(3, "0")}`,
    startMs: draft.startMs,
    endMs: draft.endMs,
    kind,
    keyframeIds,
    captions,
    caption,
    speech,
    a11y,
    ocrText,
    text: combinedText,
  };
  if (draft.packageName !== undefined) event.packageName = draft.packageName;
  if (draft.appLabel !== undefined) event.appLabel = draft.appLabel;
  return event;
}

/** Group keyframes, speech, and accessibility events into chronological episodes. */
export function segmentEpisodes(
  input: SegmentEpisodesInput,
  options: SegmentEpisodesOptions = {},
): VisionEvent[] {
  const mergeGapMs = options.mergeGapMs ?? 1_500;
  const maxCaptionChars = options.maxCaptionChars ?? 240;
  if (!Number.isFinite(mergeGapMs) || mergeGapMs < 0) {
    throw new VisionError("invalid_argument", "mergeGapMs must be a non-negative finite number");
  }
  if (!Number.isInteger(maxCaptionChars) || maxCaptionChars < 16 || maxCaptionChars > 2_000) {
    throw new VisionError("invalid_argument", "maxCaptionChars must be an integer between 16 and 2000");
  }
  const seeds: Seed[] = [];
  const keyframes = [...input.keyframes].sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id));
  keyframes.forEach((keyframe, index) => {
    const seed: Seed = {
      startMs: keyframe.tMs,
      endMs: keyframe.tMs,
      order: 0,
      index,
      type: "visual",
      keyframe,
    };
    if (keyframe.packageName !== undefined) seed.packageName = keyframe.packageName;
    if (keyframe.appLabel !== undefined) seed.appLabel = keyframe.appLabel;
    seeds.push(seed);
  });
  const a11yEvents = [...(input.a11y ?? [])].sort((a, b) => a.tMs - b.tMs);
  a11yEvents.forEach((event, index) => {
    const seed: Seed = {
      startMs: event.tMs,
      endMs: event.tMs,
      order: 1,
      index,
      type: "action",
      a11y: event,
    };
    if (event.packageName !== undefined) seed.packageName = event.packageName;
    if (event.appLabel !== undefined) seed.appLabel = event.appLabel;
    seeds.push(seed);
  });
  const speech = [...(input.speech ?? [])].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  speech.forEach((segment, index) => {
    seeds.push({
      startMs: segment.startMs,
      endMs: Math.max(segment.endMs, segment.startMs),
      order: 2,
      index,
      type: "speech",
      speech: segment,
    });
  });
  seeds.sort((a, b) => a.startMs - b.startMs || a.order - b.order || a.index - b.index);

  const drafts: EpisodeDraft[] = [];
  for (const seed of seeds) {
    const current = drafts.length > 0 ? drafts[drafts.length - 1] : undefined;
    const packageConflict =
      current !== undefined &&
      current.packageName !== undefined &&
      seed.packageName !== undefined &&
      current.packageName !== seed.packageName;
    if (current !== undefined && !packageConflict && seed.startMs - current.endMs <= mergeGapMs) {
      current.endMs = Math.max(current.endMs, seed.endMs);
      if (seed.keyframe !== undefined) current.keyframes.push(seed.keyframe);
      if (seed.speech !== undefined) current.speech.push(seed.speech);
      if (seed.a11y !== undefined) current.a11y.push(seed.a11y);
      if (current.packageName === undefined && seed.packageName !== undefined) current.packageName = seed.packageName;
      if (current.appLabel === undefined && seed.appLabel !== undefined) current.appLabel = seed.appLabel;
    } else {
      const draft: EpisodeDraft = {
        startMs: seed.startMs,
        endMs: seed.endMs,
        keyframes: seed.keyframe === undefined ? [] : [seed.keyframe],
        speech: seed.speech === undefined ? [] : [seed.speech],
        a11y: seed.a11y === undefined ? [] : [seed.a11y],
      };
      if (seed.packageName !== undefined) draft.packageName = seed.packageName;
      if (seed.appLabel !== undefined) draft.appLabel = seed.appLabel;
      drafts.push(draft);
    }
  }
  return drafts.map((draft, index) => eventFromDraft(draft, index, maxCaptionChars));
}
