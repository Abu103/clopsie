import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLinkNode,
  createLinkTlsServer,
  exchangeHello,
  FrameStream,
  SyncSession,
  type AdbCommandResult,
  type AdbRunner,
  type DiscoveredPeer,
  type LinkDevice,
  type LinkNode,
  type LinkNodeOptions,
  type MdnsAdvertisement,
  type MdnsDiscoveryService,
} from "../src/index.js";
import { connectTlsPinned } from "../src/tls.js";
import { delay, makeTempDir, removeDir } from "./helpers.js";
import net from "node:net";

const nodes: LinkNode[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const node of nodes.splice(0).reverse()) {
    await node.close().catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    await removeDir(dir);
  }
});

const phoneDevice: LinkDevice = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Pixel Test",
  platform: "android",
  version: "0.1.0",
};
const pcDevice: LinkDevice = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "PC Test",
  platform: "windows",
  version: "0.1.0",
};
const otherDevice: LinkDevice = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Other Test",
  platform: "windows",
  version: "0.1.0",
};

async function makeNode(
  device: LinkDevice,
  options: Partial<LinkNodeOptions> = {},
): Promise<LinkNode> {
  const root = await makeTempDir();
  tempDirs.push(root);
  const node = await createLinkNode({
    device,
    stateDir: join(root, "state"),
    destinationDir: join(root, "dest"),
    ...options,
  });
  nodes.push(node);
  return node;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await delay(5);
  }
}

class FakeAdbRunner implements AdbRunner {
  calls: string[][] = [];

  constructor(private readonly handler: (args: string[]) => AdbCommandResult) {}

  async run(args: string[]): Promise<AdbCommandResult> {
    this.calls.push([...args]);
    return this.handler(args);
  }
}

const ok = (stdout = ""): AdbCommandResult => ({ stdout, stderr: "", exitCode: 0 });

