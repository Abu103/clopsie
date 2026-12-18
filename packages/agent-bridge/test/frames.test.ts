import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import {
  BridgeFrameDecoder,
  decodeBridgeFrames,
  decodeSingleBridgeFrame,
  encodeBridgeFrame,
} from "../src/frames.js";
import type { BridgeMessage } from "../src/protocol.js";
import { validateBridgeMessage } from "../src/validation.js";

interface Fixture {
  messages: Record<string, unknown>;
  invalidFrames: Array<{ name: string; hex: string }>;
}

async function loadFixture(): Promise<Fixture> {
  const raw = await readFile(new URL("./fixtures/agent-bridge-v1.json", import.meta.url), "utf8");
  return JSON.parse(raw) as Fixture;
}

function expectProtocolError(fn: () => unknown, reason?: string): BridgeError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    expect(bridgeError.code).toBe("protocol_error");
    if (reason !== undefined) expect(bridgeError.reason).toBe(reason);
    return bridgeError;
  }
  throw new Error("expected function to throw BridgeError");
}

describe("Agent Bridge v1 framing and fixtures", () => {
  it("round-trips every conformance fixture message through J frames and byte-by-byte decoding", async () => {
    const fixture = await loadFixture();
    for (const [name, raw] of Object.entries(fixture.messages)) {
      const message = validateBridgeMessage(raw);
      const frame = encodeBridgeFrame(message);
      expect(frame.readUInt8(0), name).toBe(0x4a);
      expect(frame.readUInt32BE(1), name).toBe(frame.length - 5);
      expect(decodeSingleBridgeFrame(frame), name).toEqual(message);

      const decoder = new BridgeFrameDecoder();
      const collected: BridgeMessage[] = [];
      for (const byte of frame) {
        collected.push(...decoder.push(Uint8Array.of(byte)));
      }
      expect(collected, name).toEqual([message]);
      expect(decoder.bufferedBytes, name).toBe(0);
    }
  });

  it("decodes multiple frames concatenated in one chunk and keeps streaming state", async () => {
    const ping = validateBridgeMessage({ type: "ping", nonce: "one" });
    const pong = validateBridgeMessage({ type: "pong", nonce: "two" });
    const joined = Buffer.concat([encodeBridgeFrame(ping), encodeBridgeFrame(pong)]);
    expect(decodeBridgeFrames(joined)).toEqual([ping, pong]);

    const decoder = new BridgeFrameDecoder();
    const combined = Buffer.concat([encodeBridgeFrame(ping), encodeBridgeFrame(pong)]);
    expect(decoder.push(combined.subarray(0, 4))).toEqual([]);
    expect(decoder.bufferedBytes).toBe(4);
    expect(decoder.push(combined.subarray(4))).toEqual([ping, pong]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  it("rejects every invalid frame fixture with protocol_error and a stable reason", async () => {
    const fixture = await loadFixture();
    const reasons: Record<string, string> = {
      unknownKind: "unknown_frame_kind",
      frameTooLarge: "frame_too_large",
      emptyPayload: "invalid_json",
      invalidUtf8: "invalid_utf8",
      invalidJson: "invalid_json",
    };
    for (const invalid of fixture.invalidFrames) {
      const bytes = Buffer.from(invalid.hex, "hex");
      expectProtocolError(() => decodeBridgeFrames(bytes), reasons[invalid.name]);
    }
  });

  it("rejects incomplete and trailing frames in decodeSingleBridgeFrame", () => {
    const frame = encodeBridgeFrame({ type: "ping", nonce: "n" });
    expectProtocolError(() => decodeSingleBridgeFrame(frame.subarray(0, frame.length - 1)), "incomplete_frame");
    const two = Buffer.concat([frame, frame]);
    expectProtocolError(() => decodeSingleBridgeFrame(two), "trailing_bytes");
  });

  it("strictly validates messages and rejects unknown fields and bad shapes", () => {
    expectProtocolError(() => validateBridgeMessage({ type: "hello", protocol: 2, device: {}, capabilities: [] }));
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "hello",
        protocol: 1,
        device: { id: "p", name: "Phone", platform: "android", version: "1" },
        capabilities: [],
        extra: true,
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "subscribe", includeScreenshots: true, maxFps: 0, maxEvents: 500 }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "snapshot",
        seq: 1,
        timestamp: 1,
        package: "p",
        screen: { width: 100, height: 100 },
        nodes: [
          { ref: "n1", role: "a", bounds: [0, 0, 1, 1] },
          { ref: "n1", role: "b", bounds: [0, 0, 1, 1] },
        ],
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "snapshot",
        seq: 1,
        timestamp: 1,
        package: "p",
        screen: { width: 100, height: 100 },
        nodes: [{ ref: "n1", role: "a", bounds: [0, 0, 1, 1], parent: "missing" }],
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "snapshot",
        seq: 1,
        timestamp: 1,
        package: "p",
        screen: { width: 100, height: 100 },
        nodes: [
          { ref: "n1", role: "a", bounds: [0, 0, 1, 1], parent: "n2" },
          { ref: "n2", role: "b", bounds: [0, 0, 1, 1], parent: "n1" },
        ],
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "event",
        seq: 1,
        timestamp: 1,
        event: "content",
        package: "p",
        detail: "x".repeat(9000),
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "screenshot",
        seq: 1,
        timestamp: 1,
        format: "jpeg",
        width: 10,
        height: 10,
        data: Buffer.from("hello").toString("base64"),
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({
        type: "action",
        id: "a1",
        action: "tap",
        ref: "n1",
        x: 10,
        y: 10,
      }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a1", action: "swipe", x: 1, y: 2 }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a1", action: "back", x: 1 }),
    );
    expectProtocolError(() =>
      validateBridgeMessage({ type: "action", id: "a1", action: "type", text: "é".repeat(9000) }),
    );
  });

  it("rejects encoding invalid messages and oversize payloads", () => {
    expectProtocolError(() => encodeBridgeFrame({ type: "ping", nonce: "" }));
    const nodes = Array.from({ length: 9000 }, (_, index) => ({
      ref: `n${index}`,
      role: "button",
      label: "x".repeat(120),
      flags: [],
      bounds: [0, 0, 10, 10],
    }));
    const message = validateBridgeMessage({
      type: "snapshot",
      seq: 1,
      timestamp: 1,
      package: "com.example",
      screen: { width: 100, height: 100 },
      nodes,
    });
    expectProtocolError(() => encodeBridgeFrame(message), "frame_too_large");
  });
});
