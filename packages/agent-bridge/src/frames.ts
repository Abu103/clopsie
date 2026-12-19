/** J-frame codec for Agent Bridge v1: kind:u8 | length:u32 | JSON payload. */

import { BridgeError } from "./errors.js";
import {
  BRIDGE_ALL_CAPABILITIES,
  BRIDGE_FRAME_HEADER_BYTES,
  BRIDGE_FRAME_JSON,
  BRIDGE_MAX_FRAME_BYTES,
  type BridgeMessage,
} from "./protocol.js";
import { validateBridgeMessage } from "./validation.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function frameHeader(kind: number, length: number): Buffer {
  const header = Buffer.allocUnsafe(BRIDGE_FRAME_HEADER_BYTES);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(length, 1);
  return header;
}

/** Encode and validate a bridge message as a single J frame. */
export function encodeBridgeFrame(message: BridgeMessage | unknown): Buffer {
  // Structural validation only: negotiated capability gating happens in the session.
  const validated = validateBridgeMessage(message, { capabilities: BRIDGE_ALL_CAPABILITIES });
  const payload = Buffer.from(JSON.stringify(validated), "utf8");
  if (payload.length > BRIDGE_MAX_FRAME_BYTES) {
    throw new BridgeError(
      "protocol_error",
      `bridge frame payload ${payload.length} exceeds limit ${BRIDGE_MAX_FRAME_BYTES}`,
      { reason: "frame_too_large" },
    );
  }
  return Buffer.concat([frameHeader(BRIDGE_FRAME_JSON, payload.length), payload]);
}

function decodeJsonPayload(payload: Buffer): BridgeMessage {
  let text: string;
  try {
    text = UTF8_DECODER.decode(payload);
  } catch {
    throw new BridgeError("protocol_error", "bridge frame payload is not valid UTF-8", {
      reason: "invalid_utf8",
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BridgeError("protocol_error", "bridge frame payload is not valid JSON", {
      reason: "invalid_json",
    });
  }
  // Decode structurally; the session re-validates against negotiated capabilities.
  return validateBridgeMessage(parsed, { capabilities: BRIDGE_ALL_CAPABILITIES });
}

/**
 * Incremental decoder for Agent Bridge v1 frames. Enforces frame kind, the
 * 1 MiB payload limit before buffering the body, fatal UTF-8, JSON parsing,
 * and strict message validation. Any violation throws BridgeError and the
 * caller must close the connection.
 */
export class BridgeFrameDecoder {
  private chunks: Buffer[] = [];
  private buffered = 0;

  get bufferedBytes(): number {
    return this.buffered;
  }

  private peekByte(index: number): number {
    let remaining = index;
    for (const chunk of this.chunks) {
      if (remaining < chunk.length) return chunk[remaining];
      remaining -= chunk.length;
    }
    throw new BridgeError("internal_error", "bridge decoder peek past buffered bytes");
  }

  private peekUInt32BE(offset: number): number {
    return (
      ((this.peekByte(offset) << 24) >>> 0) +
      (this.peekByte(offset + 1) << 16) +
      (this.peekByte(offset + 2) << 8) +
      this.peekByte(offset + 3)
    );
  }

  private takeBytes(count: number): Buffer {
    const output = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count) {
      const head = this.chunks[0];
      const remaining = count - written;
      if (head.length <= remaining) {
        head.copy(output, written);
        written += head.length;
        this.chunks.shift();
      } else {
        head.copy(output, written, 0, remaining);
        this.chunks[0] = head.subarray(remaining);
        written += remaining;
      }
    }
    this.buffered -= count;
    return output;
  }

  push(chunk: Uint8Array): BridgeMessage[] {
    if (chunk.length === 0) return [];
    this.chunks.push(Buffer.from(chunk));
    this.buffered += chunk.length;
    const messages: BridgeMessage[] = [];
    while (this.buffered >= BRIDGE_FRAME_HEADER_BYTES) {
      const kind = this.peekByte(0);
      if (kind !== BRIDGE_FRAME_JSON) {
        throw new BridgeError(
          "protocol_error",
          `unknown bridge frame kind 0x${kind.toString(16)}`,
          { reason: "unknown_frame_kind" },
        );
      }
      const length = this.peekUInt32BE(1);
      if (length === 0) {
        throw new BridgeError("protocol_error", "bridge frame payload is empty", {
          reason: "invalid_json",
        });
      }
      if (length > BRIDGE_MAX_FRAME_BYTES) {
        throw new BridgeError(
          "protocol_error",
          `bridge frame length ${length} exceeds limit ${BRIDGE_MAX_FRAME_BYTES}`,
          { reason: "frame_too_large" },
        );
      }
      const total = BRIDGE_FRAME_HEADER_BYTES + length;
      if (this.buffered < total) break;
      const frame = this.takeBytes(total);
      const payload = frame.subarray(BRIDGE_FRAME_HEADER_BYTES);
      messages.push(decodeJsonPayload(payload));
    }
    return messages;
  }
}

/** Decode a stream of frames into all complete messages. */
export function decodeBridgeFrames(bytes: Uint8Array): BridgeMessage[] {
  const decoder = new BridgeFrameDecoder();
  return decoder.push(bytes);
}

/** Decode exactly one frame and reject trailing or incomplete bytes. */
export function decodeSingleBridgeFrame(bytes: Uint8Array): BridgeMessage {
  const decoder = new BridgeFrameDecoder();
  const messages = decoder.push(bytes);
  if (messages.length === 1 && decoder.bufferedBytes === 0) return messages[0];
  if (messages.length === 0) {
    throw new BridgeError("protocol_error", "bridge frame is incomplete", {
      reason: "incomplete_frame",
    });
  }
  throw new BridgeError("protocol_error", "expected exactly one complete bridge frame", {
    reason: "trailing_bytes",
  });
}
