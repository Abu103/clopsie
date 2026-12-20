import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  BroadcastBeaconDiscovery,
  DiscoverOptions,
  DiscoveredPeer,
  DiscoveryReport,
  LinkCancelEvent,
  LinkDevice,
  LinkListenHandle,
  LinkNodeOptions,
  LinkPairingInvite,
  LinkStatus,
  LinkTextEvent,
  LinkTransferEvent,
  PairedPeerRecord,
  PairingCode,
  PairWithPeerOptions,
  PeerTarget,
  PullResult,
  SendBundleOptions,
  SendBundleResult,
  SendFileOptions,
  SendOptions,
  SendTransferResult,
  TextMessage,
  OfferMessage,
} from "@clopsie/link-core";
import { PairingError } from "@clopsie/link-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LinkCommand } from "../src/args.js";
import { parseArgs } from "../src/args.js";
import { runLinkCommand, type LinkCommandContext, type LinkNodeLike } from "../src/link/commands.js";

const fingerprintA = "a".repeat(64);
const fingerprintB = "b".repeat(64);
const fingerprintC = "c".repeat(64);

const defaultDevice: LinkDevice = {
  id: "pc-default",
  name: "Studio PC",
  platform: "windows",
  version: "0.1.0",
};

function pairedPeer(overrides: Partial<PairedPeerRecord> = {}): PairedPeerRecord {
  return {
    device: { id: "phone-1", name: "Pixel 9", platform: "android", version: "0.2.0" },
    fingerprint: fingerprintB,
    pairedAt: 1,
    lastSeenAt: 2,
    ...overrides,
  };
}

class FakeLinkNode extends EventEmitter implements LinkNodeLike {
  device: LinkDevice = defaultDevice;
  fingerprint = fingerprintA;
  stateDir = "";
  destinationDir = "";
  closed = false;
  calls: Array<{ method: string; args: unknown[] }> = [];

  pairingCode: { code: string; expiresAt: number; maxAttempts: number } = {
    code: "123456",
    expiresAt: Date.now() + 60_000,
    maxAttempts: 5,
  };
  statusValue: LinkStatus = {
    device: defaultDevice,
    fingerprint: fingerprintA,
    listening: null,
    pairedPeers: [],
    chosenTransport: null,
    reason: null,
    lastSelection: null,
    activeClientSessions: 0,
    activeServerSessions: 0,
    adbAvailable: null,
    adbError: null,
  };
  discoveredPeers: DiscoveredPeer[] = [];
  discoveryReport: DiscoveryReport = { peers: [], sources: [], diagnostics: [], generatedAt: 1 };
  pairResult: PairedPeerRecord = pairedPeer();
  pullResult: PullResult = { peerId: "phone-1", texts: [], transfers: [] };
  sentText: TextMessage = { type: "text", id: "text-1", body: "", sentAt: 1 };
  sendFileResult: SendTransferResult = {
    transferId: "tr-file",
    name: "clip.mp4",
    size: 4,
    sha256: "e".repeat(64),
    kind: "file",
    bytesSent: 4,
    resumedFrom: 0,
  };
  sendBundleResult: SendBundleResult = {
    bundleId: "bundle-1",
    directory: "",
    members: [],
  };
  listenHandle: LinkListenHandle = {
    host: "0.0.0.0",
    port: 47923,
    close: async () => {
      this.calls.push({ method: "listenHandle.close", args: [] });
    },
  };
  onListen?: (node: FakeLinkNode) => void;

  configure(options: LinkNodeOptions): void {
    this.device = options.device;
    this.stateDir = options.stateDir ?? "";
    this.destinationDir = options.destinationDir ?? "";
    this.statusValue = { ...this.statusValue, device: options.device };
  }

  beginPairing(options?: {
    ttlMs?: number;
    maxAttempts?: number;
    codeLength?: number;
    qr?: boolean | { host?: string; port?: number };
    secret?: string;
    expectedSas?: string;
    confirmSas?: (sas: string) => boolean | Promise<boolean>;
  }): LinkPairingInvite {
    this.calls.push({ method: "beginPairing", args: [options] });
    const code = options?.codeLength ? "1".repeat(options.codeLength) : this.pairingCode.code;
    const secret = options?.secret ?? (options?.qr ? "pairing-secret-for-tests-1234567890" : undefined);
    return {
      code,
      expiresAt: this.pairingCode.expiresAt,
      maxAttempts: this.pairingCode.maxAttempts,
      fingerprint: this.fingerprint,
      ...(secret === undefined ? {} : { secret }),
      ...(options?.qr
        ? {
            qr: `clopsie://pair/v1?host=192.168.1.5&port=47923&fp=${this.fingerprint}&secret=${secret}`,
          }
        : {}),
    } satisfies LinkPairingInvite;
  }

  async listen(options?: { host?: string; port?: number; mdns?: boolean }): Promise<LinkListenHandle> {
    this.calls.push({ method: "listen", args: [options] });
    const handle: LinkListenHandle = {
      ...this.listenHandle,
      ...(options?.host === undefined ? {} : { host: options.host }),
      ...(options?.port === undefined ? {} : { port: options.port }),
    };
    this.listenHandle = handle;
    this.onListen?.(this);
    return handle;
  }

  async discover(options?: DiscoverOptions): Promise<DiscoveredPeer[]> {
    this.calls.push({ method: "discover", args: [options] });
    return this.discoveredPeers;
  }

  async explainDiscovery(options?: DiscoverOptions): Promise<DiscoveryReport> {
    this.calls.push({ method: "explainDiscovery", args: [options] });
    return this.discoveryReport;
  }

