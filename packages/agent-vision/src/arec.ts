import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { VisionError } from "./errors.js";
import { decodeJpeg } from "./image.js";
import {
  MAX_A11Y_EVENTS,
  MAX_AREC_BYTES,
  MAX_FRAME_BYTES,
  MAX_FRAME_DIMENSION,
  MAX_FRAME_PIXELS,
  MAX_FRAMES,
  MAX_SIDECAR_BYTES,
  MAX_TEXT_CHARS,
  MAX_TOTAL_FRAME_BYTES,
  MAX_TRANSCRIPT_SEGMENTS,
} from "./limits.js";
import { collapseWhitespace, isPlainObject, truncateText } from "./text.js";
import type {
  A11yEvent,
  IngestData,
  IngestMetadata,
  TranscriptGap,
  TranscriptSegment,
  TranscriptWord,
  VisualFrame,
} from "./types.js";

export interface ArecMoment {
  tMs: number;
  frameAtMs: number;
  caption?: string;
  frameUrl?: string;
  x?: number;
  y?: number;
  source?: string;
}

export interface ArecClick {
  timeMs: number;
  x: number;
  y: number;
  button?: number;
}

export interface ArecDocument {
  specVersion: string;
  profile: string;
  title?: string;
  metadata: Record<string, string>;
  sections: Record<string, string>;
  keyMoments: ArecMoment[];
  clicks: ArecClick[];
  captureGaps: string[];
  transcriptFromSection: TranscriptSegment[];
  links: {
    transcript?: string;
    sidecar?: string;
    metadata?: string;
    status?: string;
  };
}

export interface IngestArecOptions {
  maxBundleBytes?: number;
  maxSidecarBytes?: number;
  maxFrameBytes?: number;
  maxTotalFrameBytes?: number;
  maxFrames?: number;
  maxPixels?: number;
}

const MAX_TIMESTAMP_MS = 7 * 24 * 60 * 60 * 1000;

function requireTimestamp(value: unknown, label: string, max = MAX_TIMESTAMP_MS): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) {
    throw new VisionError("invalid_bundle", `${label} must be a non-negative finite millisecond value`);
  }
  return value;
}

export function parseDurationMs(value: string): number | undefined {
  const msMatch = /(\d+(?:\.\d+)?)\s*ms\b/i.exec(value);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    return Number.isFinite(ms) && ms >= 0 && ms <= MAX_TIMESTAMP_MS ? Math.round(ms) : undefined;
  }
  const clockMatch = /(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?/.exec(value);
  if (clockMatch) {
    const hours = Number(clockMatch[1]);
    const minutes = Number(clockMatch[2]);
    const seconds = Number(clockMatch[3]);
    const fraction = clockMatch[4] ?? "0";
    const millis = Number(fraction.padEnd(3, "0"));
    const total = ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
    return Number.isFinite(total) && total >= 0 && total <= MAX_TIMESTAMP_MS ? total : undefined;
  }
  const shortMatch = /(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/.exec(value);
  if (shortMatch) {
    const minutes = Number(shortMatch[1]);
    const seconds = Number(shortMatch[2]);
    const millis = Number((shortMatch[3] ?? "0").padEnd(3, "0"));
    const total = (minutes * 60 + seconds) * 1000 + millis;
    return Number.isFinite(total) && total >= 0 && total <= MAX_TIMESTAMP_MS ? total : undefined;
  }
  return undefined;
}

function extractLinks(value: string | undefined): string[] {
  if (value === undefined) return [];
  const links: string[] = [];
  const re = /\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(value)) !== null) {
    const target = match[1].trim();
    if (target.length > 0) links.push(target);
  }
  return links;
}

