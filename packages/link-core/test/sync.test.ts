import { readFile, writeFile, lstat, access } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConnectionError,
  exchangeHello,
  FrameStream,
  LINK_DEFAULT_MAX_PENDING_OFFERS,
  LINK_DEFAULT_MAX_TRANSFER_BYTES,
  LINK_MAX_TEXT_BYTES,
  LinkError,
  ProtocolError,
  SyncSession,
  TransferError,
  encodeJsonFrame,
  type CompletedTransferEvent,
  type LinkDevice,
  type OfferMessage,
  type TextMessage,
} from "../src/index.js";
import { createSocketPair, deferred, makeTempDir, removeDir } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeDir(dir);
});

const deviceA: LinkDevice = { id: "11111111-1111-4111-8111-111111111111", name: "PC", platform: "windows", version: "0.1.0" };
const deviceB: LinkDevice = { id: "22222222-2222-4222-8222-222222222222", name: "Phone", platform: "android", version: "0.1.0" };

interface Pair {
  sessionA: SyncSession;
  sessionB: SyncSession;
  streamA: FrameStream;
  streamB: FrameStream;
  close(): Promise<void>;
}

async function createSessions(
  dirA: string,
  dirB: string,
  optionsA: Partial<ConstructorParameters<typeof SyncSession>[1]> = {},
  optionsB: Partial<ConstructorParameters<typeof SyncSession>[1]> = {},
): Promise<Pair> {
  const [socketA, socketB] = await createSocketPair();
  const streamA = new FrameStream(socketA, socketA);
  const streamB = new FrameStream(socketB, socketB);
  await Promise.all([exchangeHello(streamA, deviceA), exchangeHello(streamB, deviceB)]);
  const sessionA = new SyncSession(streamA, { destinationDir: dirA, remoteDevice: deviceB, autoAccept: true, ...optionsA });
  const sessionB = new SyncSession(streamB, { destinationDir: dirB, remoteDevice: deviceA, autoAccept: true, ...optionsB });
  sessionA.start();
  sessionB.start();
  return {
    sessionA,
    sessionB,
    streamA,
    streamB,
    close: async () => {
      await sessionA.close().catch(() => {});
      await sessionB.close().catch(() => {});
      streamA.close();
      streamB.close();
    },
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("SyncSession text and health", () => {
  it("exchanges text messages and enforces the 64 KiB limit on send", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const received: TextMessage[] = [];
    const pair = await createSessions(dirA, dirB, {
      onText: (message) => received.push(message),
    });
    try {
      const sent = await pair.sessionB.sendText("hello phone");
      expect(sent.type).toBe("text");
      expect(sent.body).toBe("hello phone");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
      expect(received).toHaveLength(1);
      expect(received[0].id).toBe(sent.id);
      await expect(pair.sessionB.sendText("x".repeat(LINK_MAX_TEXT_BYTES + 1))).rejects.toBeInstanceOf(LinkError);
    } finally {
      await pair.close();
    }
  });

  it("measures ping/pong round trip latency", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const pair = await createSessions(dirA, dirB);
    try {
      const pong = await pair.sessionB.ping(1000);
      expect(pong.nonce).toBeTruthy();
      expect(pong.rttMs).toBeGreaterThanOrEqual(0);
      expect(pong.sentAt).toBeGreaterThan(0);
    } finally {
      await pair.close();
    }
  });
});

