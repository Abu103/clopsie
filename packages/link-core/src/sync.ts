/** Framed connection wrapper, handshake, resumable transfer engine, and text messages. */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, stat, statfs, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { deferred, withTimeout, type Deferred } from "./async.js";
import { validateControlMessage } from "./control.js";
import {
  ConnectionError,
  LinkError,
  PathValidationError,
  ProtocolError,
  TransferError,
} from "./errors.js";
import { isValidSha256, normalizeSha256 } from "./fingerprint.js";
import { encodeBinaryFrame, encodeJsonFrame, FrameDecoder, type LinkFrame } from "./frames.js";
import {
  commitPartFile,
  ensureDirectoryWithin,
  resolvePathWithin,
  sanitizeFileName,
  validateBundleMemberName,
} from "./paths.js";
import {
  LINK_DEFAULT_CHUNK_SIZE,
  LINK_MAX_BINARY_DATA,
  LINK_MAX_TEXT_BYTES,
  LINK_PROTOCOL_VERSION,
  type AcceptMessage,
  type CompleteMessage,
  type DoneMessage,
  type HelloMessage,
  type LinkControlMessage,
  type LinkDevice,
  type OfferMessage,
  type TextMessage,
} from "./protocol.js";

function toError(value: unknown): Error {
  return value instanceof Error ? value : new LinkError("unknown_error", String(value));
}

/** Default cap for a single incoming transfer (1 GiB) when the receiver sets none. */
export const LINK_DEFAULT_MAX_TRANSFER_BYTES = 1024 * 1024 * 1024;
/** Default number of incoming offers that may be in flight at once. */
export const LINK_DEFAULT_MAX_PENDING_OFFERS = 8;
/** Free space kept untouched on the destination volume when admitting a transfer. */
export const LINK_DEFAULT_MIN_FREE_DISK_BYTES = 64 * 1024 * 1024;

/**
 * Free bytes on the volume holding `path`, or null when it cannot be measured.
 * The destination directory may not exist yet, so walk up to the nearest
 * existing ancestor before giving up.
 */
async function availableDiskBytes(path: string): Promise<number | null> {
  let current = resolve(path);
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const stats = await statfs(current);
      return stats.bavail * stats.bsize;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
  return null;
}

/** Validated framed stream over any duplex socket or test stream. */
export class FrameStream {
  private readonly readable: Readable;
  private readonly writable: Writable;
  private readonly decoder = new FrameDecoder();
  private readonly queue: LinkFrame[] = [];
  private waiter: { resolve: (frame: LinkFrame) => void; reject: (error: Error) => void } | null = null;
  private closedError: Error | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly onError?: (error: Error) => void;
  private disposed = false;

  private readonly onData = (chunk: Buffer | string) => {
    if (this.closedError) return;
    try {
      const frames = this.decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      for (const frame of frames) this.deliver(frame);
    } catch (error) {
      this.fail(toError(error));
    }
  };