function fencedBlocks(body: string): string[] {
  const blocks: string[] = [];
  const re = /```[A-Za-z0-9_-]*[ \t]*\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) blocks.push(match[1]);
  return blocks;
}

function parseJsonBlocks<T>(body: string, section: string, expected: "array" | "any"): T | undefined {
  const blocks = fencedBlocks(body);
  for (const block of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block);
    } catch (error) {
      if (blocks.length === 1) {
        const message = error instanceof Error ? error.message : String(error);
        throw new VisionError("invalid_bundle", `Invalid JSON in "${section}" section: ${message}`);
      }
      continue;
    }
    if (expected === "array" && !Array.isArray(parsed)) continue;
    return parsed as T;
  }
  if (blocks.length > 0) {
    throw new VisionError("invalid_bundle", `Invalid JSON in "${section}" section`);
  }
  return undefined;
}

function stringField(value: unknown, label: string, maxChars = 1024): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new VisionError("invalid_bundle", `${label} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > maxChars) {
    throw new VisionError("invalid_bundle", `${label} exceeds ${maxChars} characters`);
  }
  return trimmed;
}

function numberField(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new VisionError("invalid_bundle", `${label} must be a finite number`);
  }
  return value;
}

function normalizeWords(raw: unknown, label: string): TranscriptWord[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new VisionError("invalid_bundle", `${label} must be an array`);
  if (raw.length > 5_000) throw new VisionError("too_many_items", `${label} has too many words`);
  const words: TranscriptWord[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) throw new VisionError("invalid_bundle", `${label}[${i}] must be an object`);
    const text = stringField(entry.text, `${label}[${i}].text`, MAX_TEXT_CHARS);
    if (text === undefined) throw new VisionError("invalid_bundle", `${label}[${i}].text is required`);
    const startRaw = entry.start_ms ?? entry.startMs ?? entry.start;
    const endRaw = entry.end_ms ?? entry.endMs ?? entry.end;
    const startMs = requireTimestamp(startRaw, `${label}[${i}].start_ms`);
    const endMs = requireTimestamp(endRaw, `${label}[${i}].end_ms`);
    const word: TranscriptWord = { text, startMs, endMs: Math.max(startMs, endMs) };
    const confidence = numberField(entry.confidence, `${label}[${i}].confidence`);
    if (confidence !== undefined) word.confidence = confidence;
    words.push(word);
  }
  return words;
}