describe("SyncSession file transfers", () => {
  it("transfers a file buffer with SHA-256 verification and atomic commit", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const transfers: CompletedTransferEvent[] = [];
    const pair = await createSessions(dirA, dirB, {
      destinationDir: dirA,
      onTransfer: (event) => transfers.push(event),
    });
    try {
      const content = Buffer.from("recording bytes ".repeat(1000), "utf8");
      const result = await pair.sessionB.sendFile({
        buffer: content,
        name: "recording.mp4",
        transferId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      });
      expect(result.path).toBeTruthy();
      expect(result.size).toBe(content.length);
      expect(result.bytesSent).toBe(content.length);
      expect(result.resumedFrom).toBe(0);
      const finalPath = result.path as string;
      expect(finalPath.startsWith(dirA)).toBe(true);
      expect(finalPath.endsWith("recording.mp4")).toBe(true);
      expect((await readFile(finalPath)).equals(content)).toBe(true);
      expect(await exists(join(dirA, `.clopsie-${result.transferId}.part`))).toBe(false);
      expect(transfers).toHaveLength(1);
      expect(transfers[0].transferId).toBe(result.transferId);
      expect(transfers[0].path).toBe(finalPath);
    } finally {
      await pair.close();
    }
  });

  it("streams a file from disk in small chunks", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const sourceDir = await makeTempDir();
    tempDirs.push(sourceDir);
    const source = join(sourceDir, "source.bin");
    const content = Buffer.alloc(4096);
    for (let index = 0; index < content.length; index += 1) content[index] = index % 251;
    await writeFile(source, content);
    const pair = await createSessions(dirA, dirB);
    try {
      const result = await pair.sessionB.sendFile({ path: source, chunkSize: 333 });
      expect(result.name).toBe("source.bin");
      expect((await readFile(result.path as string)).equals(content)).toBe(true);
      expect(result.bytesSent).toBe(content.length);
    } finally {
      await pair.close();
    }
  });

  it("never overwrites existing files and uses deterministic conflict suffixes", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    await writeFile(join(dirA, "clip.txt"), "original", "utf8");
    const pair = await createSessions(dirA, dirB);
    try {
      const first = await pair.sessionB.sendFile({ buffer: Buffer.from("new one"), name: "clip.txt" });
      expect(first.path).toBe(join(dirA, "clip (2).txt"));
      const second = await pair.sessionB.sendFile({ buffer: Buffer.from("new two"), name: "clip.txt" });
      expect(second.path).toBe(join(dirA, "clip (3).txt"));
      expect(await readFile(join(dirA, "clip.txt"), "utf8")).toBe("original");
      expect(await readFile(first.path as string, "utf8")).toBe("new one");
      expect(await readFile(second.path as string, "utf8")).toBe("new two");
    } finally {
      await pair.close();
    }
  });

  it("resumes from an existing .part file at its current size", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const transferId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const content = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz", "utf8");
    await writeFile(join(dirA, `.clopsie-${transferId}.part`), content.subarray(0, 10));
    const pair = await createSessions(dirA, dirB);
    try {
      const result = await pair.sessionB.sendFile({
        transferId,
        buffer: content,
        name: "resumed.txt",
      });
      expect(result.resumedFrom).toBe(10);
      expect(result.bytesSent).toBe(content.length - 10);
      expect((await readFile(result.path as string)).equals(content)).toBe(true);
    } finally {
      await pair.close();
    }
  });

  it("rejects a corrupt transfer on SHA-256 mismatch without committing a final file", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const pair = await createSessions(dirA, dirB);
    try {
      let error: unknown;
      try {
        await pair.sessionB.sendFile({
          buffer: Buffer.from("data"),
          name: "bad.bin",
          sha256: "0".repeat(64),
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TransferError);
      expect((error as TransferError).code).toBe("sha256_mismatch");
      expect(await exists(join(dirA, "bad.bin"))).toBe(false);
      expect(await exists(join(dirA, `.clopsie-${(error as TransferError).transferId}.part`))).toBe(false);
    } finally {
      await pair.close();
    }
  });

  it("is idempotent for a re-offered completed transfer id", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const transferId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const content = Buffer.from("idempotent payload", "utf8");
    const pair = await createSessions(dirA, dirB);
    try {
      const first = await pair.sessionB.sendFile({ transferId, buffer: content, name: "once.bin" });
      const second = await pair.sessionB.sendFile({ transferId, buffer: content, name: "once.bin" });
      expect(second.path).toBe(first.path);
      expect(second.resumedFrom).toBe(content.length);
      expect(second.bytesSent).toBe(0);
      expect(await readFile(first.path as string, "utf8")).toBe("idempotent payload");
    } finally {
      await pair.close();
    }
  });

  it("sanitizes traversal file names and rejects traversal bundle members", async () => {
    const rootA = await makeTempDir();
    const dirA = join(rootA, "incoming");
    const dirB = await makeTempDir();
    tempDirs.push(rootA, dirB);
    const pair = await createSessions(dirA, dirB);
    try {
      const result = await pair.sessionB.sendFile({ buffer: Buffer.from("safe"), name: "../../escape.txt" });
      expect(result.path).toBe(join(dirA, "escape.txt"));
      expect(await exists(join(rootA, "escape.txt"))).toBe(false);

      let error: unknown;
      try {
        await pair.sessionB.sendFile({
          buffer: Buffer.from("bad"),
          name: "../evil.txt",
          kind: "bundle-member",
          bundleId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TransferError);
      expect((error as TransferError).message).toContain("invalid_name");
      expect(await exists(join(dirA, "evil.txt"))).toBe(false);
    } finally {
      await pair.close();
    }
  });

  it("groups recording bundle members under their bundleId", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const transfers: CompletedTransferEvent[] = [];
    const pair = await createSessions(dirA, dirB, {
      onTransfer: (event) => transfers.push(event),
    });
    const bundleId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    try {
      const video = await pair.sessionB.sendFile({
        buffer: Buffer.from("mp4"),
        name: "recording.mp4",
        kind: "bundle-member",
        bundleId,
      });
      const extra = await pair.sessionB.sendFile({
        buffer: Buffer.from("notes"),
        name: "extras/notes.txt",
        kind: "bundle-member",
        bundleId,
      });
      expect(video.path).toBe(join(dirA, bundleId, "recording.mp4"));
      expect(extra.path).toBe(join(dirA, bundleId, "extras", "notes.txt"));
      expect(await readFile(video.path as string, "utf8")).toBe("mp4");
      expect(await readFile(extra.path as string, "utf8")).toBe("notes");
      expect(transfers.map((event) => event.bundleId)).toEqual([bundleId, bundleId]);
    } finally {
      await pair.close();
    }
  });

  it("enforces receiver auto-accept, max transfer size, and reject flow", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const pair = await createSessions(dirA, dirB, {
      autoAccept: (offer: OfferMessage) => offer.name !== "declined.bin",
      maxTransferBytes: 8,
    });
    try {
      await expect(
        pair.sessionB.sendFile({ buffer: Buffer.from("too big payload"), name: "big.bin" }),
      ).rejects.toMatchObject({ code: "rejected", message: "transfer_too_large" });
      await expect(
        pair.sessionB.sendFile({ buffer: Buffer.from("small"), name: "declined.bin" }),
      ).rejects.toMatchObject({ code: "rejected", message: "declined" });
      const accepted = await pair.sessionB.sendFile({ buffer: Buffer.from("12345678"), name: "ok.bin" });
      expect(await readFile(accepted.path as string, "utf8")).toBe("12345678");
    } finally {
      await pair.close();
    }
  });

  it("declines incoming offers by default when no auto-accept decision is configured", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const pair = await createSessions(dirA, dirB, { autoAccept: undefined });
    try {
      await expect(
        pair.sessionB.sendFile({ buffer: Buffer.from("data"), name: "default.bin" }),
      ).rejects.toMatchObject({ code: "rejected", message: "declined" });
      expect(await exists(join(dirA, "default.bin"))).toBe(false);
      expect(await exists(join(dirA, ".clopsie-default.bin.part"))).toBe(false);
    } finally {
      await pair.close();
    }
  });
});