  private readonly onClose = () => {
    if (!this.closedError) this.closedError = new ConnectionError("connection closed", "connection_closed");
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(this.closedError);
    }
  };

  private readonly onStreamError = (error: Error) => {
    this.fail(new ConnectionError(`stream error: ${error.message}`, "stream_error"));
  };

  constructor(readable: Readable, writable: Writable, options: { onError?: (error: Error) => void } = {}) {
    this.readable = readable;
    this.writable = writable;
    this.onError = options.onError;
    readable.on("data", this.onData);
    readable.on("end", this.onClose);
    readable.on("close", this.onClose);
    readable.on("error", this.onStreamError);
    writable.on("error", this.onStreamError);
    writable.on("close", this.onClose);
  }

  private deliver(frame: LinkFrame): void {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.resolve(frame);
    } else {
      this.queue.push(frame);
    }
  }

  private fail(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(error);
    }
    this.onError?.(error);
  }

  nextFrame(): Promise<LinkFrame> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift() as LinkFrame);
    if (this.closedError) return Promise.reject(this.closedError);
    if (this.waiter) return Promise.reject(new LinkError("stream_busy", "concurrent frame readers are not supported"));
    return new Promise<LinkFrame>((resolvePromise, rejectPromise) => {
      this.waiter = { resolve: resolvePromise, reject: rejectPromise };
    });
  }

  async sendControl(message: LinkControlMessage): Promise<void> {
    await this.write(encodeJsonFrame(message));
  }

  async sendBinary(transferId: string, offset: number, data: Buffer): Promise<void> {
    await this.write(encodeBinaryFrame({ transferId, offset, data }));
  }

  private write(buffer: Buffer): Promise<void> {
    const task = this.writeChain.then(
      () =>
        new Promise<void>((resolvePromise, rejectPromise) => {
          if (this.closedError) {
            rejectPromise(this.closedError);
            return;
          }
          if (this.writable.destroyed || this.writable.writableEnded) {
            rejectPromise(new ConnectionError("connection is not writable", "connection_closed"));
            return;
          }
          try {
            this.writable.write(buffer, (error) => {
              if (error) rejectPromise(new ConnectionError(`write failed: ${error.message}`, "write_failed"));
              else resolvePromise();
            });
          } catch (error) {
            rejectPromise(new ConnectionError(`write failed: ${toError(error).message}`, "write_failed"));
          }
        }),
    );
    this.writeChain = task.catch(() => {});
    return task;
  }

  close(): void {
    this.markClosed();
    this.dispose();
    this.destroyStreams();
  }

  /** Wait for queued writes to flush, then gracefully end the writable side. */
  async end(): Promise<void> {
    await this.writeChain.catch(() => {});
    this.markClosed();
    this.dispose();
    try {
      if (!this.writable.writableEnded) this.writable.end();
    } catch {
      // ignore end races
    }
  }

  destroy(error?: Error): void {
    this.markClosed();
    this.dispose();
    this.destroyStreams(error);
  }

  private markClosed(): void {
    if (!this.closedError) this.closedError = new ConnectionError("connection closed", "connection_closed");
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter.reject(this.closedError);
    }
  }

  private destroyStreams(error?: Error): void {
    try {
      this.readable.destroy(error);
    } catch {
      // ignore destroy races
    }
    if ((this.writable as unknown) !== (this.readable as unknown)) {
      try {
        this.writable.destroy(error);
      } catch {
        // ignore destroy races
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

export const LINK_DEFAULT_CAPABILITIES = ["text", "file", "bundle", "resume"] as const;

/** Exchange the mandatory first `hello` message on a fresh framed stream. */
export async function exchangeHello(
  stream: FrameStream,
  device: LinkDevice,
  options: { capabilities?: readonly string[]; timeoutMs?: number } = {},
): Promise<HelloMessage> {
  const hello: HelloMessage = {
    type: "hello",
    protocol: LINK_PROTOCOL_VERSION,
    device,
    capabilities: [...(options.capabilities ?? LINK_DEFAULT_CAPABILITIES)],
  };
  const responsePromise = withTimeout(stream.nextFrame(), options.timeoutMs ?? 8000, "timed out waiting for hello");
  await stream.sendControl(hello);
  const frame = await responsePromise;
  if (frame.kind !== "J") throw new ProtocolError("expected hello JSON frame as first frame", "unexpected_frame");
  if (frame.message.type !== "hello") {
    throw new ProtocolError(`expected hello first, got ${frame.message.type}`, "unexpected_message");
  }
  return frame.message;
}

export interface CompletedTransferRecord {
  offer: OfferMessage;
  path: string;
  completedAt: number;
}

/** Shared, per-node transfer completion ledger for idempotent re-offers after drops. */
export class TransferLedger {
  private readonly records = new Map<string, CompletedTransferRecord>();

  get(transferId: string): CompletedTransferRecord | undefined {
    return this.records.get(transferId);
  }

  set(record: CompletedTransferRecord): void {
    this.records.set(record.offer.transferId, record);
  }

  list(): CompletedTransferRecord[] {
    return [...this.records.values()];
  }

  clear(): void {
    this.records.clear();
  }
}

export interface CompletedTransferEvent {
  transferId: string;
  offer: OfferMessage;
  path: string;
  bundleId?: string;
  completedAt: number;
}

export interface CancelEvent {
  transferId: string;
  reason: string;
}

export function sameOffer(left: OfferMessage, right: OfferMessage): boolean {
  return (
    left.transferId === right.transferId &&
    left.name === right.name &&
    left.size === right.size &&
    normalizeSha256(left.sha256) === normalizeSha256(right.sha256) &&
    left.kind === right.kind &&
    left.bundleId === right.bundleId
  );
}

export interface SyncSessionOptions {
  destinationDir: string;
  remoteDevice?: LinkDevice;
  autoAccept?: boolean | ((offer: OfferMessage, remoteDevice?: LinkDevice) => boolean | Promise<boolean>);
  maxTransferBytes?: number;
  /** Maximum incoming offers held open at once (default 8). */
  maxPendingOffers?: number;
  /** Free space kept untouched on the destination volume (default 64 MiB). */
  minFreeDiskBytes?: number;
  /** Free-space probe override, mainly for tests; defaults to statfs(destinationDir). */
  freeDiskBytes?: () => Promise<number>;
  ledger?: TransferLedger;
  onText?: (message: TextMessage) => void;
  onTransfer?: (event: CompletedTransferEvent) => void;
  onCancel?: (event: CancelEvent) => void;
  onError?: (error: Error) => void;
  chunkSize?: number;
  controlTimeoutMs?: number;
  now?: () => number;
}

interface OutgoingTransfer {
  offer: OfferMessage;
  state: "offered" | "accepted" | "completing" | "done";
  accepted: Deferred<AcceptMessage>;
  finished: Deferred<DoneMessage>;
}

interface IncomingTransfer {
  offer: OfferMessage;
  mode: "active" | "completed";
  partPath: string;
  finalDir: string;
  desiredName: string;
  handle: FileHandle | null;
  acceptedOffset: number;
  expectedOffset: number;
  completedPath?: string;
}

export interface SendTransferInput {
  transferId?: string;
  path?: string;
  buffer?: Buffer;
  name?: string;
  kind?: "file" | "bundle-member";
  bundleId?: string;
  sha256?: string;
  chunkSize?: number;
}

export interface SendTransferResult {
  transferId: string;
  name: string;
  size: number;
  sha256: string;
  kind: "file" | "bundle-member";
  bundleId?: string;
  path?: string;
  bytesSent: number;
  resumedFrom: number;
}

export async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", () => resolvePromise());
  });
  return hash.digest("hex");
}

