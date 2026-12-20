/** Validated framed stream over any duplex transport, with serialized writes. */

import type { Duplex } from "node:stream";
import { BridgeError, toBridgeError } from "./errors.js";
import { BridgeFrameDecoder, encodeBridgeFrame } from "./frames.js";
import type { BridgeMessage } from "./protocol.js";

/** Default cap on decoded messages buffered while the reader is busy. */
export const BRIDGE_MAX_QUEUED_MESSAGES = 1024;

export interface BridgeFrameStreamOptions {
  /**
   * Maximum decoded messages buffered before the stream is failed. The peer
   * must not be able to grow PC memory without bound by sending frames faster
   * than the session consumes them (default BRIDGE_MAX_QUEUED_MESSAGES).
   */
  maxQueuedMessages?: number;
}

export class BridgeFrameStream {
  private readonly readable: Duplex;
  private readonly writable: Duplex;
  private readonly decoder = new BridgeFrameDecoder();
  private readonly queue: BridgeMessage[] = [];
  private readonly maxQueuedMessages: number;
  private waiter: { resolve: (message: BridgeMessage) => void; reject: (error: Error) => void } | null = null;
  private closedError: BridgeError | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(readable: Duplex, writable: Duplex = readable, options: BridgeFrameStreamOptions = {}) {
    const maxQueuedMessages = options.maxQueuedMessages ?? BRIDGE_MAX_QUEUED_MESSAGES;
    if (!Number.isInteger(maxQueuedMessages) || maxQueuedMessages < 1) {
      throw new BridgeError("invalid_argument", "maxQueuedMessages must be a positive integer");
    }
    this.maxQueuedMessages = maxQueuedMessages;
    this.readable = readable;
    this.writable = writable;
    readable.on("data", this.onData);
    readable.on("end", this.onClose);
    readable.on("close", this.onClose);
    readable.on("error", this.onStreamError);
    writable.on("error", this.onStreamError);
    writable.on("close", this.onClose);
  }

  get closed(): boolean {
    return this.closedError !== null;
  }

  private readonly onData = (chunk: Buffer | string) => {
    if (this.closedError !== null) return;
    try {
      const messages = this.decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      for (const message of messages) this.deliver(message);
    } catch (error) {
      this.fail(toBridgeError(error, "protocol_error"), true);
    }
  };

  private readonly onClose = () => {
    if (this.closedError === null) {
      this.closedError = new BridgeError("connection_closed", "bridge connection closed");
    }
    this.rejectWaiter(this.closedError);
  };

  private readonly onStreamError = (error: Error) => {
    this.fail(
      new BridgeError("connection_closed", `bridge stream error: ${error.message}`, {
        reason: "stream_error",
        cause: error,
      }),
      true,
    );
  };

  private deliver(message: BridgeMessage): void {
    if (this.waiter !== null) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(message);
      return;
    }
    if (this.queue.length >= this.maxQueuedMessages) {
      this.fail(
        new BridgeError(
          "protocol_error",
          `bridge frame queue exceeded ${this.maxQueuedMessages} messages`,
          { reason: "queue_overflow" },
        ),
        true,
      );
      return;
    }
    this.queue.push(message);
  }

  private rejectWaiter(error: Error): void {
    if (this.waiter === null) return;
    const waiter = this.waiter;
    this.waiter = null;
    waiter.reject(error);
  }

  private fail(error: BridgeError, destroy: boolean): void {
    if (this.closedError !== null) return;
    this.closedError = error;
    this.rejectWaiter(error);
    if (destroy) this.destroyStreams(error);
  }

  nextMessage(): Promise<BridgeMessage> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift() as BridgeMessage);
    if (this.closedError !== null) return Promise.reject(this.closedError);
    if (this.waiter !== null) {
      return Promise.reject(
        new BridgeError("internal_error", "concurrent bridge frame readers are not supported"),
      );
    }
    return new Promise<BridgeMessage>((resolvePromise, rejectPromise) => {
      this.waiter = { resolve: resolvePromise, reject: rejectPromise };
    });
  }

  private writeFrame(frame: Buffer): Promise<void> {
    if (this.closedError !== null) return Promise.reject(this.closedError);
    if (this.writable.destroyed || this.writable.writableEnded) {
      return Promise.reject(new BridgeError("connection_closed", "bridge connection is not writable"));
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      try {
        this.writable.write(frame, (error?: Error | null) => {
          if (error) {
            rejectPromise(
              new BridgeError("connection_closed", `bridge write failed: ${error.message}`, {
                reason: "write_failed",
                cause: error,
              }),
            );
          } else {
            resolvePromise();
          }
        });
      } catch (error) {
        const mapped = toBridgeError(error, "connection_closed");
        rejectPromise(mapped);
      }
    });
  }

  send(message: BridgeMessage): Promise<void> {
    const task = this.writeChain.then(() => this.writeFrame(encodeBridgeFrame(message)));
    this.writeChain = task.catch(() => {});
    return task;
  }

  /** Wait for queued writes to flush, then close the stream. */
  async end(): Promise<void> {
    await this.writeChain.catch(() => {});
    this.markClosed(new BridgeError("connection_closed", "bridge connection closed"));
    this.dispose();
    try {
      if (!this.writable.writableEnded) this.writable.end();
    } catch {
      // Ignore end races.
    }
  }

  close(error?: Error): void {
    this.markClosed(
      error instanceof BridgeError
        ? error
        : error
          ? toBridgeError(error, "connection_closed")
          : new BridgeError("connection_closed", "bridge connection closed"),
    );
    this.dispose();
    this.destroyStreams();
  }

  destroy(error?: Error): void {
    this.close(error);
  }

  private markClosed(error: BridgeError): void {
    if (this.closedError === null) this.closedError = error;
    this.rejectWaiter(this.closedError);
  }

  private destroyStreams(error?: Error): void {
    try {
      this.readable.destroy(error);
    } catch {
      // Ignore destroy races.
    }
    if ((this.writable as unknown) !== (this.readable as unknown)) {
      try {
        this.writable.destroy(error);
      } catch {
        // Ignore destroy races.
      }
    }
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.readable.off("data", this.onData);
    this.readable.off("end", this.onClose);
    this.readable.off("close", this.onClose);
    this.readable.off("error", this.onStreamError);
    this.writable.off("error", this.onStreamError);
    this.writable.off("close", this.onClose);
  }
}
