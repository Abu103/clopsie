/** J/B framed stream codec for Link v1. */

import { isUuidString, validateControlMessage } from "./control.js";
import { ProtocolError } from "./errors.js";
import {
  LINK_BINARY_HEADER_BYTES,
  LINK_FRAME_BINARY,
  LINK_FRAME_JSON,
  LINK_MAX_BINARY_FRAME,
  LINK_MAX_CONTROL_FRAME,
  type LinkControlMessage,
} from "./protocol.js";

export interface BinaryChunk {
  transferId: string;
  offset: number;
  data: Buffer;
}

export type JsonFrame = { kind: "J"; message: LinkControlMessage };
export type BinaryFrame = { kind: "B"; chunk: BinaryChunk };
export type LinkFrame = JsonFrame | BinaryFrame;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const FRAME_HEADER_BYTES = 5;

function frameHeader(kind: number, length: number): Buffer {
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(length, 1);
  return header;
}

/** Encode and validate a JSON control frame. */
export function encodeJsonFrame(message: LinkControlMessage | unknown): Buffer {
  const validated = validateControlMessage(message);
  const payload = Buffer.from(JSON.stringify(validated), "utf8");
  if (payload.length > LINK_MAX_CONTROL_FRAME) {
    throw new ProtocolError(
      `control frame payload ${payload.length} exceeds limit ${LINK_MAX_CONTROL_FRAME}`,
      "frame_too_large",
    );
  }
  return Buffer.concat([frameHeader(LINK_FRAME_JSON, payload.length), payload]);
}

export function validateBinaryChunk(chunk: BinaryChunk): BinaryChunk {
  if (!chunk || typeof chunk !== "object") throw new ProtocolError("binary chunk must be an object");
  const transferId: unknown = (chunk as { transferId?: unknown }).transferId;
  if (!isUuidString(transferId)) {
    throw new ProtocolError("binary chunk transferId must be a 36-character UUID");
  }
  const offset: unknown = (chunk as { offset?: unknown }).offset;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    throw new ProtocolError("binary chunk offset must be a non-negative safe integer");
  }
  const data: unknown = (chunk as { data?: unknown }).data;
  if (!Buffer.isBuffer(data)) {
    if (data instanceof Uint8Array) {
      return { transferId, offset, data: Buffer.from(data) };
    }
    throw new ProtocolError("binary chunk data must be bytes");
  }
  if (data.length > LINK_MAX_BINARY_FRAME - LINK_BINARY_HEADER_BYTES) {
    throw new ProtocolError(
      `binary chunk data ${data.length} exceeds limit ${LINK_MAX_BINARY_FRAME - LINK_BINARY_HEADER_BYTES}`,
      "frame_too_large",
    );
  }
  return { transferId, offset, data };
}

/** Encode a binary chunk frame: kind 'B' | length:u32 | uuid[36] | offset:u64 | data. */
export function encodeBinaryFrame(chunk: BinaryChunk): Buffer {
  const checked = validateBinaryChunk(chunk);
  const payload = Buffer.allocUnsafe(LINK_BINARY_HEADER_BYTES + checked.data.length);
  payload.write(checked.transferId, 0, 36, "ascii");
  payload.writeBigUInt64BE(BigInt(checked.offset), 36);
  checked.data.copy(payload, LINK_BINARY_HEADER_BYTES);
  return Buffer.concat([frameHeader(LINK_FRAME_BINARY, payload.length), payload]);
}

function decodeJsonPayload(payload: Buffer): LinkControlMessage {
  let text: string;
  try {
    text = UTF8_DECODER.decode(payload);
  } catch {
    throw new ProtocolError("JSON frame payload is not valid UTF-8", "invalid_utf8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ProtocolError("JSON frame payload is not valid JSON", "invalid_json");
  }
  return validateControlMessage(parsed);
}

function decodeBinaryPayload(payload: Buffer): BinaryChunk {
  if (payload.length < LINK_BINARY_HEADER_BYTES) {
    throw new ProtocolError("binary frame payload is shorter than the 44-byte header", "binary_header_too_short");
  }
  const transferId = payload.subarray(0, 36).toString("ascii");
  if (!isUuidString(transferId)) {
    throw new ProtocolError("binary frame transferId is not a UUID", "invalid_transfer_id");
  }
  const offsetBig = payload.readBigUInt64BE(36);
  if (offsetBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProtocolError("binary frame offset exceeds JavaScript safe integer range", "offset_too_large");
  }
  return {
    transferId,
    offset: Number(offsetBig),
    data: Buffer.from(payload.subarray(LINK_BINARY_HEADER_BYTES)),
  };
}

/**
 * Incremental decoder that enforces frame kinds, size limits, UTF-8, JSON,
 * control-message validation, and binary headers. Any violation throws
 * ProtocolError; callers must close the connection.
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  get bufferedBytes(): number {
    return this.buffer.length;
  }

  push(chunk: Uint8Array): LinkFrame[] {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    }
    const frames: LinkFrame[] = [];
    while (this.buffer.length >= FRAME_HEADER_BYTES) {
      const kind = this.buffer.readUInt8(0);
      if (kind !== LINK_FRAME_JSON && kind !== LINK_FRAME_BINARY) {
        throw new ProtocolError(`unknown frame kind 0x${kind.toString(16)}`, "unknown_frame_kind");
      }
      const length = this.buffer.readUInt32BE(1);
      const limit = kind === LINK_FRAME_JSON ? LINK_MAX_CONTROL_FRAME : LINK_MAX_BINARY_FRAME;
      if (length > limit) {
        throw new ProtocolError(`frame length ${length} exceeds limit ${limit}`, "frame_too_large");
      }
      const total = FRAME_HEADER_BYTES + length;
      if (this.buffer.length < total) break;
      const payload = this.buffer.subarray(FRAME_HEADER_BYTES, total);
      this.buffer = this.buffer.subarray(total);
      if (kind === LINK_FRAME_JSON) {
        frames.push({ kind: "J", message: decodeJsonPayload(payload) });
      } else {
        frames.push({ kind: "B", chunk: decodeBinaryPayload(payload) });
      }
    }
    return frames;
  }
}

/** Convenience helper for tests and one-shot fixture decoding. */
export function decodeFrames(bytes: Uint8Array): LinkFrame[] {
  const decoder = new FrameDecoder();
  return decoder.push(bytes);
}

/** Decode exactly one frame, rejecting trailing bytes. */
export function decodeSingleFrame(bytes: Uint8Array): LinkFrame {
  const decoder = new FrameDecoder();
  const frames = decoder.push(bytes);
  if (frames.length !== 1 || decoder.bufferedBytes !== 0) {
    throw new ProtocolError("expected exactly one complete frame", "trailing_bytes");
  }
  return frames[0];
}
