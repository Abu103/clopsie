import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  chooseTransport,
  conflictCandidateName,
  decodeSingleFrame,
  encodeBinaryFrame,
  encodeJsonFrame,
  FrameDecoder,
  LINK_BINARY_HEADER_BYTES,
  LINK_DEFAULT_CHUNK_SIZE,
  LINK_DEFAULT_PORT,
  LINK_MAX_BINARY_DATA,
  LINK_MAX_BINARY_FRAME,
  LINK_MAX_CONTROL_FRAME,
  LINK_MAX_TEXT_BYTES,
  LINK_MDNS_SERVICE,
  LINK_PROTOCOL_VERSION,
  ProtocolError,
  sanitizeFileName,
  validateBundleMemberName,
  validateControlMessage,
  type LinkControlMessage,
  type TransportCandidate,
  type TransportPreference,
} from "../src/index.js";

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "conformance");

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as T;
}

interface FrameFixture {
  limits: Record<string, number | string>;
  validFrames: (
    | { name: string; kind: "J"; message: LinkControlMessage; payloadHex: string; frameHex: string }
    | {
        name: string;
        kind: "B";
        chunk: { transferId: string; offset: number; dataHex: string };
        payloadHex: string;
        frameHex: string;
      }
  )[];
  invalidFrames: { name: string; frameHex: string; reason: string }[];
  rejectHeaders: { name: string; headerHex: string; reason: string }[];
}

describe("shared conformance fixtures", () => {
  it("pins protocol limits from frames.json", () => {
    const frames = loadFixture<FrameFixture>("frames.json");
    expect(frames.limits.protocolVersion).toBe(LINK_PROTOCOL_VERSION);
    expect(frames.limits.defaultPort).toBe(LINK_DEFAULT_PORT);
    expect(frames.limits.mdnsService).toBe(LINK_MDNS_SERVICE);
    expect(frames.limits.maxControlFrameBytes).toBe(LINK_MAX_CONTROL_FRAME);
    expect(frames.limits.maxBinaryFrameBytes).toBe(LINK_MAX_BINARY_FRAME);
    expect(frames.limits.binaryHeaderBytes).toBe(LINK_BINARY_HEADER_BYTES);
    expect(frames.limits.maxBinaryDataBytes).toBe(LINK_MAX_BINARY_DATA);
    expect(frames.limits.defaultChunkSizeBytes).toBe(LINK_DEFAULT_CHUNK_SIZE);
    expect(frames.limits.maxTextBytes).toBe(LINK_MAX_TEXT_BYTES);
  });

  it("matches all valid frame byte vectors both ways", () => {
    const fixture = loadFixture<FrameFixture>("frames.json");
    for (const entry of fixture.validFrames) {
      const expectedBytes = Buffer.from(entry.frameHex, "hex");
      if (entry.kind === "J") {
        expect(encodeJsonFrame(entry.message).toString("hex"), entry.name).toBe(entry.frameHex);
        const decoded = decodeSingleFrame(expectedBytes);
        expect(decoded, entry.name).toEqual({ kind: "J", message: entry.message });
        expect(JSON.stringify(entry.message)).toBe(Buffer.from(entry.payloadHex, "hex").toString("utf8"));
      } else {
        const data = Buffer.from(entry.chunk.dataHex, "hex");
        const encoded = encodeBinaryFrame({
          transferId: entry.chunk.transferId,
          offset: entry.chunk.offset,
          data,
        });
        expect(encoded.toString("hex"), entry.name).toBe(entry.frameHex);
        const decoded = decodeSingleFrame(expectedBytes);
        expect(decoded.kind, entry.name).toBe("B");
        if (decoded.kind === "B") {
          expect(decoded.chunk.transferId).toBe(entry.chunk.transferId);
          expect(decoded.chunk.offset).toBe(entry.chunk.offset);
          expect(decoded.chunk.data.toString("hex")).toBe(entry.chunk.dataHex);
        }
      }
    }
  });

  it("rejects every invalid frame vector", () => {
    const fixture = loadFixture<FrameFixture>("frames.json");
    for (const entry of fixture.invalidFrames) {
      const bytes = Buffer.from(entry.frameHex, "hex");
      let error: unknown;
      try {
        decodeSingleFrame(bytes);
      } catch (caught) {
        error = caught;
      }
      expect(error, entry.name).toBeInstanceOf(ProtocolError);
      const protocol = error as ProtocolError;
      const matches = protocol.code === entry.reason || protocol.message.includes(entry.reason);
      expect(matches, `${entry.name}: ${protocol.code} ${protocol.message}`).toBe(true);
    }
  });

  it("rejects oversized frame headers before buffering the payload", () => {
    const fixture = loadFixture<FrameFixture>("frames.json");
    for (const entry of fixture.rejectHeaders) {
      const decoder = new FrameDecoder();
      let error: unknown;
      try {
        decoder.push(Buffer.from(entry.headerHex, "hex"));
      } catch (caught) {
        error = caught;
      }
      expect(error, entry.name).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code, entry.name).toBe(entry.reason);
    }
  });

  it("validates all control message fixtures", () => {
    const fixture = loadFixture<{
      valid: { name: string; message: LinkControlMessage }[];
      invalid: { name: string; message: unknown }[];
    }>("control-messages.json");
    for (const entry of fixture.valid) expect(validateControlMessage(entry.message), entry.name).toBeTruthy();
    for (const entry of fixture.invalid) {
      expect(() => validateControlMessage(entry.message), entry.name).toThrow(ProtocolError);
    }
  });

  it("matches path sanitization, bundle validation, and conflict naming vectors", () => {
    const fixture = loadFixture<{
      sanitizeFileName: { input: string; expected: string }[];
      bundleMemberValid: { input: string; expected: string }[];
      bundleMemberInvalid: string[];
      conflictCandidateNames: { input: string; index: number; expected: string }[];
    }>("paths.json");
    for (const entry of fixture.sanitizeFileName) {
      expect(sanitizeFileName(entry.input), entry.input).toBe(entry.expected);
    }
    for (const entry of fixture.bundleMemberValid) {
      expect(validateBundleMemberName(entry.input), entry.input).toBe(entry.expected);
    }
    for (const input of fixture.bundleMemberInvalid) {
      expect(() => validateBundleMemberName(input), JSON.stringify(input)).toThrow();
    }
    for (const entry of fixture.conflictCandidateNames) {
      expect(conflictCandidateName(entry.input, entry.index)).toBe(entry.expected);
    }
  });

  it("matches transport selection vectors", () => {
    const fixture = loadFixture<{
      cases: {
        name: string;
        candidates: TransportCandidate[];
        payloadBytes: number;
        preference: TransportPreference;
        expectedKind: string | null;
        expectedReasonContains?: string;
      }[];
    }>("transport-selection.json");
    for (const entry of fixture.cases) {
      const selection = chooseTransport(entry.candidates, entry.payloadBytes, entry.preference);
      expect(selection?.kind ?? null, entry.name).toBe(entry.expectedKind);
      if (entry.expectedReasonContains) {
        expect(selection?.reason, entry.name).toContain(entry.expectedReasonContains);
      }
    }
  });
});
