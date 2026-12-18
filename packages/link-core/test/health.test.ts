import { describe, expect, it } from "vitest";
import {
  LINK_FAILURE_WINDOW_MS,
  LINK_THROUGHPUT_PROBE_BYTES,
  measureThroughputMbps,
  runThroughputProbe,
  StickyTransportSelector,
  TransportHealthTracker,
  type TransportCandidate,
} from "../src/index.js";

const adbFast: TransportCandidate = { kind: "adb", available: true, latencyMs: 8, throughputMbps: 120, recentFailures: 0 };
const lanFast: TransportCandidate = { kind: "lan", available: true, latencyMs: 25, throughputMbps: 450, recentFailures: 0 };

describe("TransportHealthTracker", () => {
  it("counts recent failures only inside the five minute window", () => {
    let now = 10_000;
    const tracker = new TransportHealthTracker({ now: () => now });
    expect(tracker.recentFailures("adb")).toBe(0);
    tracker.recordFailure("adb");
    tracker.recordFailure("adb");
    expect(tracker.recentFailures("adb")).toBe(2);
    expect(tracker.candidate("adb", true)).toMatchObject({ kind: "adb", available: true, recentFailures: 2 });
    now += LINK_FAILURE_WINDOW_MS + 1;
    expect(tracker.recentFailures("adb")).toBe(0);
    expect(tracker.candidate("adb", false)).toEqual({ kind: "adb", available: false, recentFailures: 0 });
  });

  it("breaks consecutive failure streaks on success and caches metrics", () => {
    const tracker = new TransportHealthTracker();
    tracker.recordFailure("lan");
    tracker.recordSuccess("lan", { latencyMs: 12, throughputMbps: 321 });
    expect(tracker.recentFailures("lan")).toBe(0);
    expect(tracker.lastMetrics("lan")).toEqual({ latencyMs: 12, throughputMbps: 321 });
    expect(tracker.candidate("lan", true)).toEqual({
      kind: "lan",
      available: true,
      latencyMs: 12,
      throughputMbps: 321,
      recentFailures: 0,
    });
  });
});

describe("StickyTransportSelector", () => {
  it("keeps the chosen transport sticky even when another path later scores higher", () => {
    const selector = new StickyTransportSelector(new TransportHealthTracker());
    const first = selector.choose([adbFast, lanFast], 512);
    expect(first?.kind).toBe("adb");
    expect(selector.currentKind).toBe("adb");
    const laterLan: TransportCandidate = { kind: "lan", available: true, latencyMs: 1, throughputMbps: 900, recentFailures: 0 };
    const sticky = selector.choose([adbFast, laterLan], 512);
    expect(sticky?.kind).toBe("adb");
    expect(sticky?.reason).toContain("sticky");
  });

  it("fails over after marking the sticky transport failed and honors explicit overrides", () => {
    const selector = new StickyTransportSelector(new TransportHealthTracker());
    expect(selector.choose([adbFast, lanFast], 512)?.kind).toBe("adb");
    selector.markFailure("adb");
    expect(selector.currentKind).toBeNull();
    const failedAdb: TransportCandidate = { ...adbFast, recentFailures: selector.health.recentFailures("adb") };
    const failover = selector.choose([failedAdb, lanFast], 512);
    expect(failover?.kind).toBe("lan");
    expect(selector.currentKind).toBe("lan");

    const forced = selector.choose([adbFast, lanFast], 512, "adb");
    expect(forced?.kind).toBe("adb");
    expect(forced?.reason).toContain("forced by --transport adb");
    expect(selector.choose([adbFast], 512, "lan")).toBeNull();
  });

  it("clears stickiness when the preference forces another transport", () => {
    const selector = new StickyTransportSelector(new TransportHealthTracker());
    expect(selector.choose([adbFast, lanFast], 512)?.kind).toBe("adb");
    const forced = selector.choose([adbFast, lanFast], 512, "lan");
    expect(forced?.kind).toBe("lan");
    expect(selector.currentKind).toBe("lan");
  });
});

describe("throughput measurement helpers", () => {
  it("converts bytes and elapsed milliseconds to Mbps", () => {
    expect(LINK_THROUGHPUT_PROBE_BYTES).toBe(256 * 1024);
    expect(measureThroughputMbps(1024 * 1024, 1000)).toBeCloseTo(8.388608, 5);
    expect(measureThroughputMbps(0, 1000)).toBe(0);
    expect(measureThroughputMbps(1024, 0)).toBe(0);
  });

  it("times an injectable throughput probe", async () => {
    const result = await runThroughputProbe(async () => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
    });
    expect(result.bytes).toBe(LINK_THROUGHPUT_PROBE_BYTES);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(1);
    expect(result.throughputMbps).toBeGreaterThan(0);
  });
});