export function normalizeTranscriptSegments(raw: unknown, label = "transcript"): {
  segments: TranscriptSegment[];
  gaps: TranscriptGap[];
} {
  let entries: unknown[];
  let gapEntries: unknown[] = [];
  if (Array.isArray(raw)) {
    entries = raw;
  } else if (isPlainObject(raw)) {
    entries = raw.segments === undefined ? [] : (raw.segments as unknown[]);
    if (!Array.isArray(entries)) throw new VisionError("invalid_bundle", `${label}.segments must be an array`);
    if (raw.gaps !== undefined) {
      if (!Array.isArray(raw.gaps)) throw new VisionError("invalid_bundle", `${label}.gaps must be an array`);
      gapEntries = raw.gaps;
    }
  } else if (raw === undefined) {
    entries = [];
  } else {
    throw new VisionError("invalid_bundle", `${label} must be an object or array`);
  }
  if (entries.length > MAX_TRANSCRIPT_SEGMENTS) {
    throw new VisionError("too_many_items", `${label} has more than ${MAX_TRANSCRIPT_SEGMENTS} segments`);
  }
  const segments: TranscriptSegment[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!isPlainObject(entry)) throw new VisionError("invalid_bundle", `${label}[${i}] must be an object`);
    const text = stringField(entry.text, `${label}[${i}].text`, MAX_TEXT_CHARS);
    if (text === undefined) continue;
    const startRaw = entry.start_ms ?? entry.startMs ?? entry.start;
    const endRaw = entry.end_ms ?? entry.endMs ?? entry.end;
    const startMs = requireTimestamp(startRaw, `${label}[${i}].start_ms`);
    const endRawNumber = requireTimestamp(endRaw, `${label}[${i}].end_ms`);
    if (endRawNumber < startMs) {
      throw new VisionError("invalid_bundle", `${label}[${i}] ends before it starts`);
    }
    const segment: TranscriptSegment = {
      startMs,
      endMs: endRawNumber,
      text: collapseWhitespace(text),
      source: "transcript",
    };
    const confidence = numberField(entry.confidence, `${label}[${i}].confidence`);
    if (confidence !== undefined) segment.confidence = confidence;
    const words = normalizeWords(entry.words, `${label}[${i}].words`);
    if (words !== undefined) segment.words = words;
    segments.push(segment);
  }
  segments.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const gaps: TranscriptGap[] = [];
  for (let i = 0; i < gapEntries.length && i < MAX_TRANSCRIPT_SEGMENTS; i += 1) {
    const entry = gapEntries[i];
    if (!isPlainObject(entry)) continue;
    const startRaw = entry.start_ms ?? entry.startMs ?? entry.start;
    const endRaw = entry.end_ms ?? entry.endMs ?? entry.end;
    if (typeof startRaw !== "number" || typeof endRaw !== "number") continue;
    if (!Number.isFinite(startRaw) || !Number.isFinite(endRaw) || startRaw < 0 || endRaw < startRaw) continue;
    if (startRaw > MAX_TIMESTAMP_MS || endRaw > MAX_TIMESTAMP_MS) continue;
    const gap: TranscriptGap = { startMs: startRaw, endMs: endRaw };
    if (typeof entry.reason === "string" && entry.reason.trim().length > 0) {
      gap.reason = truncateText(entry.reason, 240);
    }
    gaps.push(gap);
  }
  return { segments, gaps };
}

function parseMoment(raw: unknown, index: number): ArecMoment {
  if (!isPlainObject(raw)) throw new VisionError("invalid_bundle", `key moment ${index} must be an object`);
  const tRaw = raw.t_ms ?? raw.tMs;
  const tMs = requireTimestamp(tRaw, `key moment ${index}.t_ms`);
  const frameAtRaw = raw.frame_at_ms ?? raw.frameAtMs;
  const frameAtMs = frameAtRaw === undefined ? tMs : requireTimestamp(frameAtRaw, `key moment ${index}.frame_at_ms`);
  const moment: ArecMoment = { tMs, frameAtMs };
  const caption = stringField(raw.caption, `key moment ${index}.caption`, 1000);
  if (caption !== undefined) moment.caption = caption;
  const frameUrl = stringField(raw.frame_url ?? raw.frameUrl, `key moment ${index}.frame_url`, 1024);
  if (frameUrl !== undefined) moment.frameUrl = frameUrl;
  const source = stringField(raw.source, `key moment ${index}.source`, 128);
  if (source !== undefined) moment.source = source;
  const x = numberField(raw.x, `key moment ${index}.x`);
  const y = numberField(raw.y, `key moment ${index}.y`);
  if (x !== undefined) {
    if (x < 0 || x > 1) throw new VisionError("invalid_bundle", `key moment ${index}.x must be in 0..1`);
    moment.x = x;
  }
  if (y !== undefined) {
    if (y < 0 || y > 1) throw new VisionError("invalid_bundle", `key moment ${index}.y must be in 0..1`);
    moment.y = y;
  }
  return moment;
}