describe("LinkNode pairing and transfer API", () => {
  it("pairs over loopback TLS and supports text, files, bundles, sticky status, and events", async () => {
    const hostTexts: string[] = [];
    const hostTransfers: { path: string; bundleId?: string }[] = [];
    const host = await makeNode(phoneDevice, {
      adb: { enabled: false },
      autoAccept: true,
      onText: (event) => hostTexts.push(event.message.body),
      onTransfer: (event) => hostTransfers.push({ path: event.path, bundleId: event.bundleId }),
    });
    const clientPaired: string[] = [];
    const client = await makeNode(pcDevice, {
      adb: { enabled: false },
      onPaired: (peer) => clientPaired.push(peer.device.id),
    });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    expect(invite.code).toMatch(/^\d{6}$/);
    expect(invite.fingerprint).toBe(host.fingerprint);
    const record = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });
    expect(record.device.id).toBe(phoneDevice.id);
    expect(record.fingerprint).toBe(host.fingerprint);
    expect(record.lastLan).toEqual({ host: "127.0.0.1", port: listen.port });
    expect(clientPaired).toEqual([phoneDevice.id]);
    expect(client.peerStore.get(phoneDevice.id)?.fingerprint).toBe(host.fingerprint);
    expect(host.peerStore.findByFingerprint(client.fingerprint)?.device.id).toBe(pcDevice.id);

    const textMessage = await client.sendText(phoneDevice.name, "hello from PC");
    expect(textMessage.body).toBe("hello from PC");
    await waitFor(() => hostTexts.includes("hello from PC"));

    const sourceDir = await makeTempDir();
    tempDirs.push(sourceDir);
    const sourceFile = join(sourceDir, "note.txt");
    await writeFile(sourceFile, "first note", "utf8");
    const first = await client.sendFile(phoneDevice.id, sourceFile);
    await waitFor(() => hostTransfers.some((event) => event.path === first.path));
    expect(first.path?.startsWith(host.destinationDir)).toBe(true);
    expect(await readFile(first.path as string, "utf8")).toBe("first note");

    const second = await client.sendFile(phoneDevice.id, sourceFile);
    expect(second.path).toBe(join(host.destinationDir, "note (2).txt"));
    expect(await readFile(join(host.destinationDir, "note.txt"), "utf8")).toBe("first note");
    expect(await readFile(second.path as string, "utf8")).toBe("first note");

    const bundleDir = await makeTempDir();
    tempDirs.push(bundleDir);
    await writeFile(join(bundleDir, "recording.mp4"), "video-bytes", "utf8");
    await writeFile(join(bundleDir, "recording.arec"), "arec", "utf8");
    await writeFile(join(bundleDir, "interactions.json"), "[]", "utf8");
    await writeFile(join(bundleDir, "capture.json"), "{}", "utf8");
    const extras = join(bundleDir, "extras");
    await import("node:fs/promises").then((fs) => fs.mkdir(extras, { recursive: true }));
    await writeFile(join(extras, "notes.txt"), "extra notes", "utf8");
    const bundle = await client.sendBundle(phoneDevice.id, bundleDir, { extraFiles: ["extras/notes.txt"] });
    expect(bundle.bundleId).toMatch(/^[0-9a-f-]{36}$/);
    expect(bundle.members).toHaveLength(5);
    await waitFor(() => hostTransfers.filter((event) => event.bundleId === bundle.bundleId).length === 5);
    for (const member of bundle.members) {
      expect(member.path?.startsWith(join(host.destinationDir, bundle.bundleId))).toBe(true);
      expect(await readFile(member.path as string, "utf8")).toBeTruthy();
    }
    expect(await readFile(join(host.destinationDir, bundle.bundleId, "recording.mp4"), "utf8")).toBe("video-bytes");
    expect(await readFile(join(host.destinationDir, bundle.bundleId, "extras", "notes.txt"), "utf8")).toBe(
      "extra notes",
    );

    const status = client.status();
    expect(status.chosenTransport).toBe("lan");
    expect(status.reason).toContain("lan");
    expect(status.pairedPeers.map((peer) => peer.device.id)).toContain(phoneDevice.id);
    expect(status.lastSelection).not.toBeNull();
    await client.sendText(phoneDevice.id, "sticky check");
    await waitFor(() => hostTexts.includes("sticky check"));
    expect(client.status().lastSelection?.sticky).toBe(true);
    expect(client.status().reason).toContain("sticky");

    const hostStatus = host.status();
    expect(hostStatus.listening).toEqual({ host: "127.0.0.1", port: listen.port });
    expect(hostStatus.pairedPeers.map((peer) => peer.device.id)).toContain(pcDevice.id);
    await listen.close();
  });

  it("declines incoming transfers by default (autoAccept is opt-in)", async () => {
    const host = await makeNode(phoneDevice, { adb: { enabled: false } });
    const client = await makeNode(pcDevice, { adb: { enabled: false } });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });
    const sourceDir = await makeTempDir();
    tempDirs.push(sourceDir);
    const sourceFile = join(sourceDir, "note.txt");
    await writeFile(sourceFile, "note", "utf8");
    await expect(client.sendFile(phoneDevice.id, sourceFile, { preference: "lan" })).rejects.toMatchObject({
      code: "rejected",
    });
    await expect(readFile(join(host.destinationDir, "note.txt"), "utf8")).rejects.toThrow();
    await listen.close();
  }, 10_000);

  it("rejects unpaired peers before accepting link data", async () => {
    const hostTexts: string[] = [];
    const host = await makeNode(phoneDevice, {
      adb: { enabled: false },
      onText: (event) => hostTexts.push(event.message.body),
    });
    const intruder = await makeNode(otherDevice, { adb: { enabled: false } });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const { socket } = await connectTlsPinned({
      host: "127.0.0.1",
      port: listen.port,
      identity: intruder.identity,
      expectedFingerprint: host.fingerprint,
    });
    const stream = new FrameStream(socket, socket);
    try {
      await exchangeHello(stream, intruder.device);
      await stream.sendControl({
        type: "text",
        id: "44444444-4444-4444-8444-444444444444",
        body: "intruder",
        sentAt: Date.now(),
      });
      const response = await stream.nextFrame();
      expect(response.kind).toBe("J");
      if (response.kind === "J") {
        expect(response.message.type).toBe("error");
        if (response.message.type === "error") expect(response.message.code).toBe("unpaired");
      }
    } finally {
      stream.close();
    }
    await delay(30);
    expect(hostTexts).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);
    await listen.close();
  });

  it("enforces one-time codes, wrong code rejection, fingerprint pinning, and revocation", async () => {
    const host = await makeNode(phoneDevice, { adb: { enabled: false } });
    const client = await makeNode(pcDevice, { adb: { enabled: false } });
    const fourth = await makeNode(otherDevice, { adb: { enabled: false } });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    const wrongCode = invite.code === "000000" ? "000001" : "000000";

    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: wrongCode,
        fingerprint: host.fingerprint,
      }),
    ).rejects.toMatchObject({ code: "pair_rejected" });

    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "fingerprint_mismatch" });

    const paired = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });
    expect(paired.device.id).toBe(phoneDevice.id);

    await expect(
      fourth.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: host.fingerprint,
      }),
    ).rejects.toMatchObject({ code: "pair_rejected" });

    const hostTexts: string[] = [];
    host.on("text", (event: { message: { body: string } }) => hostTexts.push(event.message.body));
    await client.sendText(phoneDevice.id, "before revoke");
    await waitFor(() => hostTexts.includes("before revoke"));
    expect(host.peerStore.list()).toHaveLength(1);
    expect(await host.revokePeer(pcDevice.id)).toBe(true);
    expect(host.peerStore.list()).toHaveLength(0);
    await expect(client.sendText(phoneDevice.id, "after revoke")).rejects.toBeInstanceOf(Error);
    await listen.close();
  });

  it("merges mDNS and manual host:port discovery fallback", async () => {
    const advertisements: MdnsAdvertisement[] = [];
    const fakeMdns: MdnsDiscoveryService = {
      async discover() {
        return [];
      },
      async advertise(advertisement) {
        advertisements.push(advertisement);
      },
      async stop() {},
    };
    const host = await makeNode(phoneDevice, { adb: { enabled: false }, mdns: fakeMdns });
    const client = await makeNode(pcDevice, { adb: { enabled: false } });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    expect(advertisements).toHaveLength(1);
    expect(advertisements[0]).toMatchObject({
      id: phoneDevice.id,
      name: phoneDevice.name,
      port: listen.port,
      fingerprint: host.fingerprint,
    });

    const discoveredMdns: DiscoveredPeer = {
      transport: "lan",
      id: phoneDevice.id,
      name: phoneDevice.name,
      host: "127.0.0.1",
      port: listen.port,
      fingerprint: host.fingerprint,
      protocolVersion: 1,
      lastSeenAt: Date.now(),
    };
    const mdnsClient = await makeNode(otherDevice, {
      adb: { enabled: false },
      mdns: {
        async discover() {
          return [discoveredMdns];
        },
        advertise() {},
        stop() {},
      },
    });
    const peers = await mdnsClient.discover({
      timeoutMs: 1,
      includeAdb: false,
      manual: [{ host: "127.0.0.1", port: listen.port, name: "Manual Host" }],
    });
    expect(peers).toHaveLength(1);
    expect(peers.map((peer) => peer.transport)).toEqual(["lan"]);
    expect(peers[0].id).toBe(phoneDevice.id);
    expect(peers[0].manual).toBe(true);
    expect(peers[0].sources).toEqual(["mdns", "manual"]);
    expect(peers[0].host).toBe("127.0.0.1");
    expect(peers[0].port).toBe(listen.port);
    await listen.close();
  });
});

