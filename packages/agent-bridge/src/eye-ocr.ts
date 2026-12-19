/** OCR provider seam with an LRU cache keyed by region hash. */

import { createHash } from "node:crypto";
import {
  EYE_OCR_CACHE_MAX_ENTRIES,
  EYE_OCR_MAX_BLOCKS,
  EYE_OCR_MAX_TEXT_CHARS,
  type EyeBounds,
} from "./eye-types.js";

export interface EyeOcrRegionInput {
  data: Buffer;
  bounds: EyeBounds;
  width: number;
  height: number;
}

export interface EyeOcrBlock {
  text: string;
  bounds?: EyeBounds;
  confidence?: number;
}

export interface EyeOcrProvider {
  readonly name: string;
  recognize(input: EyeOcrRegionInput): EyeOcrBlock[] | Promise<EyeOcrBlock[]>;
}

export interface EyeOcrCacheStats {
  entries: number;
  hits: number;
  misses: number;
  evictions: number;
  coalesced: number;
  maxEntries: number;
}

export interface EyeOcrCacheResult {
  regionHash: string;
  blocks: EyeOcrBlock[];
  cached: boolean;
}

export const NOOP_OCR_PROVIDER: EyeOcrProvider = {
  name: "none",
  recognize: () => [],
};

function isValidBounds(value: unknown): value is EyeBounds {
  if (!Array.isArray(value) || value.length !== 4) return false;
  for (const coordinate of value) {
    if (typeof coordinate !== "number" || !Number.isFinite(coordinate)) return false;
  }
  const [left, top, right, bottom] = value as number[];
  return right >= left && bottom >= top;
}

function cloneBlock(block: EyeOcrBlock): EyeOcrBlock {
  const copy: EyeOcrBlock = { text: block.text };
  if (block.bounds !== undefined) {
    copy.bounds = [block.bounds[0], block.bounds[1], block.bounds[2], block.bounds[3]];
  }
  if (block.confidence !== undefined) copy.confidence = block.confidence;
  return copy;
}

function cloneBlocks(blocks: EyeOcrBlock[]): EyeOcrBlock[] {
  return blocks.map(cloneBlock);
}

export function ocrRegionHash(input: Pick<EyeOcrRegionInput, "data" | "bounds" | "width" | "height">): string {
  return createHash("sha256")
    .update("clopsie-eye-ocr-v1\u0000")
    .update(`${input.width}x${input.height}\u0000${input.bounds.join(",")}\u0000`)
    .update(input.data)
    .digest("hex");
}

export function normalizeOcrBlocks(value: unknown, fallbackBounds: EyeBounds): EyeOcrBlock[] {
  if (!Array.isArray(value)) return [];
  const blocks: EyeOcrBlock[] = [];
  for (const entry of value) {
    if (blocks.length >= EYE_OCR_MAX_BLOCKS) break;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.text !== "string") continue;
    const trimmed = record.text.trim();
    if (trimmed.length === 0) continue;
    const block: EyeOcrBlock = {
      text: trimmed.length > EYE_OCR_MAX_TEXT_CHARS ? trimmed.slice(0, EYE_OCR_MAX_TEXT_CHARS) : trimmed,
      bounds: isValidBounds(record.bounds)
        ? [record.bounds[0], record.bounds[1], record.bounds[2], record.bounds[3]]
        : [fallbackBounds[0], fallbackBounds[1], fallbackBounds[2], fallbackBounds[3]],
    };
    if (typeof record.confidence === "number" && Number.isFinite(record.confidence)) {
      block.confidence = Math.min(1, Math.max(0, record.confidence));
    }
    blocks.push(block);
  }
  return blocks;
}

function normalizeMaxEntries(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 4096) {
    throw new RangeError("ocr cache maxEntries must be an integer between 1 and 4096");
  }
  return value;
}

/**
 * Region OCR cache. The region hash covers geometry, screen dimensions, and
 * encoded region bytes. Successful results (including empty results) are kept
 * in an LRU map; concurrent requests for the same region share one provider call.
 */
export class EyeOcrCache {
  private readonly entries = new Map<string, EyeOcrBlock[]>();
  private readonly inflight = new Map<string, Promise<EyeOcrBlock[]>>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private coalesced = 0;

  constructor(options: { maxEntries?: number } = {}) {
    this.maxEntries = normalizeMaxEntries(options.maxEntries ?? EYE_OCR_CACHE_MAX_ENTRIES);
  }

  async recognize(input: EyeOcrRegionInput, provider: EyeOcrProvider): Promise<EyeOcrCacheResult> {
    const regionHash = ocrRegionHash(input);
    const cached = this.entries.get(regionHash);
    if (cached !== undefined) {
      this.hits += 1;
      this.entries.delete(regionHash);
      this.entries.set(regionHash, cached);
      return { regionHash, blocks: cloneBlocks(cached), cached: true };
    }
    const pending = this.inflight.get(regionHash);
    if (pending !== undefined) {
      this.coalesced += 1;
      const blocks = await pending;
      return { regionHash, blocks: cloneBlocks(blocks), cached: true };
    }
    this.misses += 1;
    const task = (async () => {
      const raw = await provider.recognize(input);
      const blocks = normalizeOcrBlocks(raw, input.bounds);
      this.store(regionHash, blocks);
      return blocks;
    })();
    this.inflight.set(regionHash, task);
    try {
      const blocks = await task;
      return { regionHash, blocks: cloneBlocks(blocks), cached: false };
    } finally {
      this.inflight.delete(regionHash);
    }
  }

  private store(regionHash: string, blocks: EyeOcrBlock[]): void {
    if (this.entries.has(regionHash)) this.entries.delete(regionHash);
    this.entries.set(regionHash, cloneBlocks(blocks));
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
      this.evictions += 1;
    }
  }

  stats(): EyeOcrCacheStats {
    return {
      entries: this.entries.size,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      coalesced: this.coalesced,
      maxEntries: this.maxEntries,
    };
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }
}
