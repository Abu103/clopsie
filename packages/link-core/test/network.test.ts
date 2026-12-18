import { describe, expect, it } from "vitest";
import { normalizeRemoteAddress } from "../src/index.js";

describe("normalizeRemoteAddress", () => {
  it("normalizes IPv4-mapped IPv6 addresses to dotted IPv4", () => {
    expect(normalizeRemoteAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeRemoteAddress("::FFFF:192.168.1.20")).toBe("192.168.1.20");
    expect(normalizeRemoteAddress("::ffff:7f00:1")).toBe("127.0.0.1");
    expect(normalizeRemoteAddress("::ffff:c0a8:114")).toBe("192.168.1.20");
  });

  it("keeps plain IPv4 and IPv6 addresses and rejects empty input", () => {
    expect(normalizeRemoteAddress("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeRemoteAddress("::1")).toBe("::1");
    expect(normalizeRemoteAddress("[::1]")).toBe("::1");
    expect(normalizeRemoteAddress("fe80::1")).toBe("fe80::1");
    expect(normalizeRemoteAddress(undefined)).toBeUndefined();
    expect(normalizeRemoteAddress("   ")).toBeUndefined();
    expect(normalizeRemoteAddress("[]")).toBeUndefined();
  });
});