describe("LinkNode ADB transport and failover", () => {
  it("uses mocked ADB discovery, explicit --transport adb override, and cleans up tunnels", async () => {
    const hostTexts: string[] = [];
    const host = await makeNode(phoneDevice, {
      adb: { enabled: false },
      onText: (event) => hostTexts.push(event.message.body),
    });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const runner = new FakeAdbRunner((args) => {
      if (args[0] === "version") return ok("Android Debug Bridge version 1.0.41\n");
      if (args[0] === "devices") {
        return ok("List of devices attached\nSERIAL-ADB device product:phone model:Pixel_10 transport_id:1\n");
      }
      if (args.includes("forward") && args.includes("tcp:0")) return ok(`${listen.port}\n`);
      return ok();
    });
    const client = await makeNode(pcDevice, { adb: { runner } });
    const invite = host.beginPairing();
    await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });

    const peers = await client.discover({ includeMdns: false, includeAdb: true });
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({
      transport: "adb",
      serial: "SERIAL-ADB",
      host: "127.0.0.1",
      port: listen.port,
    });
    expect(runner.calls.filter((call) => call.includes("forward") && call.includes("tcp:0"))).toHaveLength(1);

    await client.sendText(phoneDevice.id, "via adb", { preference: "adb" });
    await waitFor(() => hostTexts.includes("via adb"));
    const status = client.status();
    expect(status.chosenTransport).toBe("adb");
    expect(status.reason).toContain("forced by --transport adb");
    expect(runner.calls.filter((call) => call.includes("forward") && call.includes("tcp:0"))).toHaveLength(1);

    await client.close();
    const removeCalls = runner.calls.filter((call) => call.includes("--remove"));
    expect(removeCalls).toEqual([["-s", "SERIAL-ADB", "forward", "--remove", `tcp:${listen.port}`]]);
    await listen.close();
  });

  it("fails over from a dropped LAN transfer to ADB and resumes from the .part offset", async () => {
    const hostTransfers: { path: string; bundleId?: string }[] = [];
    const host = await makeNode(phoneDevice, {
      adb: { enabled: false },
      autoAccept: true,
      onTransfer: (event) => hostTransfers.push({ path: event.path, bundleId: event.bundleId }),
    });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });

    const lanProxy = await createTcpProxy({
      targetPort: listen.port,
      dropAfterClientBytes: 20_000,
    });
    tempCleanups.push(lanProxy.close);
    const adbProxy = await createTcpProxy({
      targetPort: listen.port,
      delayMs: 15,
    });
    tempCleanups.push(adbProxy.close);

    const runner = new FakeAdbRunner((args) => {
      if (args[0] === "version") return ok("Android Debug Bridge version 1.0.41\n");
      if (args[0] === "devices") {
        return ok("List of devices attached\nSERIAL-ADB device product:phone model:Pixel_10\n");
      }
      if (args.includes("forward") && args.includes("tcp:0")) return ok(`${adbProxy.port}\n`);
      return ok();
    });
    const client = await makeNode(pcDevice, { adb: { runner } });
    const invite = host.beginPairing();
    await client.pairWithPeer({
      host: "127.0.0.1",
      port: lanProxy.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });

    const sourceDir = await makeTempDir();
    tempDirs.push(sourceDir);
    const payload = Buffer.alloc(128 * 1024);
    for (let index = 0; index < payload.length; index += 1) payload[index] = (index * 31) % 251;
    const sourceFile = join(sourceDir, "large.bin");
    await writeFile(sourceFile, payload);

    const result = await client.sendFile(phoneDevice.id, sourceFile, { chunkSize: 4096 });
    expect(lanProxy.dropped()).toBe(true);
    expect(result.resumedFrom).toBeGreaterThan(0);
    expect(result.resumedFrom).toBeLessThan(payload.length);
    expect(result.bytesSent).toBe(payload.length - result.resumedFrom);
    expect(result.path).toBe(join(host.destinationDir, "large.bin"));
    expect((await readFile(result.path as string)).equals(payload)).toBe(true);
    expect(hostTransfers).toHaveLength(1);
    const status = client.status();
    expect(status.chosenTransport).toBe("adb");
    expect(status.reason).toContain("adb");
    expect(client.status().activeClientSessions).toBe(1);
  }, 15_000);
});

const tempCleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of tempCleanups.splice(0).reverse()) {
    await cleanup().catch(() => {});
  }
});

interface ProxyOptions {
  targetPort: number;
  delayMs?: number;
  dropAfterClientBytes?: number;
}

async function createTcpProxy(options: ProxyOptions): Promise<{
  port: number;
  dropped: () => boolean;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  let dropped = false;
  const server = net.createServer((clientSocket) => {
    const upstream = net.createConnection({ host: "127.0.0.1", port: options.targetPort });
    sockets.add(clientSocket);
    sockets.add(upstream);
    let clientBytes = 0;
    let clientToServerChain = Promise.resolve();
    let serverToClientChain = Promise.resolve();
    const teardown = () => {
      clientSocket.destroy();
      upstream.destroy();
      sockets.delete(clientSocket);
      sockets.delete(upstream);
    };
    clientSocket.on("error", teardown);
    upstream.on("error", teardown);
    clientSocket.on("close", () => {
      upstream.destroy();
      sockets.delete(clientSocket);
    });
    upstream.on("close", () => {
      clientSocket.destroy();
      sockets.delete(upstream);
    });
    clientSocket.on("data", (chunk: Buffer) => {
      if (options.dropAfterClientBytes !== undefined) {
        clientBytes += chunk.length;
        if (clientBytes > options.dropAfterClientBytes) {
          dropped = true;
          teardown();
          return;
        }
      }
      if (options.delayMs && options.delayMs > 0) {
        const delayMs = options.delayMs;
        clientToServerChain = clientToServerChain
          .then(() => delay(delayMs))
          .then(() => {
            if (!upstream.destroyed) upstream.write(chunk);
          })
          .catch(() => {});
      } else if (!upstream.destroyed) {
        upstream.write(chunk);
      }
    });
    upstream.on("data", (chunk: Buffer) => {
      if (options.delayMs && options.delayMs > 0) {
        const delayMs = options.delayMs;
        serverToClientChain = serverToClientChain
          .then(() => delay(delayMs))
          .then(() => {
            if (!clientSocket.destroyed) clientSocket.write(chunk);
          })
          .catch(() => {});
      } else if (!clientSocket.destroyed) {
        clientSocket.write(chunk);
      }
    });
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("proxy did not bind");
  return {
    port: address.port,
    dropped: () => dropped,
    close: async () => {
      for (const socket of [...sockets]) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

describe("LinkNode pull", () => {
  it("collects pushed text and files during the pull window", async () => {
    const host = await makeNode(phoneDevice, { adb: { enabled: false } });
    const client = await makeNode(pcDevice, { adb: { enabled: false }, autoAccept: true });
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });

    const holder: { session: SyncSession | null } = { session: null };
    const customServer = createLinkTlsServer(host.identity, (socket) => {
      void (async () => {
        const stream = new FrameStream(socket, socket);
        try {
          const hello = await exchangeHello(stream, phoneDevice);
          expect(hello.device.id).toBe(pcDevice.id);
          const session = new SyncSession(stream, {
            destinationDir: join(host.destinationDir, "server-unused"),
            remoteDevice: pcDevice,
          });
          holder.session = session;
          session.start();
          await delay(120);
          await session.sendText("pushed to pull");
          await session.sendFile({ buffer: Buffer.from("pulled"), name: "pulled.txt" });
        } catch {
          stream.close();
        }
      })();
    });
    const customServerListen = await listenTlsServer(customServer, 0);
    tempCleanups.push(async () => {
      if (holder.session) await holder.session.close().catch(() => {});
      await new Promise<void>((resolvePromise) => customServer.close(() => resolvePromise()));
    });

    const result = await client.pull(
      { id: phoneDevice.id, host: "127.0.0.1", port: customServerListen },
      { timeoutMs: 2000, maxItems: 2 },
    );
    expect(result.peerId).toBe(phoneDevice.id);
    expect(result.texts).toHaveLength(1);
    expect(result.texts[0].message.body).toBe("pushed to pull");
    expect(result.texts[0].direction).toBe("outgoing");
    expect(result.transfers).toHaveLength(1);
    expect(result.transfers[0].path).toBe(join(client.destinationDir, "pulled.txt"));
    expect(await readFile(join(client.destinationDir, "pulled.txt"), "utf8")).toBe("pulled");
    await listen.close();
  }, 10_000);
});

function listenTlsServer(server: ReturnType<typeof createLinkTlsServer>, port: number): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") rejectPromise(new Error("no address"));
      else resolvePromise(address.port);
    });
  });
}