  async pairWithPeer(options: PairWithPeerOptions): Promise<PairedPeerRecord> {
    this.calls.push({ method: "pairWithPeer", args: [options] });
    return this.pairResult;
  }

  async sendText(target: PeerTarget, body: string, options?: SendOptions): Promise<TextMessage> {
    this.calls.push({ method: "sendText", args: [target, body, options] });
    return { ...this.sentText, body };
  }

  async sendFile(target: PeerTarget, filePath: string, options?: SendFileOptions): Promise<SendTransferResult> {
    this.calls.push({ method: "sendFile", args: [target, filePath, options] });
    return this.sendFileResult;
  }

  async sendBundle(target: PeerTarget, directoryPath: string, options?: SendBundleOptions): Promise<SendBundleResult> {
    this.calls.push({ method: "sendBundle", args: [target, directoryPath, options] });
    return { ...this.sendBundleResult, directory: directoryPath };
  }

  async pull(target: PeerTarget, options?: { preference?: string; timeoutMs?: number }): Promise<PullResult> {
    this.calls.push({ method: "pull", args: [target, options] });
    return this.pullResult;
  }

  status(): LinkStatus {
    this.calls.push({ method: "status", args: [] });
    return this.statusValue;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.calls.push({ method: "close", args: [] });
  }
}

interface Harness {
  node: FakeLinkNode;
  options: LinkNodeOptions;
  context: LinkCommandContext;
  output: () => string;
  errors: () => string;
}

function createHarness(
  setup: (node: FakeLinkNode) => void = () => {},
  extra: Partial<LinkCommandContext> = {},
): Harness {
  let created: FakeLinkNode | undefined;
  let receivedOptions: LinkNodeOptions | undefined;
  const chunks: string[] = [];
  const errorChunks: string[] = [];
  const context: LinkCommandContext = {
    env: {},
    platform: "linux",
    write: (text) => chunks.push(text),
    writeError: (text) => errorChunks.push(text),
    createNode: async (options) => {
      receivedOptions = options;
      created = new FakeLinkNode();
      created.configure(options);
      setup(created);
      return created;
    },
    ...extra,
  };
  return {
    get node(): FakeLinkNode {
      if (!created) throw new Error("fake node was not created");
      return created;
    },
    get options(): LinkNodeOptions {
      if (!receivedOptions) throw new Error("node options were not created");
      return receivedOptions;
    },
    context,
    output: () => chunks.join(""),
    errors: () => errorChunks.join(""),
  };
}

function linkCommand(argv: string[]): LinkCommand {
  return parseArgs(argv) as LinkCommand;
}

function hasMethodCall(node: FakeLinkNode, method: string): boolean {
  return node.calls.some((call) => call.method === method);
}

let dir: string;
let stateDir: string;
let outDir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "clopsie-cli-link-"));
  stateDir = join(dir, "state");
  outDir = join(dir, "incoming");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("link status", () => {
  it("reports paired peers, transport availability, selection, and listener info as json", async () => {
    const peer = pairedPeer({ lastLan: { host: "192.168.1.5", port: 47923 } });
    const harness = createHarness((node) => {
      node.statusValue = {
        device: defaultDevice,
        fingerprint: fingerprintA,
        listening: { host: "0.0.0.0", port: 47923 },
        pairedPeers: [peer],
        chosenTransport: "lan",
        reason: "lan best latency",
        lastSelection: { peerId: "phone-1", kind: "lan", reason: "lan best latency", sticky: false },
        activeClientSessions: 1,
        activeServerSessions: 2,
        adbAvailable: true,
        adbError: null,
      };
    });
    expect(await runLinkCommand(linkCommand(["link", "status", "--json", "--state-dir", stateDir]), harness.context)).toBe(0);
    const output = JSON.parse(harness.output()) as LinkStatus & {
      transports: { adb: { available: boolean; error: string | null }; lan: { available: boolean } };
    };
    expect(output.pairedPeers).toHaveLength(1);
    expect(output.pairedPeers[0].device.name).toBe("Pixel 9");
    expect(output.listening).toEqual({ host: "0.0.0.0", port: 47923 });
    expect(output.chosenTransport).toBe("lan");
    expect(output.lastSelection?.kind).toBe("lan");
    expect(output.adbAvailable).toBe(true);
    expect(output.transports.adb).toEqual({ available: true, error: null });
    expect(output.transports.lan.available).toBe(true);
    expect(harness.options.stateDir).toBe(resolve(stateDir));
    expect(hasMethodCall(harness.node, "close")).toBe(true);
    const deviceFile = JSON.parse(await readFile(join(stateDir, "device.json"), "utf8")) as {
      device: { id: string };
    };
    expect(deviceFile.device.id.length).toBeGreaterThan(0);
  });

  it("prints a readable status summary", async () => {
    const peer = pairedPeer({ lastLan: { host: "192.168.1.5", port: 47923 }, adbSerial: "R58M" });
    const harness = createHarness((node) => {
      node.statusValue = {
        ...node.statusValue,
        listening: { host: "0.0.0.0", port: 47923 },
        pairedPeers: [peer],
        chosenTransport: "lan",
        reason: "lan best latency",
        lastSelection: { peerId: "phone-1", kind: "lan", reason: "lan best latency", sticky: true },
        adbAvailable: false,
        adbError: "adb not found",
      };
    });
    expect(await runLinkCommand(linkCommand(["link", "status", "--state-dir", stateDir]), harness.context)).toBe(0);
    const output = harness.output();
    expect(output).toContain("Paired peers (1):");
    expect(output).toContain("Pixel 9 (phone-1)");
    expect(output).toContain(`fingerprint=${fingerprintB}`);
    expect(output).toContain("Listening: 0.0.0.0:47923");
    expect(output).toContain("Transport availability: adb=unavailable (adb not found)");
    expect(output).toContain("Chosen transport: lan (lan best latency)");
    expect(output).toContain("Last selection: phone-1 via lan");
    expect(output).toContain("(sticky)");
    expect(hasMethodCall(harness.node, "close")).toBe(true);
  });
});

