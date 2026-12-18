import { describe, expect, it } from "vitest";
import {
  LINK_BINARY_HEADER_BYTES,
  LINK_DEFAULT_CHUNK_SIZE,
  LINK_DEFAULT_PORT,
  LINK_FRAME_BINARY,
  LINK_FRAME_JSON,
  LINK_MAX_BINARY_FRAME,
  LINK_MAX_CONTROL_FRAME,
  LINK_MDNS_SERVICE,
  LINK_PROTOCOL_VERSION,
  chooseTransport,
  scoreCandidate,
  type TransportCandidate,
} from "../src/index.js";

const adbFast: TransportCandidate = { kind: "adb", available: true, latencyMs: 8, throughputMbps: 120, recentFailures: 0 };
const lanFast: TransportCandidate = { kind: "lan", available: true, latencyMs: 25, throughputMbps: 450, recentFailures: 0 };

describe("Link protocol constants", () => {
  it("pins protocol version and frame limits", () => {
    expect(LINK_PROTOCOL_VERSION).toBe(1);
    expect(LINK_DEFAULT_PORT).toBe(47923);
    expect(LINK_MDNS_SERVICE).toBe("_clopsie-link._tcp");
    expect(LINK_FRAME_JSON).toBe(0x4a);
    expect(LINK_FRAME_BINARY).toBe(0x42);
    expect(LINK_BINARY_HEADER_BYTES).toBe(44);
    expect(LINK_MAX_CONTROL_FRAME).toBe(1024 * 1024);
    expect(LINK_MAX_BINARY_FRAME).toBe(1024 * 1024);
    expect(LINK_DEFAULT_CHUNK_SIZE).toBe(256 * 1024);
  });
});

describe("transport scoring", () => {
  it("prefers the lower latency path for small payloads", () => {
    expect(chooseTransport([lanFast, adbFast], 512)?.kind).toBe("adb");
  });

  it("prefers the higher throughput path for large payloads", () => {
    expect(chooseTransport([adbFast, lanFast], 64 * 1024 * 1024)?.kind).toBe("lan");
  });

  it("penalizes recent failures", () => {
    const flakyAdb: TransportCandidate = { ...adbFast, recentFailures: 3 };
    expect(chooseTransport([flakyAdb, lanFast], 64 * 1024 * 1024)?.kind).toBe("lan");
    expect(scoreCandidate({ kind: "adb", available: false }, 100)).toBe(Number.NEGATIVE_INFINITY);
  });

  it("returns null when no candidate is available or the forced transport is missing", () => {
    const down: TransportCandidate[] = [
      { kind: "adb", available: false },
      { kind: "lan", available: false },
    ];
    expect(chooseTransport(down, 100)).toBeNull();
    expect(chooseTransport([adbFast], 100, "lan")).toBeNull();
  });

  it("honors an explicit transport override and explains the auto choice", () => {
    const forced = chooseTransport([adbFast, lanFast], 512, "lan");
    expect(forced?.kind).toBe("lan");
    expect(forced?.reason).toContain("forced");
    const auto = chooseTransport([adbFast, lanFast], 512);
    expect(auto?.reason).toContain("adb best latency");
  });
});
