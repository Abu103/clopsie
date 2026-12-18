import { describe, expect, it } from "vitest";
import {
  decodeFrames,
  decodeSingleFrame,
  encodeBinaryFrame,
  encodeJsonFrame,
  FrameDecoder,
  LINK_BINARY_HEADER_BYTES,
  LINK_DEFAULT_CHUNK_SIZE,
  LINK_FRAME_BINARY,
  LINK_FRAME_JSON,
  LINK_MAX_BINARY_DATA,
  LINK_MAX_BINARY_FRAME,
  LINK_MAX_CONTROL_FRAME,
  ProtocolError,
  type LinkControlMessage,
} from "../src/index.js";

const uuid = "11111111-1111-4111-8111-111111111111";

const hello: LinkControlMessage = {
  type: "hello",
  protocol: 1,
  device: { id: uuid, name: "Pixel", platform: "android", version: "0.1.0" },
  capabilities: ["text", "file"],
};

describe("J/B frame codec", () => {
  it("encodes and decodes JSON control frames across arbitrary chunk boundaries", () => {
    const frame = encodeJsonFrame(hello);
    expect(frame.readUInt8(0)).toBe(LINK_FRAME_JSON);
    expect(frame.readUInt32BE(1)).toBe(frame.length - 5);
    const decoder = new FrameDecoder();
    const decoded = [];
    for (let index = 0; index < frame.length; index += 1) {
      decoded.push(...decoder.push(frame.subarray(index, index + 1)));
    }
    expect(decoded).toHaveLength(1);
    expect(decoded[0]).toEqual({ kind: "J", message: hello });
    expect(decoder.bufferedBytes).toBe(0);
  });

  it("coalesces multiple frames from one buffer and splits concatenated frames", () => {
    const first = encodeJsonFrame({ type: "ping", nonce: "a", sentAt: 1 });
    const second = encodeJsonFrame({ type: "pong", nonce: "a", sentAt: 1 });
    const frames = decodeFrames(Buffer.concat([first, second]));
    expect(frames.map((frame) => (frame.kind === "J" ? frame.message.type : frame.kind))).toEqual(["ping", "pong"]);
  });

  it("encodes binary chunks with 36-byte UUID and big-endian u64 offset", () => {
    const data = Buffer.from("chunk-data", "utf8");
    const frame = encodeBinaryFrame({ transferId: uuid, offset: 262144, data });
    expect(frame.readUInt8(0)).toBe(LINK_FRAME_BINARY);
    expect(frame.readUInt32BE(1)).toBe(LINK_BINARY_HEADER_BYTES + data.length);
    expect(frame.subarray(5, 41).toString("ascii")).toBe(uuid);
    expect(frame.readBigUInt64BE(41)).toBe(262144n);
    const decoded = decodeSingleFrame(frame);
    expect(decoded.kind).toBe("B");
    if (decoded.kind === "B") {
      expect(decoded.chunk.transferId).toBe(uuid);
      expect(decoded.chunk.offset).toBe(262144);
      expect(decoded.chunk.data.equals(data)).toBe(true);
    }
  });

  it("enforces strict frame limits", () => {
    const maxData = Buffer.alloc(LINK_MAX_BINARY_DATA, 0x61);
    const encoded = encodeBinaryFrame({ transferId: uuid, offset: 0, data: maxData });
    expect(encoded.length).toBe(5 + LINK_MAX_BINARY_FRAME);
    expect(() => encodeBinaryFrame({ transferId: uuid, offset: 0, data: Buffer.alloc(LINK_MAX_BINARY_DATA + 1) })).toThrow(
      ProtocolError,
    );

    const decoder = new FrameDecoder();
    const oversizedJsonHeader = Buffer.alloc(5);
    oversizedJsonHeader.writeUInt8(LINK_FRAME_JSON, 0);
    oversizedJsonHeader.writeUInt32BE(LINK_MAX_CONTROL_FRAME + 1, 1);
    expect(() => decoder.push(oversizedJsonHeader)).toThrowError(/exceeds limit/);

    const oversizedBinaryHeader = Buffer.alloc(5);
    oversizedBinaryHeader.writeUInt8(LINK_FRAME_BINARY, 0);
    oversizedBinaryHeader.writeUInt32BE(LINK_MAX_BINARY_FRAME + 1, 1);
    expect(() => new FrameDecoder().push(oversizedBinaryHeader)).toThrowError(/exceeds limit/);
  });

  it("rejects unknown kinds, invalid UTF-8, invalid JSON, and invalid control messages", () => {
    const cases: Buffer[] = [
      Buffer.from("5800000000", "hex"),
      Buffer.from("4a00000003fffefd", "hex"),
      Buffer.from("4a000000017b", "hex"),
      Buffer.from("4a000000025b5d", "hex"),
    ];
    for (const bytes of cases) {
      expect(() => decodeSingleFrame(bytes)).toThrow(ProtocolError);
    }
  });

  it("rejects malformed binary headers, transfer ids, and offsets", () => {
    expect(() => decodeSingleFrame(Buffer.from("420000002b" + "00".repeat(43), "hex"))).toThrowError(
      /shorter than the 44-byte header/,
    );
    const badId = Buffer.alloc(5 + 44);
    badId.writeUInt8(LINK_FRAME_BINARY, 0);
    badId.writeUInt32BE(44, 1);
    badId.write("z".repeat(36), 5, 36, "ascii");
    expect(() => decodeSingleFrame(badId)).toThrowError(/transferId is not a UUID/);

    const badOffset = Buffer.alloc(5 + 44);
    badOffset.writeUInt8(LINK_FRAME_BINARY, 0);
    badOffset.writeUInt32BE(44, 1);
    badOffset.write(uuid, 5, 36, "ascii");
    badOffset.writeBigUInt64BE((1n << 63n) - 1n, 41);
    expect(() => decodeSingleFrame(badOffset)).toThrowError(/offset exceeds/);
  });

  it("rejects trailing bytes and oversized text bodies", () => {
    const frame = encodeJsonFrame({ type: "ping", nonce: "x", sentAt: 1 });
    expect(() => decodeSingleFrame(Buffer.concat([frame, Buffer.from([0])]))).toThrow(ProtocolError);
    expect(LINK_DEFAULT_CHUNK_SIZE).toBeLessThanOrEqual(LINK_MAX_BINARY_DATA);
    expect(() =>
      encodeJsonFrame({ type: "text", id: uuid, body: "a".repeat(64 * 1024 + 1), sentAt: 1 }),
    ).toThrow(ProtocolError);
  });
});