/**
 * Symmetric post-handshake Link v1 session: runs ping/pong, text messages,
 * offer/accept/chunk/complete/done transfers, resume from .part files, and
 * SHA-256 verification with atomic conflict-safe commits.
 */
export class SyncSession {
  readonly stream: FrameStream;
  readonly options: SyncSessionOptions;
  readonly ledger: TransferLedger;
  remoteDevice?: LinkDevice;
  private readonly chunkSize: number;
  private readonly controlTimeoutMs: number;
  private readonly maxTransferBytes: number;
  private readonly maxPendingOffers: number;
  private readonly minFreeDiskBytes: number;
  private readonly now: () => number;
  private readonly outgoing = new Map<string, OutgoingTransfer>();
  private readonly incoming = new Map<string, IncomingTransfer>();
  private readonly pings = new Map<
    string,
    {
      resolve: (value: { nonce: string; sentAt: number; rttMs: number }) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
      sentAt: number;
    }
  >();
  private started = false;
  private closed = false;
  private loopPromise: Promise<void> | null = null;

  constructor(stream: FrameStream, options: SyncSessionOptions) {
    this.stream = stream;
    this.options = options;
    this.ledger = options.ledger ?? new TransferLedger();
    this.remoteDevice = options.remoteDevice;
    this.now = options.now ?? (() => Date.now());
    this.controlTimeoutMs = options.controlTimeoutMs ?? 60_000;
    this.maxTransferBytes = options.maxTransferBytes ?? LINK_DEFAULT_MAX_TRANSFER_BYTES;
    this.maxPendingOffers = options.maxPendingOffers ?? LINK_DEFAULT_MAX_PENDING_OFFERS;
    this.minFreeDiskBytes = options.minFreeDiskBytes ?? LINK_DEFAULT_MIN_FREE_DISK_BYTES;
    const chunkSize = options.chunkSize ?? LINK_DEFAULT_CHUNK_SIZE;
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > LINK_MAX_BINARY_DATA) {
      throw new LinkError("invalid_chunk_size", `chunkSize must be between 1 and ${LINK_MAX_BINARY_DATA}`);
    }
    this.chunkSize = chunkSize;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.loopPromise = this.readLoop();
  }

  async close(): Promise<void> {
    this.shutdown(new ConnectionError("session closed", "closed"), false);
    this.stream.close();
  }

  private async readLoop(): Promise<void> {
    try {
      while (!this.closed) {
        const frame = await this.stream.nextFrame();
        await this.handleFrame(frame);
      }
    } catch (error) {
      await this.handleFatal(toError(error));
    }
  }

  private async handleFatal(error: Error): Promise<void> {
    if (this.closed) return;
    if (error instanceof ProtocolError) {
      try {
        await withTimeout(
          this.stream.sendControl({ type: "error", code: error.code, message: error.message }),
          500,
          "timed out writing protocol error",
        );
      } catch {
        // Best-effort error notification before closing the connection.
      }
    }
    this.shutdown(error, true);
    this.stream.close();
  }

  private shutdown(error: Error, notify: boolean): void {
    if (this.closed) return;
    this.closed = true;
    for (const outgoing of this.outgoing.values()) {
      outgoing.accepted.reject(error);
      outgoing.finished.reject(error);
    }
    this.outgoing.clear();
    for (const ping of this.pings.values()) {
      clearTimeout(ping.timer);
      ping.reject(error);
    }
    this.pings.clear();
    for (const incoming of this.incoming.values()) {
      if (incoming.handle) {
        void incoming.handle.close().catch(() => {});
        incoming.handle = null;
      }
    }
    this.incoming.clear();
    if (notify) this.options.onError?.(error);
  }

  private async handleFrame(frame: LinkFrame): Promise<void> {
    if (frame.kind === "J") {
      await this.dispatchControl(frame.message);
    } else {
      await this.handleChunk(frame.chunk);
    }
  }

  private async dispatchControl(message: LinkControlMessage): Promise<void> {
    switch (message.type) {
      case "ping":
        await this.stream.sendControl({ type: "pong", nonce: message.nonce, sentAt: message.sentAt });
        return;
      case "pong": {
        const pending = this.pings.get(message.nonce);
        if (!pending) return;
        this.pings.delete(message.nonce);
        clearTimeout(pending.timer);
        pending.resolve({ nonce: message.nonce, sentAt: pending.sentAt, rttMs: Math.max(0, Date.now() - pending.sentAt) });
        return;
      }
      case "text":
        this.options.onText?.(message);
        return;
      case "hello":
        throw new ProtocolError("unexpected hello after handshake", "unexpected_message");
      case "pair.request":
      case "pair.accept":
      case "pair.reject":
        throw new ProtocolError("pairing message received on an established session", "unexpected_message");
      case "offer":
        await this.handleOffer(message);
        return;
      case "accept":
        this.handleAccept(message);
        return;
      case "reject":
        this.rejectOutgoing(message.transferId, new TransferError("rejected", message.reason, message.transferId));
        return;
      case "complete":
        await this.handleComplete(message);
        return;
      case "done":
        this.handleDone(message);
        return;
      case "cancel":
        this.handleCancel(message);
        return;
      case "error":
        this.handleErrorMessage(message);
        return;
      default:
        throw new ProtocolError("unsupported control message", "unexpected_message");
    }
  }

  private rejectOutgoing(transferId: string, error: Error): void {
    const outgoing = this.outgoing.get(transferId);
    if (!outgoing) return;
    if (outgoing.state === "offered") outgoing.accepted.reject(error);
    else outgoing.finished.reject(error);
  }

  private handleAccept(message: AcceptMessage): void {
    const outgoing = this.outgoing.get(message.transferId);
    if (!outgoing || outgoing.state !== "offered") {
      throw new ProtocolError(`unexpected accept for transfer ${message.transferId}`, "unexpected_accept");
    }
    if (message.offset < 0 || message.offset > outgoing.offer.size) {
      throw new ProtocolError(`accept offset ${message.offset} is outside offered size ${outgoing.offer.size}`, "invalid_offset");
    }
    outgoing.state = "accepted";
    outgoing.accepted.resolve(message);
  }

  private handleDone(message: DoneMessage): void {
    const outgoing = this.outgoing.get(message.transferId);
    if (!outgoing || outgoing.state !== "completing") {
      throw new ProtocolError(`unexpected done for transfer ${message.transferId}`, "unexpected_done");
    }
    outgoing.state = "done";
    outgoing.finished.resolve(message);
  }

  private handleErrorMessage(message: { code: string; message: string; transferId?: string }): void {
    const error = new TransferError(message.code, message.message, message.transferId);
    if (message.transferId) {
      this.rejectOutgoing(message.transferId, error);
      return;
    }
    this.options.onError?.(error);
  }

  private handleCancel(message: { transferId: string; reason: string }): void {
    const error = new TransferError("cancelled", message.reason, message.transferId);
    this.rejectOutgoing(message.transferId, error);
    const incoming = this.incoming.get(message.transferId);
    if (incoming) {
      if (incoming.handle) {
        void incoming.handle.close().catch(() => {});
        incoming.handle = null;
      }
      this.incoming.delete(message.transferId);
    }
    this.options.onCancel?.({ transferId: message.transferId, reason: message.reason });
  }

  /** Send a ping and measure round-trip latency in milliseconds. */
  ping(timeoutMs = 2000): Promise<{ nonce: string; sentAt: number; rttMs: number }> {
    const nonce = randomUUID();
    const sentAt = Date.now();
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!this.pings.delete(nonce)) return;
        rejectPromise(new LinkError("ping_timeout", "timed out waiting for pong"));
      }, timeoutMs);
      this.pings.set(nonce, {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer,
        sentAt,
      });
      this.stream.sendControl({ type: "ping", nonce, sentAt }).catch((error) => {
        const pending = this.pings.get(nonce);
        if (!pending) return;
        this.pings.delete(nonce);
        clearTimeout(pending.timer);
        rejectPromise(toError(error));
      });
    });
  }

  async sendText(body: string): Promise<TextMessage> {
    if (typeof body !== "string") throw new LinkError("invalid_text", "text body must be a string");
    if (Buffer.byteLength(body, "utf8") > LINK_MAX_TEXT_BYTES) {
      throw new LinkError("text_too_large", `text body exceeds ${LINK_MAX_TEXT_BYTES} UTF-8 bytes`);
    }
    const message: TextMessage = { type: "text", id: randomUUID(), body, sentAt: Date.now() };
    await this.stream.sendControl(message);
    return message;
  }

  async sendFile(input: SendTransferInput): Promise<SendTransferResult> {
    if ((input.path === undefined) === (input.buffer === undefined)) {
      throw new LinkError("invalid_source", "provide exactly one of path or buffer");
    }
    let size: number;
    let sha256: string;
    let name: string;
    const sourceBuffer = input.buffer;
    if (sourceBuffer !== undefined) {
      size = sourceBuffer.length;
      sha256 = input.sha256 ? normalizeSha256(input.sha256) : createHash("sha256").update(sourceBuffer).digest("hex");
      name = input.name ?? "file.bin";
    } else {
      const filePath = input.path as string;
      const info = await stat(filePath);
      if (!info.isFile()) throw new LinkError("invalid_source", `not a regular file: ${filePath}`);
      size = info.size;
      sha256 = input.sha256 ? normalizeSha256(input.sha256) : await hashFileSha256(filePath);
      name = input.name ?? basename(filePath);
    }
    if (!isValidSha256(sha256)) throw new LinkError("invalid_sha256", "invalid SHA-256 digest");
    const transferId = input.transferId ?? randomUUID();
    const kind = input.kind ?? "file";
    if (kind === "bundle-member" && !input.bundleId) {
      throw new LinkError("invalid_offer", "bundle-member transfer requires bundleId");
    }
    const offerCandidate: OfferMessage = {
      type: "offer",
      transferId,
      name,
      size,
      sha256,
      kind,
      ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
    };
    const validated = validateControlMessage(offerCandidate);
    if (validated.type !== "offer") throw new ProtocolError("internal offer validation failed");
    const offer = validated;
    if (this.outgoing.has(transferId)) throw new LinkError("duplicate_transfer", `transfer ${transferId} is already active`);

    const chunkSize = input.chunkSize ?? this.chunkSize;
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > LINK_MAX_BINARY_DATA) {
      throw new LinkError("invalid_chunk_size", `chunkSize must be between 1 and ${LINK_MAX_BINARY_DATA}`);
    }
    const outgoing: OutgoingTransfer = {
      offer,
      state: "offered",
      accepted: deferred<AcceptMessage>(),
      finished: deferred<DoneMessage>(),
    };
    this.outgoing.set(transferId, outgoing);

    let sentFrom = 0;
    let sent = 0;
    let handle: FileHandle | null = null;
    try {
      await this.stream.sendControl(offer);
      const accept = await withTimeout(
        outgoing.accepted.promise,
        this.controlTimeoutMs,
        `timed out waiting for accept of transfer ${transferId}`,
      );
      sentFrom = accept.offset;
      sent = sentFrom;
      if (sourceBuffer !== undefined) {
        while (sent < size) {
          const length = Math.min(chunkSize, size - sent);
          const chunk = sourceBuffer.subarray(sent, sent + length);
          await this.stream.sendBinary(transferId, sent, chunk);
          sent += length;
        }
      } else {
        handle = await open(input.path as string, "r");
        const scratch = Buffer.allocUnsafe(chunkSize);
        while (sent < size) {
          const want = Math.min(chunkSize, size - sent);
          const { bytesRead } = await handle.read(scratch, 0, want, sent);
          if (bytesRead <= 0) throw new ConnectionError("source file ended before the offered size", "short_source");
          await this.stream.sendBinary(transferId, sent, scratch.subarray(0, bytesRead));
          sent += bytesRead;
        }
      }
      outgoing.state = "completing";
      const complete: CompleteMessage = { type: "complete", transferId, sha256 };
      await this.stream.sendControl(complete);
      const done = await withTimeout(
        outgoing.finished.promise,
        this.controlTimeoutMs,
        `timed out waiting for done of transfer ${transferId}`,
      );
      return {
        transferId,
        name,
        size,
        sha256,
        kind,
        ...(offer.bundleId !== undefined ? { bundleId: offer.bundleId } : {}),
        ...(done.path !== undefined ? { path: done.path } : {}),
        bytesSent: sent - sentFrom,
        resumedFrom: sentFrom,
      };
    } finally {
      if (handle) await handle.close().catch(() => {});
      this.outgoing.delete(transferId);
    }
  }

  private async handleOffer(offer: OfferMessage): Promise<void> {
    const sendReject = async (reason: string) => {
      await this.stream.sendControl({ type: "reject", transferId: offer.transferId, reason });
    };
    if (offer.size > this.maxTransferBytes) {
      await sendReject("transfer_too_large");
      return;
    }
    if (this.incoming.size >= this.maxPendingOffers) {
      await sendReject("too_many_pending_offers");
      return;
    }
    const freeBytes = this.options.freeDiskBytes
      ? await this.options.freeDiskBytes().catch(() => null)
      : await availableDiskBytes(this.options.destinationDir);
    if (freeBytes !== null && freeBytes < offer.size + this.minFreeDiskBytes) {
      await sendReject("insufficient_space");
      return;
    }
    const decision = this.options.autoAccept ?? false;
    let accepted = true;
    try {
      accepted = typeof decision === "function" ? await decision(offer, this.remoteDevice) : decision;
    } catch {
      accepted = false;
    }
    if (!accepted) {
      await sendReject("declined");
      return;
    }

    const existingLedger = this.ledger.get(offer.transferId);
    if (existingLedger) {
      if (!sameOffer(existingLedger.offer, offer)) {
        await sendReject("transfer_id_conflict");
        return;
      }
      const existingIncoming = this.incoming.get(offer.transferId);
      if (!existingIncoming) {
        this.incoming.set(offer.transferId, {
          offer,
          mode: "completed",
          partPath: "",
          finalDir: "",
          desiredName: "",
          handle: null,
          acceptedOffset: offer.size,
          expectedOffset: offer.size,
          completedPath: existingLedger.path,
        });
      }
      await this.stream.sendControl({ type: "accept", transferId: offer.transferId, offset: offer.size });
      return;
    }

    let partDir: string;
    let finalDir: string;
    let desiredName: string;
    try {
      await mkdir(this.options.destinationDir, { recursive: true });
      if (offer.kind === "bundle-member") {
        if (!offer.bundleId) {
          await sendReject("invalid_bundle");
          return;
        }
        const relative = validateBundleMemberName(offer.name);
        const bundleDir = await ensureDirectoryWithin(this.options.destinationDir, offer.bundleId);
        const segments = relative.split("/");
        desiredName = segments.pop() as string;
        finalDir = segments.length > 0 ? await ensureDirectoryWithin(bundleDir, segments.join("/")) : bundleDir;
        partDir = bundleDir;
      } else {
        desiredName = sanitizeFileName(offer.name);
        finalDir = resolve(this.options.destinationDir);
        partDir = finalDir;
      }
    } catch (error) {
      if (error instanceof PathValidationError) {
        await sendReject("invalid_name");
        return;
      }
      await sendReject("destination_error");
      return;
    }

    const partPath = join(partDir, `.clopsie-${offer.transferId}.part`);
    const existingIncoming = this.incoming.get(offer.transferId);
    if (existingIncoming) {
      if (!sameOffer(existingIncoming.offer, offer)) {
        await sendReject("transfer_id_conflict");
        return;
      }
      await this.stream.sendControl({
        type: "accept",
        transferId: offer.transferId,
        offset: existingIncoming.expectedOffset,
      });
      return;
    }

    let offset = 0;
    try {
      const info = await stat(partPath);
      if (!info.isFile()) {
        await sendReject("part_conflict");
        return;
      }
      if (info.size > offer.size) {
        await sendReject("part_exceeds_offer");
        return;
      }
      offset = info.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        await sendReject("part_unreadable");
        return;
      }
    }

    let handle: FileHandle;
    try {
      handle = await open(partPath, offset > 0 ? "r+" : "w+", 0o600);
    } catch {
      await sendReject("part_unwritable");
      return;
    }

    this.incoming.set(offer.transferId, {
      offer,
      mode: "active",
      partPath,
      finalDir,
      desiredName,
      handle,
      acceptedOffset: offset,
      expectedOffset: offset,
    });
    await this.stream.sendControl({ type: "accept", transferId: offer.transferId, offset });
  }

  private async handleChunk(chunk: { transferId: string; offset: number; data: Buffer }): Promise<void> {
    const incoming = this.incoming.get(chunk.transferId);
    if (!incoming) {
      throw new ProtocolError(`binary chunk for unknown transfer ${chunk.transferId}`, "unknown_transfer");
    }
    if (incoming.mode === "completed") {
      throw new ProtocolError("binary chunk received for an already completed transfer", "unexpected_chunk");
    }
    if (chunk.offset < incoming.acceptedOffset) {
      throw new ProtocolError(
        `chunk offset ${chunk.offset} is lower than accepted offset ${incoming.acceptedOffset}`,
        "chunk_offset_before_accepted",
      );
    }
    if (chunk.offset !== incoming.expectedOffset) {
      throw new ProtocolError(
        `chunk offset ${chunk.offset} does not match expected offset ${incoming.expectedOffset}`,
        "chunk_offset_mismatch",
      );
    }
    if (chunk.offset + chunk.data.length > incoming.offer.size) {
      throw new ProtocolError("binary chunk exceeds offered size", "chunk_exceeds_offer");
    }
    if (!incoming.handle) {
      throw new ProtocolError("incoming transfer is missing its part file", "missing_part");
    }
    const { bytesWritten } = await incoming.handle.write(chunk.data, 0, chunk.data.length, chunk.offset);
    if (bytesWritten !== chunk.data.length) {
      throw new ConnectionError("short write to .part file", "part_write_failed");
    }
    incoming.expectedOffset += chunk.data.length;
  }

  private async handleComplete(message: CompleteMessage): Promise<void> {
    const incoming = this.incoming.get(message.transferId);
    if (!incoming) {
      throw new ProtocolError(`complete for unknown transfer ${message.transferId}`, "unknown_transfer");
    }
    if (incoming.mode === "completed") {
      if (normalizeSha256(message.sha256) !== normalizeSha256(incoming.offer.sha256)) {
        await this.stream.sendControl({
          type: "error",
          code: "sha256_mismatch",
          message: "complete digest does not match committed offer",
          transferId: message.transferId,
        });
        return;
      }
      const path = incoming.completedPath ?? "";
      this.incoming.delete(message.transferId);
      await this.stream.sendControl({ type: "done", transferId: message.transferId, path });
      return;
    }
    if (incoming.handle) {
      await incoming.handle.close().catch(() => {});
      incoming.handle = null;
    }
    const failTransfer = async (code: string, text: string, deletePart: boolean) => {
      this.incoming.delete(message.transferId);
      if (deletePart) await unlink(incoming.partPath).catch(() => {});
      await this.stream.sendControl({ type: "error", code, message: text, transferId: message.transferId });
    };
    if (normalizeSha256(message.sha256) !== normalizeSha256(incoming.offer.sha256)) {
      await failTransfer("sha256_mismatch", "complete digest does not match offer", true);
      return;
    }
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(incoming.partPath);
    } catch {
      await failTransfer("missing_part", "part file is missing at completion", false);
      return;
    }
    if (info.size !== incoming.offer.size) {
      await failTransfer("size_mismatch", `received ${info.size} bytes, expected ${incoming.offer.size}`, true);
      return;
    }
    let actualSha: string;
    try {
      actualSha = await hashFileSha256(incoming.partPath);
    } catch {
      await failTransfer("hash_failed", "could not hash part file", false);
      return;
    }
    if (actualSha !== normalizeSha256(incoming.offer.sha256)) {
      await failTransfer("sha256_mismatch", "received data does not match offered SHA-256", true);
      return;
    }
    let finalPath: string;
    try {
      finalPath = await commitPartFile(incoming.partPath, incoming.finalDir, incoming.desiredName);
    } catch {
      await failTransfer("commit_failed", "could not commit verified file", false);
      return;
    }
    const completedAt = this.now();
    this.incoming.delete(message.transferId);
    this.ledger.set({
      offer: incoming.offer,
      path: finalPath,
      completedAt,
    });
    await this.stream.sendControl({ type: "done", transferId: message.transferId, path: finalPath });
    this.options.onTransfer?.({
      transferId: message.transferId,
      offer: incoming.offer,
      path: finalPath,
      ...(incoming.offer.bundleId !== undefined ? { bundleId: incoming.offer.bundleId } : {}),
      completedAt,
    });
  }
}

