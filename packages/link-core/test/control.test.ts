import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  encodeJsonFrame,
  decodeSingleFrame,
  fingerprintMatches,
  isValidFingerprint,
  normalizeFingerprint,
  validateControlMessage,
  ProtocolError,
  type LinkControlMessage,
} from "../src/index.js";

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "conformance");

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as T;
}

interface ControlFixture {
  valid: { name: string; message: LinkControlMessage }[];
  invalid: { name: string; message: unknown; reason: string }[];
}

describe("control message validation", () => {
  const fixture = loadFixture<ControlFixture>("control-messages.json");

  it("accepts and round-trips every valid fixture message", () => {
    for (const entry of fixture.valid) {
      const validated = validateControlMessage(entry.message);
      expect(validated, entry.name).toEqual(entry.message);
      const decoded = decodeSingleFrame(encodeJsonFrame(entry.message));
      expect(decoded, entry.name).toEqual({ kind: "J", message: entry.message });
    }
  });

  it("rejects every invalid fixture message", () => {
    for (const entry of fixture.invalid) {
      expect(() => validateControlMessage(entry.message), entry.name).toThrow(ProtocolError);
    }
  });

  it("enforces the 64 KiB UTF-8 text boundary", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const exact = "a".repeat(64 * 1024);
    expect(validateControlMessage({ type: "text", id, body: exact, sentAt: 1 }).type).toBe("text");
    expect(() => validateControlMessage({ type: "text", id, body: `${exact}a`, sentAt: 1 })).toThrow(ProtocolError);
    const multibyte = "\u00e9".repeat(32 * 1024 + 1);
    expect(() => validateControlMessage({ type: "text", id, body: multibyte, sentAt: 1 })).toThrow(ProtocolError);
  });

  it("normalizes fingerprints and compares digests safely", () => {
    const hex = "ab".repeat(32);
    expect(normalizeFingerprint(hex.toUpperCase().replace(/(..)/g, "$1:").replace(/:$/, ""))).toBe(hex);
    expect(isValidFingerprint(hex)).toBe(true);
    expect(isValidFingerprint("xyz")).toBe(false);
    expect(fingerprintMatches(hex, hex.toUpperCase())).toBe(true);
    expect(fingerprintMatches(hex, "cd".repeat(32))).toBe(false);
  });
});