describe("SyncSession protocol errors", () => {
  it("closes the connection with a protocol error when a chunk offset goes backwards or skips", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const receiverError = deferred<Error>();
    const [rawSocket, receiverSocket] = await createSocketPair();
    const raw = new FrameStream(rawSocket, rawSocket);
    const receiverStream = new FrameStream(receiverSocket, receiverSocket);
    const receiver = new SyncSession(receiverStream, {
      destinationDir: dirA,
      autoAccept: true,
      onError: (error) => receiverError.resolve(error),
    });
    receiver.start();
    try {
      const transferId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
      const data = Buffer.from("abcdefghij");
      const crypto = await import("node:crypto");
      const sha256 = crypto.createHash("sha256").update(data).digest("hex");
      await raw.sendControl({
        type: "offer",
        transferId,
        name: "chunked.bin",
        size: data.length,
        sha256,
        kind: "file",
      });
      const accept = await raw.nextFrame();
      expect(accept.kind).toBe("J");
      if (accept.kind === "J") expect(accept.message.type).toBe("accept");
      await raw.sendBinary(transferId, 3, data.subarray(0, 3));
      const error = await receiverError.promise;
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code).toBe("chunk_offset_mismatch");
    } finally {
      await receiver.close().catch(() => {});
      receiverStream.close();
      raw.close();
    }
  });

  it("rejects a chunk below the accepted resume offset", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const receiverError = deferred<Error>();
    const [rawSocket, receiverSocket] = await createSocketPair();
    const raw = new FrameStream(rawSocket, rawSocket);
    const receiverStream = new FrameStream(receiverSocket, receiverSocket);
    const receiver = new SyncSession(receiverStream, {
      destinationDir: dirA,
      autoAccept: true,
      onError: (error) => receiverError.resolve(error),
    });
    receiver.start();
    try {
      const transferId = "12345678-1234-4234-8234-123456789abc";
      const data = Buffer.from("abcdefghij");
      const crypto = await import("node:crypto");
      const sha256 = crypto.createHash("sha256").update(data).digest("hex");
      await writeFile(join(dirA, `.clopsie-${transferId}.part`), data.subarray(0, 4));
      await raw.sendControl({
        type: "offer",
        transferId,
        name: "resumed.bin",
        size: data.length,
        sha256,
        kind: "file",
      });
      const accept = await raw.nextFrame();
      expect(accept.kind).toBe("J");
      if (accept.kind === "J" && accept.message.type === "accept") {
        expect(accept.message.offset).toBe(4);
      }
      await raw.sendBinary(transferId, 2, Buffer.from("xx"));
      const error = await receiverError.promise;
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code).toBe("chunk_offset_before_accepted");
    } finally {
      await receiver.close().catch(() => {});
      receiverStream.close();
      raw.close();
    }
  });

  it("rejects unexpected control messages", async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    tempDirs.push(dirA, dirB);
    const receiverError = deferred<Error>();
    const [rawSocket, receiverSocket] = await createSocketPair();
    const raw = new FrameStream(rawSocket, rawSocket);
    const receiverStream = new FrameStream(receiverSocket, receiverSocket);
    const receiver = new SyncSession(receiverStream, {
      destinationDir: dirA,
      onError: (error) => receiverError.resolve(error),
    });
    receiver.start();
    try {
      await raw.sendControl({
        type: "accept",
        transferId: "12345678-1234-4234-8234-123456789abc",
        offset: 0,
      });
      const error = await receiverError.promise;
      expect(error).toBeInstanceOf(ProtocolError);
    } finally {
      await receiver.close().catch(() => {});
      receiverStream.close();
      raw.close();
    }
  });
});