function parseClick(raw: unknown, index: number): ArecClick {
  if (!isPlainObject(raw)) throw new VisionError("invalid_bundle", `interaction click ${index} must be an object`);
  const timeRaw = raw.time_ms ?? raw.timeMs;
  const timeMs = requireTimestamp(timeRaw, `interaction click ${index}.time_ms`);
  const x = numberField(raw.x, `interaction click ${index}.x`);
  const y = numberField(raw.y, `interaction click ${index}.y`);
  if (x === undefined || y === undefined) {
    throw new VisionError("invalid_bundle", `interaction click ${index} requires x and y`);
  }
  if (Math.abs(x) > 10_000_000 || Math.abs(y) > 10_000_000) {
    throw new VisionError("invalid_bundle", `interaction click ${index} coordinates are out of range`);
  }
  const click: ArecClick = { timeMs, x, y };
  if (raw.button !== undefined) {
    if (typeof raw.button !== "number" || !Number.isFinite(raw.button)) {
      throw new VisionError("invalid_bundle", `interaction click ${index}.button must be a number`);
    }
    click.button = raw.button;
  }
  return click;
}

export function parseArecDocument(text: string): ArecDocument {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new VisionError("invalid_bundle", "AREC document is empty");
  }
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const headerMatch = /^\s*<!--\s*arec\b([\s\S]*?)-->/.exec(normalized);
  if (!headerMatch) {
    throw new VisionError("invalid_bundle", "Missing arec identity comment at the start of the document", {
      reason: "missing_header",
    });
  }
  const headerFields: Record<string, string> = {};
  for (const line of headerMatch[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    headerFields[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  const specVersion = headerFields.spec_version;
  const profile = headerFields.profile;
  if (specVersion === undefined || !/^1\.\d+$/.test(specVersion)) {
    throw new VisionError("invalid_bundle", `Unsupported or missing AREC spec_version "${specVersion ?? ""}"`, {
      reason: "unsupported_spec_version",
    });
  }
  if (profile === undefined || profile.length === 0) {
    throw new VisionError("invalid_bundle", "AREC identity comment is missing profile", { reason: "missing_profile" });
  }
  const afterHeader = normalized.slice(headerMatch[0].length);
  const titleMatch = /^#\s+(.+)$/m.exec(afterHeader);
  const title = titleMatch ? truncateText(titleMatch[1], 240) : undefined;

  const sections: Record<string, string> = {};
  const headingRe = /^##\s+(.+)$/gm;
  const headings: Array<{ name: string; start: number; bodyStart: number }> = [];
  let headingMatch: RegExpExecArray | null;
  while ((headingMatch = headingRe.exec(afterHeader)) !== null) {
    headings.push({
      name: headingMatch[1].trim().toLowerCase(),
      start: headingMatch.index,
      bodyStart: headingMatch.index + headingMatch[0].length,
    });
  }
  for (let i = 0; i < headings.length; i += 1) {
    const end = i + 1 < headings.length ? headings[i + 1].start : afterHeader.length;
    const body = afterHeader.slice(headings[i].bodyStart, end).trim();
    if (sections[headings[i].name] === undefined) sections[headings[i].name] = body;
  }

  const metadata: Record<string, string> = {};
  const metadataBody = sections.metadata ?? "";
  for (const line of metadataBody.split("\n")) {
    const match = /^-\s*([^:]+):\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (key.length > 0 && value.length <= 2000) metadata[key] = value;
  }

  const captureGaps: string[] = [];
  for (const line of (sections["capture gaps"] ?? "").split("\n")) {
    const match = /^-\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    if (captureGaps.length >= 100) break;
    captureGaps.push(truncateText(match[1], 1000));
  }

  let keyMoments: ArecMoment[] = [];
  const momentsRaw = parseJsonBlocks<unknown>(sections["key moments"] ?? "", "Key moments", "array");
  if (momentsRaw !== undefined) {
    if (!Array.isArray(momentsRaw)) throw new VisionError("invalid_bundle", "Key moments JSON must be an array");
    if (momentsRaw.length > MAX_FRAMES) {
      throw new VisionError("too_many_items", `Key moments exceed the limit of ${MAX_FRAMES}`);
    }
    keyMoments = momentsRaw.map((entry, index) => parseMoment(entry, index));
  }

  let clicks: ArecClick[] = [];
  const clicksRaw = parseJsonBlocks<unknown>(sections.interactions ?? "", "Interactions", "array");
  if (clicksRaw !== undefined) {
    if (!Array.isArray(clicksRaw)) throw new VisionError("invalid_bundle", "Interactions JSON must be an array");
    if (clicksRaw.length > MAX_A11Y_EVENTS) {
      throw new VisionError("too_many_items", `Interaction clicks exceed the limit of ${MAX_A11Y_EVENTS}`);
    }
    clicks = clicksRaw.map((entry, index) => parseClick(entry, index));
    clicks.sort((a, b) => a.timeMs - b.timeMs);
  }

  let transcriptFromSection: TranscriptSegment[] = [];
  const transcriptBody = sections.transcript ?? "";
  const transcriptRaw = parseJsonBlocks<unknown>(transcriptBody, "Transcript", "any");
  if (transcriptRaw !== undefined) {
    transcriptFromSection = normalizeTranscriptSegments(transcriptRaw, "transcript section").segments;
  }

  const transcriptLinks = extractLinks(metadata.transcript);
  const sidecarLinks = extractLinks(metadata["interaction sidecar"]);
  const metadataLinks = extractLinks(metadata["recording metadata"]);
  const links: ArecDocument["links"] = {};
  if (transcriptLinks.length > 0) links.transcript = transcriptLinks[0];
  if (sidecarLinks.length > 0) links.sidecar = sidecarLinks[0];
  if (metadataLinks.length > 0) links.metadata = metadataLinks[0];
  if (metadataLinks.length > 1) links.status = metadataLinks[1];

  return {
    specVersion,
    profile,
    title,
    metadata,
    sections,
    keyMoments,
    clicks,
    captureGaps,
    transcriptFromSection,
    links,
  };
}

function isForbiddenRelativePath(rel: string): boolean {
  if (rel.length === 0 || rel.length > 1024) return true;
  if (rel.includes("\0")) return true;
  if (rel.startsWith("/") || rel.startsWith("\\")) return true;
  if (/^[A-Za-z]:/.test(rel)) return true;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rel)) return true;
  const segments = rel.split(/[\\/]/);
  if (segments.some((segment) => segment.length === 0 || segment === "..")) return true;
  return false;
}

