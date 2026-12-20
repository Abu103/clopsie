import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { BridgeFrameStream } from "../src/frame-stream.js";
import { encodeBridgeFrame } from "../src/frames.js";
import { validateBridgeMessage } from "../src/validation.js";
import { delay } from "./helpers.js";

describe("BridgeFrameStream bounded queue", () => {
  it("fails the stream instead of buffering past maxQueuedMessages", async () => {
    const readable = new PassThrough();
    const writable = new PassThrough();
    const stream = new BridgeFrameStream(readable, writable, { maxQueuedMessages: 2 });
    const frame = (nonce: string) => encodeBridgeFrame(validateBridgeMessage({ type: "ping", nonce }));
    readable.write(frame("one"));
    readable.write(frame("two"));
    readable.write(frame("three"));
    await delay(10);
    expect((await stream.nextMessage()).type).toBe("ping");
    expect((await stream.nextMessage()).type).toBe("ping");
    await expect(stream.nextMessage()).rejects.toMatchObject({
      code: "protocol_error",
      reason: "queue_overflow",
    });
    expect(stream.closed).toBe(true);
  });
});