describe("SyncSession receive limits", () => {
  async function createRawReceiver(
    dir: string,
    options: Partial<ConstructorParameters<typeof SyncSession>[1]> = {},
  ): Promise<{ raw: FrameStream; close: () => Promise<void> }> {
    const [rawSocket, receiverSocket] = await createSocketPair();
    const raw = new FrameStream(rawSocket, rawSocket);
    const receiverStream = new FrameStream(receiverSocket, receiverSocket);
    const receiver = new SyncSession(receiverStream, { destinationDir: dir, ...options });
    receiver.start();
    return {
      raw,
      close: async () => {
        await receiver.close().catch(() => {});
        receiverStream.close();
        raw.close();
      },
    };
  }

  const sha256 = "e".repeat(64);

  it("caps a single incoming transfer at LINK_DEFAULT_MAX_TRANSFER_BYTES", async () => {
    expect(LINK_DEFAULT_MAX_TRANSFER_BYTES).toBe(1024 * 1024 * 1024);
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const { raw, close } = await createRawReceiver(dir, { autoAccept: true });
    try {
      await raw.sendControl({
        type: "offer",
        transferId: "11111111-1111-4111-8111-111111111111",
        name: "huge.bin",
        size: LINK_DEFAULT_MAX_TRANSFER_BYTES + 1,
        sha256,
        kind: "file",
      });
      const reply = await raw.nextFrame();
      expect(reply.kind).toBe("J");
      if (reply.kind === "J" && reply.message.type === "reject") {
        expect(reply.message.reason).toBe("transfer_too_large");
      } else {
        throw new Error("expected the oversized offer to be rejected");
      }
    } finally {
      await close();
    }
  });

  it("caps pending offers so a peer cannot hold an unbounded number of transfers open", async () => {
    expect(LINK_DEFAULT_MAX_PENDING_OFFERS).toBeGreaterThan(0);
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const { raw, close } = await createRawReceiver(dir, { autoAccept: true, maxPendingOffers: 1 });
    try {
      await raw.sendControl({
        type: "offer",
        transferId: "22222222-2222-4222-8222-222222222222",
        name: "one.bin",
        size: 4,
        sha256,
        kind: "file",
      });
      const first = await raw.nextFrame();
      expect(first.kind).toBe("J");
      if (first.kind === "J") expect(first.message.type).toBe("accept");
      await raw.sendControl({
        type: "offer",
        transferId: "33333333-3333-4333-8333-333333333333",
        name: "two.bin",
        size: 4,
        sha256,
        kind: "file",
      });
      const second = await raw.nextFrame();
      expect(second.kind).toBe("J");
      if (second.kind === "J" && second.message.type === "reject") {
        expect(second.message.reason).toBe("too_many_pending_offers");
      } else {
        throw new Error("expected the offer beyond the pending cap to be rejected");
      }
    } finally {
      await close();
    }
  });

  it("rejects an offer that does not fit in the free disk space reserve", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const { raw, close } = await createRawReceiver(dir, {
      autoAccept: true,
      freeDiskBytes: async () => 100,
      minFreeDiskBytes: 50,
    });
    try {
      await raw.sendControl({
        type: "offer",
        transferId: "44444444-4444-4444-8444-444444444444",
        name: "no-space.bin",
        size: 60,
        sha256,
        kind: "file",
      });
      const reply = await raw.nextFrame();
      expect(reply.kind).toBe("J");
      if (reply.kind === "J" && reply.message.type === "reject") {
        expect(reply.message.reason).toBe("insufficient_space");
      } else {
        throw new Error("expected the offer to be rejected for lack of free space");
      }
    } finally {
      await close();
    }
  });
});