export async function resolveBundleAsset(
  bundleRealDir: string,
  relativePath: string,
  kind = "asset",
): Promise<{ absolutePath: string; relativePath: string; realPath: string }> {
  if (typeof relativePath !== "string" || isForbiddenRelativePath(relativePath)) {
    throw new VisionError("path_outside_bundle", `Unsafe ${kind} path "${String(relativePath).slice(0, 120)}"`, {
      reason: "path_not_relative_inside_bundle",
    });
  }
  const segments = relativePath.split(/[\\/]/);
  const candidate = resolve(bundleRealDir, ...segments);
  const prefix = bundleRealDir.endsWith(sep) ? bundleRealDir : `${bundleRealDir}${sep}`;
  if (!candidate.startsWith(prefix)) {
    throw new VisionError("path_outside_bundle", `${kind} path escapes the AREC bundle folder`);
  }
  let realTarget: string;
  let targetStat;
  try {
    realTarget = await realpath(candidate);
    targetStat = await stat(realTarget);
  } catch {
    throw new VisionError("invalid_bundle", `Referenced ${kind} file not found: ${segments.join("/")}`, {
      reason: "missing_asset",
    });
  }
  if (!realTarget.startsWith(prefix)) {
    throw new VisionError("path_outside_bundle", `${kind} path resolves outside the AREC bundle folder`, {
      reason: "symlink_escape",
    });
  }
  if (!targetStat.isFile()) {
    throw new VisionError("invalid_bundle", `Referenced ${kind} path is not a file: ${segments.join("/")}`);
  }
  return { absolutePath: candidate, relativePath: segments.join("/"), realPath: realTarget };
}