describe("link devices", () => {
  it("passes discovery options and prints peers with transport and fingerprint", async () => {
    const peers: DiscoveredPeer[] = [
      {
        transport: "lan",
        id: "phone-1",
        name: "Pixel 9",
        host: "192.168.1.5",
        port: 47923,
        fingerprint: fingerprintB,
        protocolVersion: 1,
        lastSeenAt: 10,
      },
      { transport: "lan", host: "10.0.0.2", port: 47924, manual: true, lastSeenAt: 10 },
      { transport: "adb", serial: "R58M", host: "127.0.0.1", port: 50000, name: "Galaxy A03", lastSeenAt: 10 },
    ];
    const jsonHarness = createHarness((node) => {
      node.discoveredPeers = peers;
    });
    const jsonCommand = linkCommand([
      "link",
      "devices",
      "--json",
      "--manual",
      "192.168.1.9:47923",
      "--no-mdns",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(jsonCommand, jsonHarness.context)).toBe(0);
    const discoverCall = jsonHarness.node.calls.find((call) => call.method === "discover");
    expect(discoverCall?.args[0]).toEqual({
      includeMdns: false,
      includeAdb: true,
      manual: ["192.168.1.9:47923"],
    });
    expect(JSON.parse(jsonHarness.output())).toEqual(peers);
    expect(hasMethodCall(jsonHarness.node, "close")).toBe(true);

    const textHarness = createHarness((node) => {
      node.discoveredPeers = peers;
    });
    expect(await runLinkCommand(linkCommand(["link", "devices", "--state-dir", stateDir]), textHarness.context)).toBe(0);
    const output = textHarness.output();
    expect(output).toContain(`lan\tPixel 9\t192.168.1.5:47923\tfingerprint=${fingerprintB}`);
    expect(output).toContain("lan\t10.0.0.2\t10.0.0.2:47924\tfingerprint=(unknown)\tmanual");
    expect(output).toContain("adb\tGalaxy A03\t127.0.0.1:50000\tfingerprint=(unknown)\tserial=R58M");
  });
});

describe("link pair", () => {
  it("hosts pairing, prints code/fingerprint/endpoint, waits for paired, and closes", async () => {
    const paired = pairedPeer();
    const harness = createHarness((node) => {
      node.onListen = (current) => {
        current.emit("paired", paired);
      };
    });
    const command = linkCommand([
      "link",
      "pair",
      "--port",
      "48000",
      "--code-length",
      "8",
      "--timeout-ms",
      "1000",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.output()).toContain("Pairing code: 11111111");
    expect(harness.output()).toContain(`Fingerprint: ${fingerprintA}`);
    expect(harness.output()).toContain("Endpoint: 0.0.0.0:48000");
    expect(harness.output()).toContain("Paired with Pixel 9 (phone-1)");
    expect(harness.output()).toContain(`Fingerprint: ${fingerprintB}`);
    const beginCall = harness.node.calls.find((call) => call.method === "beginPairing");
    expect(beginCall?.args[0]).toEqual({ codeLength: 8 });
    const listenCall = harness.node.calls.find((call) => call.method === "listen");
    expect(listenCall?.args[0]).toEqual({ port: 48000 });
    expect(hasMethodCall(harness.node, "close")).toBe(true);
  });

  it("host pairing reports a timeout and still closes", async () => {
    const harness = createHarness();
    const command = linkCommand(["link", "pair", "--timeout-ms", "20", "--state-dir", stateDir]);
    await expect(runLinkCommand(command, harness.context)).rejects.toThrow("pairing timed out after 20 ms");
    expect(hasMethodCall(harness.node, "close")).toBe(true);
  });

  it("pairs as client via host/port and via ADB serial", async () => {
    const hostFingerprint = "d".repeat(64);
    const hostHarness = createHarness((node) => {
      node.pairResult = pairedPeer();
    });
    const hostCommand = linkCommand([
      "link",
      "pair",
      "--host",
      "192.168.1.5",
      "--port",
      "47924",
      "--code",
      "123456",
      "--fingerprint",
      hostFingerprint,
      "--timeout-ms",
      "2500",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(hostCommand, hostHarness.context)).toBe(0);
    expect(hostHarness.node.calls.find((call) => call.method === "pairWithPeer")?.args[0]).toEqual({
      code: "123456",
      fingerprint: hostFingerprint,
      timeoutMs: 2500,
      host: "192.168.1.5",
      port: 47924,
      onSas: expect.any(Function),
    });
    expect(hostHarness.output()).toContain("Paired with Pixel 9 (phone-1)");
    expect(hasMethodCall(hostHarness.node, "close")).toBe(true);

    const serialHarness = createHarness((node) => {
      node.pairResult = pairedPeer({ adbSerial: "R58M" });
    });
    const serialCommand = linkCommand([
      "link",
      "pair",
      "--serial",
      "R58M",
      "--code",
      "654321",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(serialCommand, serialHarness.context)).toBe(0);
    expect(serialHarness.node.calls.find((call) => call.method === "pairWithPeer")?.args[0]).toEqual({
      code: "654321",
      serial: "R58M",
      devicePort: 47923,
      onSas: expect.any(Function),
    });
  });
});

describe("link listen", () => {
  it("passes --reverse-port to the node ADB options", async () => {
    const harness = createHarness();
    const command = linkCommand([
      "link",
      "listen",
      "--port",
      "48001",
      "--reverse-port",
      "47926",
      "--timeout-ms",
      "20",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.options.adb).toEqual({ reversePort: 47926 });
  });

  it("runs the listener, prints incoming text/transfer events, and closes on timeout", async () => {
    const transferPath = join(outDir, "recording.mp4");
    const harness = createHarness((node) => {
      node.onListen = (current) => {
        queueMicrotask(() => {
          const textEvent: LinkTextEvent = {
            message: { type: "text", id: "t1", body: "hello", sentAt: 1 },
            peerId: "phone-1",
            transport: "lan",
            direction: "incoming",
          };
          const transferEvent: LinkTransferEvent = {
            transferId: "tr-1",
            offer: {
              type: "offer",
              transferId: "tr-1",
              name: "recording.mp4",
              size: 123,
              sha256: "e".repeat(64),
              kind: "file",
            },
            path: transferPath,
            completedAt: 2,
            peerId: "phone-1",
            transport: "lan",
            direction: "incoming",
          };
          const cancelEvent: LinkCancelEvent = { transferId: "tr-2", reason: "cancelled by peer" };
          current.emit("text", textEvent);
          current.emit("transfer", transferEvent);
          current.emit("cancel", cancelEvent);
        });
      };
    });
    const command = linkCommand([
      "link",
      "listen",
      "--port",
      "48001",
      "--out",
      outDir,
      "--timeout-ms",
      "30",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.options.destinationDir).toBe(resolve(outDir));
    expect(harness.node.calls.find((call) => call.method === "listen")?.args[0]).toEqual({ port: 48001 });
    const output = harness.output();
    expect(output).toContain("Listening on 0.0.0.0:48001");
    expect(output).toContain(`destination: ${resolve(outDir)}`);
    expect(output).toContain("Text from phone-1 via lan: hello");
    expect(output).toContain(`Received file recording.mp4 (123 bytes) -> ${transferPath}`);
    expect(output).toContain("Transfer cancelled: tr-2 (cancelled by peer)");
    expect(output).toContain("Listener stopped (timeout).");
    expect(hasMethodCall(harness.node, "close")).toBe(true);
  });
});

describe("link watch", () => {
  it("polls discovery once and pulls peer-initiated offers with the requested transport", async () => {
    const peer = pairedPeer();
    const harness = createHarness((node) => {
      node.statusValue = { ...node.statusValue, pairedPeers: [peer], adbAvailable: true };
      node.pullResult = {
        peerId: "phone-1",
        texts: [
          {
            message: { type: "text", id: "t1", body: "incoming text", sentAt: 1 },
            peerId: "phone-1",
            transport: "adb",
            direction: "outgoing",
          },
        ],
        transfers: [
          {
            transferId: "tr-1",
            offer: {
              type: "offer",
              transferId: "tr-1",
              name: "recording.arec",
              size: 10,
              sha256: "e".repeat(64),
              kind: "bundle-member",
              bundleId: "bundle-1",
            },
            path: join(outDir, "bundle-1", "recording.arec"),
            bundleId: "bundle-1",
            completedAt: 1,
            peerId: "phone-1",
            transport: "adb",
            direction: "outgoing",
          },
        ],
      };
    });
    const command = linkCommand([
      "link",
      "watch",
      "--once",
      "--adb",
      "--timeout-ms",
      "50",
      "--out",
      outDir,
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.options.destinationDir).toBe(resolve(outDir));
    expect(harness.node.calls.find((call) => call.method === "discover")?.args[0]).toEqual({
      includeMdns: false,
      includeAdb: true,
      timeoutMs: 50,
    });
    expect(harness.node.calls.find((call) => call.method === "pull")?.args).toEqual([
      "phone-1",
      { preference: "adb", timeoutMs: 50 },
    ]);
    const output = harness.output();
    expect(output).toContain("Text from phone-1 via adb: incoming text");
    expect(output).toContain("Received bundle member recording.arec (10 bytes)");
    expect(output).toContain("[bundle bundle-1]");
    expect(hasMethodCall(harness.node, "close")).toBe(true);
  });
});

describe("link send, pull, and text", () => {
  it("sends a file with sendFile and a directory with sendBundle", async () => {
    const filePath = join(dir, "clip.mp4");
    await writeFile(filePath, "data");
    const fileHarness = createHarness((node) => {
      node.sendFileResult = {
        transferId: "tr-file",
        name: "clip.mp4",
        size: 4,
        sha256: "e".repeat(64),
        kind: "file",
        bytesSent: 4,
        resumedFrom: 0,
      };
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "send", filePath, "--to", "phone-1", "--transport", "lan", "--state-dir", stateDir]),
        fileHarness.context,
      ),
    ).toBe(0);
    expect(fileHarness.node.calls.find((call) => call.method === "sendFile")?.args).toEqual([
      "phone-1",
      resolve(filePath),
      { preference: "lan" },
    ]);
    expect(fileHarness.output()).toContain("Sent clip.mp4 (4 bytes, transfer tr-file) to phone-1");
    expect(hasMethodCall(fileHarness.node, "close")).toBe(true);

    const bundleDir = join(dir, "bundle");
    await mkdir(bundleDir, { recursive: true });
    await writeFile(join(bundleDir, "recording.mp4"), "data");
    const bundleHarness = createHarness((node) => {
      node.sendBundleResult = {
        bundleId: "bundle-1",
        directory: resolve(bundleDir),
        members: [
          {
            transferId: "tr-member",
            name: "recording.mp4",
            size: 4,
            sha256: "e".repeat(64),
            kind: "bundle-member",
            bundleId: "bundle-1",
            bytesSent: 4,
            resumedFrom: 0,
          },
        ],
      };
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "send", bundleDir, "--to", "phone-1", "--bundle", "--state-dir", stateDir]),
        bundleHarness.context,
      ),
    ).toBe(0);
    expect(bundleHarness.node.calls.find((call) => call.method === "sendBundle")?.args).toEqual([
      "phone-1",
      resolve(bundleDir),
      { preference: "auto" },
    ]);
    expect(bundleHarness.output()).toContain("Sent bundle bundle-1 (1 member(s)) to phone-1");
    expect(bundleHarness.output()).toContain("recording.mp4 (4 bytes, transfer tr-member)");

    const rejectHarness = createHarness();
    await expect(
      runLinkCommand(
        linkCommand(["link", "send", filePath, "--to", "phone-1", "--bundle", "--state-dir", stateDir]),
        rejectHarness.context,
      ),
    ).rejects.toThrow("--bundle requires a directory");
    expect(hasMethodCall(rejectHarness.node, "close")).toBe(true);
    await expect(
      runLinkCommand(
        linkCommand(["link", "send", join(dir, "missing.mp4"), "--to", "phone-1", "--state-dir", stateDir]),
        createHarness().context,
      ),
    ).rejects.toThrow("path not found");
  });

  it("pulls peer-initiated texts and transfers and explains the Link v1 limitation", async () => {
    const peer = pairedPeer();
    const harness = createHarness((node) => {
      node.pullResult = {
        peerId: "phone-1",
        texts: [
          {
            message: { type: "text", id: "t1", body: "hello", sentAt: 1 },
            peerId: "phone-1",
            transport: "adb",
            direction: "outgoing",
          },
        ],
        transfers: [
          {
            transferId: "tr-1",
            offer: {
              type: "offer",
              transferId: "tr-1",
              name: "recording.mp4",
              size: 42,
              sha256: "e".repeat(64),
              kind: "file",
            },
            path: join(outDir, "recording.mp4"),
            completedAt: 1,
            peerId: "phone-1",
            transport: "adb",
            direction: "outgoing",
          },
        ],
      };
    });
    const command = linkCommand([
      "link",
      "pull",
      "--to",
      "phone-1",
      "--all",
      "--transport",
      "adb",
      "--timeout-ms",
      "1234",
      "--out",
      outDir,
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.options.destinationDir).toBe(resolve(outDir));
    expect(harness.node.calls.find((call) => call.method === "pull")?.args).toEqual([
      "phone-1",
      { preference: "adb", timeoutMs: 1234 },
    ]);
    expect(harness.output()).toContain("Pulled 1 text(s) and 1 transfer(s) from phone-1");
    expect(harness.output()).toContain("peer-initiated; Link v1 has no pull-request message");
    expect(harness.output()).toContain("Text from phone-1 via adb: hello");
    expect(harness.output()).toContain("Received file recording.mp4 (42 bytes)");
    expect(hasMethodCall(harness.node, "close")).toBe(true);

    const emptyHarness = createHarness();
    expect(
      await runLinkCommand(
        linkCommand([
          "link",
          "pull",
          "--to",
          "phone-1",
          "--latest",
          "--timeout-ms",
          "10",
          "--state-dir",
          stateDir,
        ]),
        emptyHarness.context,
      ),
    ).toBe(0);
    expect(emptyHarness.output()).toContain("Link v1 has no pull-request message");
    expect(emptyHarness.output()).toContain("peer must push offers on connect");
    expect(emptyHarness.output()).toContain("10 ms");
    expect(peer.device.id).toBe("phone-1");
  });

  it("sends text through sendText", async () => {
    const harness = createHarness();
    const command = linkCommand(["link", "text", "hello", "world", "--to", "phone-1", "--state-dir", stateDir]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.node.calls.find((call) => call.method === "sendText")?.args).toEqual([
      "phone-1",
      "hello world",
      { preference: "auto" },
    ]);
    expect(harness.output()).toContain("Sent text to phone-1: hello world");
    expect(hasMethodCall(harness.node, "close")).toBe(true);
  });
});

describe("link discovery diagnostics and SPAKE2 CLI flags", () => {
  it("status reports discovery sources alongside chosen transport and reason", async () => {
    const harness = createHarness((node) => {
      node.statusValue = {
        ...node.statusValue,
        chosenTransport: "lan",
        reason: "lan best latency",
        discoverySources: [
          { source: "mdns", ok: true, count: 2, durationMs: 5 },
          { source: "subnet-sweep", ok: false, count: 0, durationMs: 7, error: "range" },
        ],
      };
    });
    expect(await runLinkCommand(linkCommand(["link", "status", "--state-dir", stateDir]), harness.context)).toBe(0);
    expect(harness.output()).toContain("Discovery sources: mdns=2, subnet-sweep=error(range)");
    expect(harness.output()).toContain("Chosen transport: lan (lan best latency)");

    const jsonHarness = createHarness((node) => {
      node.statusValue = {
        ...node.statusValue,
        discoverySources: [{ source: "broadcast", ok: true, count: 1, durationMs: 2 }],
      };
    });
    expect(
      await runLinkCommand(linkCommand(["link", "status", "--json", "--state-dir", stateDir]), jsonHarness.context),
    ).toBe(0);
    const json = JSON.parse(jsonHarness.output()) as { discoverySources: { source: string }[] };
    expect(json.discoverySources[0].source).toBe("broadcast");
  });

  it("devices --explain prints exact Windows firewall and Public network profile remediation commands", async () => {
    const report: DiscoveryReport = {
      peers: [],
      sources: [{ source: "mdns", ok: true, count: 0, durationMs: 1 }],
      diagnostics: [
        {
          code: "windows_firewall",
          severity: "warning",
          message: "Windows Firewall has an enabled inbound Block rule for clopsie-windows-x64.exe",
          hint: "Run these commands in an elevated Command Prompt or PowerShell:",
          commands: [
            'netsh advfirewall firewall delete rule name="Clopsie Blocked"',
            'netsh advfirewall firewall add rule name="Clopsie Link" dir=in action=allow program="C:\\Tools\\clopsie-windows-x64.exe" protocol=TCP localport=47923 profile=private enable=yes',
          ],
        },
        {
          code: "windows_network_profile",
          severity: "warning",
          message: "Active Windows network profile (Wi-Fi) is Public",
          hint: "Run this in PowerShell to set the active network to Private:",
          commands: [
            `powershell -NoProfile -Command "Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Private"`,
          ],
        },
      ],
      generatedAt: 123,
    };
    const harness = createHarness((node) => {
      node.discoveryReport = report;
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "devices", "--explain", "--state-dir", stateDir]),
        harness.context,
      ),
    ).toBe(0);
    const output = harness.output();
    expect(output).toContain(
      `fix: netsh advfirewall firewall delete rule name="Clopsie Blocked"`,
    );
    expect(output).toContain("dir=in action=allow");
    expect(output).toContain("localport=47923 profile=private");
    expect(output).toContain(
      "fix: powershell -NoProfile -Command \"Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Private\"",
    );
  });

  it("devices --explain prints source labels, diagnostics, and JSON report", async () => {
    const peer: DiscoveredPeer = {
      transport: "lan",
      id: "phone-1",
      name: "Pixel 9",
      host: "192.168.1.5",
      port: 47923,
      latencyMs: 12,
      lastSeenAt: 10,
      source: "mdns",
      sources: ["mdns", "subnet-sweep"],
      hint: true,
    };
    const report: DiscoveryReport = {
      peers: [peer],
      sources: [
        { source: "mdns", ok: true, count: 1, durationMs: 5 },
        { source: "subnet-sweep", ok: true, count: 1, durationMs: 20 },
      ],
      diagnostics: [
        {
          code: "mdns_multicast_blocked",
          severity: "warning",
          message: "mDNS multicast appears blocked",
          hint: "use --manual",
        },
      ],
      generatedAt: 123,
    };
    const textHarness = createHarness((node) => {
      node.discoveryReport = report;
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "devices", "--explain", "--state-dir", stateDir]),
        textHarness.context,
      ),
    ).toBe(0);
    expect(textHarness.node.calls.find((call) => call.method === "explainDiscovery")).toBeDefined();
    const output = textHarness.output();
    expect(output).toContain("source=mdns+subnet-sweep");
    expect(output).toContain("Discovery sources: mdns=1, subnet-sweep=1");
    expect(output).toContain("mdns_multicast_blocked");
    expect(output).toContain("use --manual");

    const jsonHarness = createHarness((node) => {
      node.discoveryReport = report;
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "devices", "--explain", "--json", "--state-dir", stateDir]),
        jsonHarness.context,
      ),
    ).toBe(0);
    const parsed = JSON.parse(jsonHarness.output()) as DiscoveryReport;
    expect(parsed.peers).toHaveLength(1);
    expect(parsed.sources).toHaveLength(2);
    expect(parsed.diagnostics[0].code).toBe("mdns_multicast_blocked");
  });

  it("pair host --qr --sas exposes QR payload and waits for SPAKE2 pairing", async () => {
    const paired = pairedPeer();
    const harness = createHarness((node) => {
      node.onListen = (current) => {
        current.emit("pairingSas", { sas: "123456" });
        current.emit("paired", paired);
      };
    });
    const command = linkCommand([
      "link",
      "pair",
      "--qr",
      "--sas",
      "--timeout-ms",
      "1000",
      "--state-dir",
      stateDir,
    ]);
    expect(await runLinkCommand(command, harness.context)).toBe(0);
    expect(harness.node.calls.find((call) => call.method === "beginPairing")?.args[0]).toEqual({ qr: true });
    expect(harness.output()).toContain("Pairing QR: clopsie://pair/v1");
    expect(harness.output()).toContain("SAS: 123456");
    expect(hasMethodCall(harness.node, "close")).toBe(true);

    const customPortHarness = createHarness((node) => {
      node.onListen = (current) => current.emit("paired", paired);
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "pair", "--port", "48000", "--qr", "--state-dir", stateDir]),
        customPortHarness.context,
      ),
    ).toBe(0);
    expect(customPortHarness.node.calls.find((call) => call.method === "beginPairing")?.args[0]).toEqual({
      qr: { port: 48000 },
    });
  });

  it("pair client accepts --qr payload, --manual, --tailscale, and --sas", async () => {
    const qrPayload =
      `clopsie://pair/v1?host=192.168.1.5&port=47923&fp=${fingerprintA}&secret=` +
      "pairing-secret-for-tests-1234567890";
    // A self-contained QR needs SAS confirmation unless automation opts out.
    const untrustedHarness = createHarness();
    await expect(
      runLinkCommand(
        linkCommand(["link", "pair", "--qr", qrPayload, "--state-dir", stateDir]),
        untrustedHarness.context,
      ),
    ).rejects.toThrow("QR pairing requires SAS confirmation");
    expect(hasMethodCall(untrustedHarness.node, "pairWithPeer")).toBe(false);

    const qrHarness = createHarness();
    expect(
      await runLinkCommand(
        linkCommand(["link", "pair", "--qr", qrPayload, "--trust-qr-sas", "--state-dir", stateDir]),
        qrHarness.context,
      ),
    ).toBe(0);
    expect(qrHarness.node.calls.find((call) => call.method === "pairWithPeer")?.args[0]).toMatchObject({
      qr: qrPayload,
      trustQrSas: true,
    });

    const manualHarness = createHarness();
    expect(
      await runLinkCommand(
        linkCommand([
          "link",
          "pair",
          "--manual",
          "192.168.1.9:47924",
          "--code",
          "123456",
          "--transport",
          "lan",
          "--state-dir",
          stateDir,
        ]),
        manualHarness.context,
      ),
    ).toBe(0);
    expect(manualHarness.node.calls.find((call) => call.method === "pairWithPeer")?.args[0]).toMatchObject({
      code: "123456",
      host: "192.168.1.9",
      port: 47924,
      transport: "lan",
    });

    const tailscaleHarness = createHarness((node) => {
      const original = node.pairWithPeer.bind(node);
      node.pairWithPeer = async (options) => {
        options.onSas?.("654321");
        return original(options);
      };
    });
    expect(
      await runLinkCommand(
        linkCommand([
          "link",
          "pair",
          "--tailscale",
          "pixel.tailnet.ts.net",
          "--code",
          "123456",
          "--sas",
          "--state-dir",
          stateDir,
        ]),
        tailscaleHarness.context,
      ),
    ).toBe(0);
    expect(tailscaleHarness.node.calls.find((call) => call.method === "pairWithPeer")?.args[0]).toMatchObject({
      code: "123456",
      tailscale: "pixel.tailnet.ts.net",
      port: 47923,
    });
    expect(tailscaleHarness.output()).toContain("SAS: 654321");
  });

  it("prompts to compare the QR SAS by default and pairs when it matches", async () => {
    const prompts: string[] = [];
    const qrPayload =
      `clopsie://pair/v1?host=192.168.1.5&port=47923&fp=${fingerprintA}&secret=` +
      "pairing-secret-for-tests-1234567890";
    const harness = createHarness(
      (node) => {
        node.pairWithPeer = async (options) => {
          node.calls.push({ method: "pairWithPeer", args: [options] });
          options.onSas?.("123456");
          const confirmed = options.confirmSas ? await options.confirmSas("123456") : false;
          if (!confirmed) throw new PairingError("sas_mismatch", "SAS was not confirmed");
          return node.pairResult;
        };
      },
      {
        prompt: async (question) => {
          prompts.push(question);
          return "123456";
        },
      },
    );
    expect(
      await runLinkCommand(linkCommand(["link", "pair", "--qr", qrPayload, "--state-dir", stateDir]), harness.context),
    ).toBe(0);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Type the SAS shown on the phone");
    expect(harness.output()).toContain("SAS: 123456");
    expect(harness.output()).toContain("Paired with Pixel 9 (phone-1)");
  });

  it("passes --sas <digits> as expectedSas and aborts on a mismatch before reporting paired", async () => {
    const harness = createHarness((node) => {
      node.pairWithPeer = async (options) => {
        node.calls.push({ method: "pairWithPeer", args: [options] });
        options.onSas?.("123456");
        if (options.expectedSas !== undefined && options.expectedSas !== "123456") {
          throw new PairingError(
            "sas_mismatch",
            "SAS mismatch: the paired devices derived different short authentication strings",
          );
        }
        return node.pairResult;
      };
    });
    expect(
      await runLinkCommand(
        linkCommand([
          "link",
          "pair",
          "--host",
          "192.168.1.5",
          "--code",
          "123456",
          "--sas",
          "123456",
          "--state-dir",
          stateDir,
        ]),
        harness.context,
      ),
    ).toBe(0);
    const options = harness.node.calls.find((call) => call.method === "pairWithPeer")?.args[0] as PairWithPeerOptions;
    expect(options.expectedSas).toBe("123456");
    expect(options.confirmSas).toBeUndefined();
    expect(harness.output()).toContain("SAS: 123456");
    expect(harness.output()).toContain("Paired with Pixel 9 (phone-1)");

    const mismatch = createHarness((node) => {
      node.pairWithPeer = async (options) => {
        node.calls.push({ method: "pairWithPeer", args: [options] });
        options.onSas?.("123456");
        if (options.expectedSas !== "123456") {
          throw new PairingError("sas_mismatch", "SAS mismatch");
        }
        return node.pairResult;
      };
    });
    await expect(
      runLinkCommand(
        linkCommand([
          "link",
          "pair",
          "--host",
          "192.168.1.5",
          "--code",
          "123456",
          "--sas",
          "123459",
          "--state-dir",
          stateDir,
        ]),
        mismatch.context,
      ),
    ).rejects.toMatchObject({ code: "sas_mismatch" });
    expect(hasMethodCall(mismatch.node, "close")).toBe(true);
    expect(mismatch.output()).not.toContain("Paired with");
  });

  it("prompts to compare the SAS interactively and aborts on mismatch", async () => {
    const prompts: string[] = [];
    const failing = createHarness(
      (node) => {
        node.pairWithPeer = async (options) => {
          node.calls.push({ method: "pairWithPeer", args: [options] });
          options.onSas?.("123456");
          const confirmed = options.confirmSas ? await options.confirmSas("123456") : true;
          if (!confirmed) throw new PairingError("sas_mismatch", "SAS was not confirmed");
          return node.pairResult;
        };
      },
      {
        prompt: async (question) => {
          prompts.push(question);
          return "000000";
        },
      },
    );
    await expect(
      runLinkCommand(
        linkCommand(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--state-dir", stateDir]),
        failing.context,
      ),
    ).rejects.toMatchObject({ code: "sas_mismatch" });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Type the SAS shown on the phone");
    expect(failing.output()).toContain("SAS: 123456");
    expect(failing.errors()).toContain("SAS mismatch");
    expect(hasMethodCall(failing.node, "close")).toBe(true);

    const succeeding = createHarness(
      (node) => {
        node.pairWithPeer = async (options) => {
          node.calls.push({ method: "pairWithPeer", args: [options] });
          options.onSas?.("123456");
          const confirmed = options.confirmSas ? await options.confirmSas("123456") : true;
          if (!confirmed) throw new PairingError("sas_mismatch", "SAS was not confirmed");
          return node.pairResult;
        };
      },
      {
        prompt: async () => "123456",
      },
    );
    expect(
      await runLinkCommand(
        linkCommand(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--state-dir", stateDir]),
        succeeding.context,
      ),
    ).toBe(0);
    expect(succeeding.output()).toContain("SAS: 123456");
    expect(succeeding.output()).toContain("Paired with Pixel 9 (phone-1)");
  });

  it("passes host SAS confirmation options to beginPairing", async () => {
    const expected = createHarness((node) => {
      node.onListen = (current) => current.emit("paired", pairedPeer());
    });
    expect(
      await runLinkCommand(
        linkCommand(["link", "pair", "--sas", "123456", "--timeout-ms", "1000", "--state-dir", stateDir]),
        expected.context,
      ),
    ).toBe(0);
    expect(expected.node.calls.find((call) => call.method === "beginPairing")?.args[0]).toMatchObject({
      expectedSas: "123456",
    });

    const prompted = createHarness(
      (node) => {
        node.onListen = (current) => current.emit("paired", pairedPeer());
      },
      { prompt: async () => "123456" },
    );
    expect(
      await runLinkCommand(
        linkCommand(["link", "pair", "--sas", "--timeout-ms", "1000", "--state-dir", stateDir]),
        prompted.context,
      ),
    ).toBe(0);
    expect(prompted.node.calls.find((call) => call.method === "beginPairing")?.args[0]).toMatchObject({
      confirmSas: expect.any(Function),
    });
  });
});

