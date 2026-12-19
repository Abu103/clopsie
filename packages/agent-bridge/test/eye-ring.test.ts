import { describe, expect, it } from "vitest";
import {
  EyeOcrCache,
  normalizeOcrBlocks,
  ocrRegionHash,
  type EyeOcrProvider,
  type EyeOcrRegionInput,
} from "../src/eye-ocr.js";
import { EyeEventLog, EyeFrameRing } from "../src/eye-ring.js";
import type { EyeBounds } from "../src/eye-types.js";

function frameInput(seq: number, receivedAt: number, bytes: number | Buffer = 4) {
  return {
    seq,
    timestamp: receivedAt,
    receivedAt,
    width: 100,
    height: 200,
    data: Buffer.isBuffer(bytes) ? bytes : Buffer.alloc(bytes, seq % 256),
  };
}

describe("EyeFrameRing 60 second eviction and backpressure", () => {
  it("evicts old frames by age and keeps the newest frames", () => {
    const ring = new EyeFrameRing({ windowMs: 60_000, maxFrames: 10, maxBytes: 1024 * 1024 });
    ring.add(frameInput(1, 1000), 1000);
    ring.add(frameInput(2, 2000), 2000);
    ring.add(frameInput(3, 59_999), 59_999);
    expect(ring.stats(59_999).frames).toBe(3);
    ring.add(frameInput(4, 61_001), 61_001);
    const stats = ring.stats(61_001);
    expect(stats.frames).toBe(3);
    expect(stats.evicted).toBe(1);
    expect(ring.all(61_001).map((frame) => frame.seq)).toEqual([2, 3, 4]);
    expect(ring.framesInWindow(61_001, 1).map((frame) => frame.seq)).toEqual([4]);
    expect(ring.framesInWindow(61_001, 60).map((frame) => frame.seq)).toEqual([2, 3, 4]);
    expect(ring.latestMeta()).toMatchObject({ seq: 4, bytes: 4, width: 100, height: 200 });
    expect(ring.latestMeta()?.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("evicts the oldest frames on maxFrames and maxBytes and never throws when full", () => {
    const byCount = new EyeFrameRing({ windowMs: 60_000, maxFrames: 3, maxBytes: 1024 * 1024 });
    for (let seq = 1; seq <= 5; seq += 1) {
      const added = byCount.add(frameInput(seq, 1000 + seq), 1000 + seq);
      expect(added.dropped).toBe(false);
    }
    expect(byCount.all().map((frame) => frame.seq)).toEqual([3, 4, 5]);
    expect(byCount.stats().evicted).toBe(2);

    const byBytes = new EyeFrameRing({ windowMs: 60_000, maxFrames: 10, maxBytes: 1024 });
    const first = byBytes.add(frameInput(1, 1000, Buffer.alloc(600, 1)), 1000);
    expect(first.evicted).toBe(0);
    const second = byBytes.add(frameInput(2, 1001, Buffer.alloc(600, 2)), 1001);
    expect(second.evicted).toBe(1);
    expect(byBytes.all().map((frame) => frame.seq)).toEqual([2]);
    expect(byBytes.stats().bytes).toBe(600);

    const oversized = byBytes.add(frameInput(3, 1002, Buffer.alloc(1025, 3)), 1002);
    expect(oversized.dropped).toBe(true);
    expect(oversized.frame).toBeNull();
    expect(byBytes.all().map((frame) => frame.seq)).toEqual([2]);
  });

  it("keeps a 60 second default window and allows OCR regions to attach to the newest frame", () => {
    const ring = new EyeFrameRing();
    const stats = ring.stats();
    expect(stats.windowMs).toBe(60_000);
    const added = ring.add(frameInput(1, 5000), 5000);
    expect(added.frame).not.toBeNull();
    added.frame!.ocrRegions = [{ text: "Hello", bounds: [1, 2, 3, 4], regionHash: "hash", frameSeq: 1 }];
    expect(ring.latest()?.ocrRegions[0].text).toBe("Hello");
    const meta = ring.latestMeta();
    if (meta !== null) meta.hash = "mutated";
    expect(ring.latestMeta()?.hash).not.toBe("mutated");
  });
});

describe("EyeEventLog five minute retention", () => {
  it("evicts events older than five minutes and reports truncation", () => {
    const log = new EyeEventLog();
    expect(log.stats(0).windowMs).toBe(300_000);
    log.add({ at: 1000, revision: 1, seq: 1, kind: "event", summary: "first" }, 1000);
    log.add({ at: 2000, revision: 2, seq: 2, kind: "event", summary: "second" }, 2000);
    expect(log.stats(2000).entries).toBe(2);

    log.add({ at: 302_001, revision: 3, seq: 3, kind: "event", summary: "third" }, 302_001);
    expect(log.all(302_001).map((entry) => entry.summary)).toEqual(["third"]);
    const slice = log.between(1500, 302_001, 302_001);
    expect(slice.entries.map((entry) => entry.summary)).toEqual(["third"]);
    expect(slice.truncated).toBe(true);
    const recent = log.between(302_000, 302_001, 302_001);
    expect(recent.entries).toHaveLength(1);
    expect(recent.truncated).toBe(false);
    expect(log.stats(302_001).evicted).toBe(2);
  });

  it("caps entries at maxEntries and keeps newest", () => {
    const log = new EyeEventLog({ maxEntries: 2 });
    log.add({ at: 10, revision: 1, seq: 1, kind: "action", summary: "a" }, 10);
    log.add({ at: 20, revision: 1, seq: 1, kind: "action", summary: "b" }, 20);
    log.add({ at: 30, revision: 1, seq: 1, kind: "action", summary: "c" }, 30);
    expect(log.all(30).map((entry) => entry.summary)).toEqual(["b", "c"]);
    expect(log.stats(30).evicted).toBe(1);
  });
});

describe("EyeOcrCache region-hash caching", () => {
  const bounds: EyeBounds = [0, 0, 100, 100];
  const region: EyeOcrRegionInput = { data: Buffer.from([1, 2, 3, 4]), bounds, width: 100, height: 100 };

  function provider(): { calls: string[]; provider: EyeOcrProvider } {
    const calls: string[] = [];
    return {
      calls,
      provider: {
        name: "fake",
        recognize(input) {
          calls.push(input.data.toString("hex"));
          return [
            { text: "  Hello OCR  ", bounds: [1, 2, 30, 40], confidence: 0.8 },
            { text: "", bounds: [0, 0, 0, 0] },
            { text: "bad bounds", bounds: [9, 9, 1, 1] as EyeBounds },
          ];
        },
      },
    };
  }

  it("hashes region bytes and geometry, serves repeats from cache, and counts hits and misses", async () => {
    const { calls, provider: fake } = provider();
    const cache = new EyeOcrCache({ maxEntries: 4 });
    const hashA = ocrRegionHash(region);
    expect(hashA).toBe(ocrRegionHash({ ...region, data: Buffer.from([1, 2, 3, 4]) }));
    expect(hashA).not.toBe(ocrRegionHash({ ...region, bounds: [0, 0, 50, 50] }));
    expect(hashA).not.toBe(ocrRegionHash({ ...region, data: Buffer.from([1, 2, 3, 5]) }));

    const first = await cache.recognize(region, fake);
    expect(first.cached).toBe(false);
    expect(first.regionHash).toBe(hashA);
    expect(first.blocks).toEqual([
      { text: "Hello OCR", bounds: [1, 2, 30, 40], confidence: 0.8 },
      { text: "bad bounds", bounds: [0, 0, 100, 100] },
    ]);
    const second = await cache.recognize(region, fake);
    expect(second.cached).toBe(true);
    expect(second.blocks).toEqual(first.blocks);
    expect(calls).toHaveLength(1);

    await cache.recognize({ ...region, bounds: [0, 0, 50, 50] }, fake);
    await cache.recognize({ ...region, data: Buffer.from([9, 9, 9, 9]) }, fake);
    expect(calls).toHaveLength(3);
    const stats = cache.stats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(3);
    expect(stats.entries).toBe(3);
    expect(stats.maxEntries).toBe(4);
  });

  it("evicts least-recently-used entries and coalesces concurrent requests", async () => {
    const { provider: fake } = provider();
    const lru = new EyeOcrCache({ maxEntries: 2 });
    const a = { ...region, data: Buffer.from([1]) };
    const b = { ...region, data: Buffer.from([2]) };
    const c = { ...region, data: Buffer.from([3]) };
    await lru.recognize(a, fake);
    await lru.recognize(b, fake);
    await lru.recognize(a, fake);
    await lru.recognize(c, fake);
    expect(lru.stats()).toMatchObject({ entries: 2, hits: 1, misses: 3, evictions: 1 });
    const bAgain = await lru.recognize(b, fake);
    expect(bAgain.cached).toBe(false);

    let resolveCall: (() => void) | null = null;
    let providerCalls = 0;
    const slow: EyeOcrProvider = {
      name: "slow",
      recognize() {
        providerCalls += 1;
        return new Promise((resolve) => {
          resolveCall = () => resolve([{ text: "Slow result" }]);
        });
      },
    };
    const coalesce = new EyeOcrCache();
    const first = coalesce.recognize(region, slow);
    const second = coalesce.recognize(region, slow);
    expect(providerCalls).toBe(1);
    if (resolveCall !== null) (resolveCall as () => void)();
    const [one, two] = await Promise.all([first, second]);
    expect(one.blocks[0].text).toBe("Slow result");
    expect(two.blocks[0].text).toBe("Slow result");
    expect(coalesce.stats().coalesced).toBe(1);
    expect(coalesce.stats().entries).toBe(1);
  });

  it("does not cache provider failures and normalizes oversized blocks", async () => {
    const cache = new EyeOcrCache();
    let attempts = 0;
    const flaky: EyeOcrProvider = {
      name: "flaky",
      recognize() {
        attempts += 1;
        if (attempts === 1) throw new Error("ocr crashed");
        return [{ text: "recovered" }];
      },
    };
    await expect(cache.recognize(region, flaky)).rejects.toThrow("ocr crashed");
    const second = await cache.recognize(region, flaky);
    expect(second.blocks[0].text).toBe("recovered");
    expect(attempts).toBe(2);

    const many = Array.from({ length: 80 }, (_, index) => ({ text: `line ${index} ${"x".repeat(5000)}` }));
    const normalized = normalizeOcrBlocks(many, bounds);
    expect(normalized).toHaveLength(64);
    expect(normalized[0].text.length).toBe(4096);
    expect(normalized[0].bounds).toEqual(bounds);
    expect(normalizeOcrBlocks(undefined, bounds)).toEqual([]);
  });
});