async function readBundleAsset(
  bundleRealDir: string,
  relativePath: string,
  kind: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; relativePath: string }> {
  const resolved = await resolveBundleAsset(bundleRealDir, relativePath, kind);
  const info = await stat(resolved.realPath);
  if (info.size > maxBytes) {
    throw new VisionError(
      "file_too_large",
      `${kind} file ${resolved.relativePath} is ${info.size} bytes; limit is ${maxBytes}`,
    );
  }
  const bytes = new Uint8Array(await readFile(resolved.realPath));
  if (bytes.byteLength > maxBytes) {
    throw new VisionError("file_too_large", `${kind} file exceeds ${maxBytes} bytes`);
  }
  return { bytes, relativePath: resolved.relativePath };
}

function parseJsonBytes(bytes: Uint8Array, label: string): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new VisionError("invalid_bundle", `${label} is not valid UTF-8`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new VisionError("invalid_bundle", `${label} is not valid JSON`);
  }
}

interface SidecarCapture {
  width?: number;
  height?: number;
}

function parseCapture(value: unknown, label: string): SidecarCapture {
  if (!isPlainObject(value)) return {};
  const candidates: Array<[unknown, unknown]> = [
    [value.output_width ?? value.outputWidth, value.output_height ?? value.outputHeight],
    [value.width, value.height],
  ];
  for (const [rawWidth, rawHeight] of candidates) {
    if (typeof rawWidth === "number" && typeof rawHeight === "number") {
      if (
        Number.isInteger(rawWidth) &&
        Number.isInteger(rawHeight) &&
        rawWidth > 0 &&
        rawWidth <= 32_768 &&
        rawHeight > 0 &&
        rawHeight <= 32_768
      ) {
        return { width: rawWidth, height: rawHeight };
      }
      throw new VisionError("invalid_bundle", `${label} has invalid capture dimensions`);
    }
  }
  return {};
}