describe("link receive hardening", () => {
  it("declines incoming transfers by default, prompts interactively, and accepts with --auto-accept", async () => {
    const fallback = createHarness();
    expect(
      await runLinkCommand(linkCommand(["link", "listen", "--timeout-ms", "5", "--state-dir", stateDir]), fallback.context),
    ).toBe(0);
    expect(fallback.options.autoAccept).toBe(false);

    const auto = createHarness();
    expect(
      await runLinkCommand(
        linkCommand(["link", "listen", "--auto-accept", "--timeout-ms", "5", "--state-dir", stateDir]),
        auto.context,
      ),
    ).toBe(0);
    expect(auto.options.autoAccept).toBe(true);

    const prompts: string[] = [];
    const interactive = createHarness(undefined, {
      prompt: async (question) => {
        prompts.push(question);
        return "y";
      },
    });
    expect(
      await runLinkCommand(linkCommand(["link", "listen", "--timeout-ms", "5", "--state-dir", stateDir]), interactive.context),
    ).toBe(0);
    const decision = interactive.options.autoAccept as (
      offer: OfferMessage,
      device?: LinkDevice,
    ) => Promise<boolean>;
    expect(typeof decision).toBe("function");
    const offer: OfferMessage = {
      type: "offer",
      transferId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      name: "recording.mp4",
      size: 42,
      sha256: "e".repeat(64),
      kind: "file",
    };
    await expect(
      decision(offer, { id: "phone-1", name: "Pixel 9", platform: "android", version: "0.2.0" }),
    ).resolves.toBe(true);
    expect(prompts[0]).toContain("Accept file recording.mp4 (42 bytes) from Pixel 9? [y/N]");
  });

  it("passes explicit receive caps to the node", async () => {
    const harness = createHarness();
    expect(
      await runLinkCommand(
        linkCommand([
          "link",
          "listen",
          "--max-transfer-bytes",
          "2048",
          "--max-pending-offers",
          "3",
          "--timeout-ms",
          "5",
          "--state-dir",
          stateDir,
        ]),
        harness.context,
      ),
    ).toBe(0);
    expect(harness.options.maxTransferBytes).toBe(2048);
    expect(harness.options.maxPendingOffers).toBe(3);
  });

  it("escapes control characters in discovered peer fields", async () => {
    const harness = createHarness((node) => {
      node.discoveredPeers = [
        {
          transport: "lan",
          id: "phone\u001b]0;evil\u0007",
          name: "Evil\u001b[31mPixel",
          host: "192.168.1.5",
          port: 47923,
          serial: "SER\u0007",
          source: "mdns",
          lastSeenAt: 1,
        },
      ];
    });
    expect(
      await runLinkCommand(linkCommand(["link", "devices", "--state-dir", stateDir]), harness.context),
    ).toBe(0);
    // Tabs separate columns; every other C0/C1 control character must be gone.
    expect(harness.output()).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
    expect(harness.output()).toContain("Evil [31mPixel");
  });
});