export async function ingestArecBundle(arecPath: string, options: IngestArecOptions = {}): Promise<IngestData> {
  if (typeof arecPath !== "string" || arecPath.trim().length === 0) {
    throw new VisionError("invalid_argument", "AREC bundle path must be a non-empty string");
  }
  const maxBundleBytes = options.maxBundleBytes ?? MAX_AREC_BYTES;
  const maxSidecarBytes = options.maxSidecarBytes ?? MAX_SIDECAR_BYTES;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
  const maxTotalFrameBytes = options.maxTotalFrameBytes ?? MAX_TOTAL_FRAME_BYTES;
  const maxFrames = options.maxFrames ?? MAX_FRAMES;
  const maxPixels = options.maxPixels ?? MAX_FRAME_PIXELS;

  let inputPath = resolve(arecPath);
  let inputStat;
  try {
    inputStat = await stat(inputPath);
  } catch {
    throw new VisionError("invalid_bundle", `AREC bundle not found: ${arecPath}`, { reason: "missing_bundle" });
  }
  if (inputStat.isDirectory()) inputPath = join(inputPath, "recording.arec");
  let arecRealPath: string;
  try {
    arecRealPath = await realpath(inputPath);
  } catch {
    throw new VisionError("invalid_bundle", "AREC recording document not found in the bundle folder", {
      reason: "missing_bundle",
    });
  }
  const bundleRealDir = dirname(arecRealPath);
  const bundleStat = await stat(arecRealPath);
  if (!bundleStat.isFile()) {
    throw new VisionError("invalid_bundle", "AREC bundle path is not a file or recording folder");
  }
  if (bundleStat.size > maxBundleBytes) {
    throw new VisionError("file_too_large", `AREC document is ${bundleStat.size} bytes; limit is ${maxBundleBytes}`);
  }
  const arecBytes = new Uint8Array(await readFile(arecRealPath));
  if (arecBytes.byteLength > maxBundleBytes) {
    throw new VisionError("file_too_large", `AREC document exceeds ${maxBundleBytes} bytes`);
  }
  let arecText: string;
  try {
    arecText = new TextDecoder("utf-8", { fatal: true }).decode(arecBytes);
  } catch {
    throw new VisionError("invalid_bundle", "AREC document is not valid UTF-8");
  }
  const doc = parseArecDocument(arecText);

  let sidecarCapture: SidecarCapture = {};
  let metadataCapture: SidecarCapture = {};
  let sidecarDurationMs: number | undefined;
  let sidecarRecordingId: string | undefined;
  let sidecarCreatedAt: string | undefined;
  let sidecarTitle: string | undefined;
  let sidecarStatusStage: string | undefined;

  if (doc.links.sidecar !== undefined) {
    const sidecarFile = await readBundleAsset(bundleRealDir, doc.links.sidecar, "interaction sidecar", maxSidecarBytes);
    const parsed = parseJsonBytes(sidecarFile.bytes, "Interaction sidecar");
    if (!isPlainObject(parsed)) throw new VisionError("invalid_bundle", "Interaction sidecar must be a JSON object");
    sidecarCapture = parseCapture(parsed.capture, "Interaction sidecar");
  }
  if (doc.links.metadata !== undefined) {
    const metadataFile = await readBundleAsset(bundleRealDir, doc.links.metadata, "recording metadata", maxSidecarBytes);
    const parsed = parseJsonBytes(metadataFile.bytes, "Recording metadata");
    if (!isPlainObject(parsed)) throw new VisionError("invalid_bundle", "Recording metadata must be a JSON object");
    metadataCapture = parseCapture(parsed.capture, "Recording metadata");
    if (typeof parsed.duration_ms === "number" && Number.isFinite(parsed.duration_ms)) {
      sidecarDurationMs = requireTimestamp(parsed.duration_ms, "metadata.duration_ms");
    }
    if (typeof parsed.recording_id === "string") sidecarRecordingId = truncateText(parsed.recording_id, 128);
    if (typeof parsed.createdAt === "string") sidecarCreatedAt = truncateText(parsed.createdAt, 64);
    if (typeof parsed.title === "string") sidecarTitle = truncateText(parsed.title, 240);
  }
  if (doc.links.status !== undefined) {
    const statusFile = await readBundleAsset(bundleRealDir, doc.links.status, "processing status", maxSidecarBytes);
    const parsed = parseJsonBytes(statusFile.bytes, "Processing status");
    if (isPlainObject(parsed) && typeof parsed.stage === "string") {
      sidecarStatusStage = truncateText(parsed.stage, 64);
    }
  }

  const durationMs =
    sidecarDurationMs ?? parseDurationMs(doc.metadata.duration ?? "") ?? undefined;

  const frames: VisualFrame[] = [];
  let frameIndex = 0;
  let totalFrameBytes = 0;
  for (const moment of doc.keyMoments) {
    if (moment.frameUrl === undefined) continue;
    if (frameIndex >= maxFrames) {
      throw new VisionError("too_many_items", `Key moments with frames exceed the limit of ${maxFrames}`);
    }
    const frameFile = await readBundleAsset(bundleRealDir, moment.frameUrl, "frame", maxFrameBytes);
    totalFrameBytes += frameFile.bytes.byteLength;
    if (totalFrameBytes > maxTotalFrameBytes) {
      throw new VisionError("file_too_large", `AREC frames exceed the total limit of ${maxTotalFrameBytes} bytes`);
    }
    const decoded = decodeJpeg(frameFile.bytes, {
      maxBytes: maxFrameBytes,
      maxDimension: MAX_FRAME_DIMENSION,
      maxPixels,
    });
    frameIndex += 1;
    const frame: VisualFrame = {
      id: `arec_frame_${String(frameIndex).padStart(4, "0")}`,
      tMs: moment.frameAtMs,
      width: decoded.width,
      height: decoded.height,
      rgba: decoded.data,
      source: "arec",
      encodedJpeg: frameFile.bytes,
      path: frameFile.relativePath,
    };
    if (moment.caption !== undefined) frame.momentCaption = moment.caption;
    if (moment.source !== undefined) frame.momentSource = moment.source;
    if (moment.x !== undefined && moment.y !== undefined) frame.pointer = { x: moment.x, y: moment.y };
    frames.push(frame);
  }
  frames.sort((a, b) => a.tMs - b.tMs || a.id.localeCompare(b.id));

  const capture = sidecarCapture.width !== undefined ? sidecarCapture : metadataCapture;
  const a11y: A11yEvent[] = doc.clicks.map((click) => {
    const detail: Record<string, unknown> = { x: click.x, y: click.y };
    if (click.button !== undefined) detail.button = click.button;
    if (capture.width !== undefined && capture.height !== undefined) {
      detail.normalizedX = Math.round((click.x / capture.width) * 10_000) / 10_000;
      detail.normalizedY = Math.round((click.y / capture.height) * 10_000) / 10_000;
    }
    return {
      tMs: click.timeMs,
      kind: "click",
      detail,
    };
  });
  a11y.sort((a, b) => a.tMs - b.tMs);

  let transcript: TranscriptSegment[] = doc.transcriptFromSection;
  let transcriptGaps: TranscriptGap[] = [];
  if (doc.links.transcript !== undefined) {
    const transcriptFile = await readBundleAsset(bundleRealDir, doc.links.transcript, "transcript", maxSidecarBytes);
    const parsed = parseJsonBytes(transcriptFile.bytes, "Transcript sidecar");
    const normalized = normalizeTranscriptSegments(parsed, "transcript.json");
    transcript = normalized.segments;
    transcriptGaps = normalized.gaps;
  }

  const status =
    doc.metadata.status !== undefined
      ? truncateText(doc.metadata.status, 64)
      : sidecarStatusStage === "ready"
        ? "Complete"
        : sidecarStatusStage !== undefined
          ? truncateText(sidecarStatusStage, 64)
          : undefined;

  const meta: IngestMetadata = {
    source: "arec",
    captureGaps: doc.captureGaps,
    audioAvailable: false,
  };
  const finalTitle = doc.title ?? sidecarTitle;
  if (finalTitle !== undefined) meta.title = finalTitle;
  const recordingId = doc.metadata["recording id"] ?? sidecarRecordingId;
  if (recordingId !== undefined) meta.recordingId = truncateText(recordingId, 128);
  if (status !== undefined) meta.status = status;
  const finalDuration = durationMs ?? deriveDuration(frames, transcript, doc.clicks);
  if (finalDuration !== undefined) meta.durationMs = finalDuration;
  if (capture.width !== undefined) meta.captureWidth = capture.width;
  if (capture.height !== undefined) meta.captureHeight = capture.height;
  meta.specVersion = doc.specVersion;
  meta.profile = doc.profile;
  const compiler = doc.metadata.compiler;
  if (compiler !== undefined) meta.compiler = truncateText(compiler, 240);
  const createdAt = doc.metadata.created ?? sidecarCreatedAt;
  if (createdAt !== undefined) meta.createdAt = truncateText(createdAt, 64);

  return {
    metadata: meta,
    frames,
    audio: [],
    a11y,
    transcript,
    transcriptGaps,
  };
}

function deriveDuration(frames: VisualFrame[], transcript: TranscriptSegment[], clicks: ArecClick[]): number | undefined {
  let max = 0;
  let seen = false;
  for (const frame of frames) {
    max = Math.max(max, frame.tMs);
    seen = true;
  }
  for (const segment of transcript) {
    max = Math.max(max, segment.endMs);
    seen = true;
  }
  for (const click of clicks) {
    max = Math.max(max, click.timeMs);
    seen = true;
  }
  return seen ? Math.round(max) : undefined;
}
