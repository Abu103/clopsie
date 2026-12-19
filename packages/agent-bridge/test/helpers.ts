import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSelfSignedIdentity,
  FilePairedPeerStore,
  type DeviceIdentity,
  type LinkDevice,
  type PairedPeerRecord,
} from "@clopsie/link-core";
import { AgentBridge, type AgentBridgeOptions } from "../src/bridge.js";
import type { BridgeNode } from "../src/protocol.js";
import { MockBridge, MOCK_SNAPSHOT_NODES, type MockBridgeOptions } from "../src/mock-bridge.js";

export const phoneDevice: LinkDevice = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Mock Pixel",
  platform: "android",
  version: "0.1.0",
};

export const pcDevice: LinkDevice = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Test PC",
  platform: "windows",
  version: "0.1.0",
};

export function sampleNodes(): BridgeNode[] {
  return MOCK_SNAPSHOT_NODES.map((node) => ({
    ...node,
    flags: [...node.flags],
    bounds: [node.bounds[0], node.bounds[1], node.bounds[2], node.bounds[3]],
  }));
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3000,
  label = "condition",
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    }
    await delay(10);
  }
}

export async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clopsie-agent-bridge-"));
}

export async function removeDir(directory: string): Promise<void> {
  const retryable = new Set(["ENOTEMPTY", "EBUSY", "EPERM", "EACCES"]);
  const deadline = Date.now() + 2_000;
  for (;;) {
    try {
      await rm(directory, { recursive: true, force: true, maxRetries: 2 });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !retryable.has(code) || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

export interface BridgeFixture {
  mock: MockBridge;
  bridge: AgentBridge;
  stateDir: string;
  pcIdentity: DeviceIdentity;
  peerStore: FilePairedPeerStore;
  peerRecord: PairedPeerRecord;
  endpoint: { host: string; port: number };
  cleanup(): Promise<void>;
}

export interface SetupBridgeOptions {
  mock?: Partial<MockBridgeOptions>;
  bridge?: Partial<AgentBridgeOptions>;
  peerFingerprintOverride?: string;
  noPair?: boolean;
  stateDir?: string;
  pcIdentity?: DeviceIdentity;
  adbSerial?: string;
  adb?: AgentBridgeOptions["adb"];
}

export async function setupBridge(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const stateDir = options.stateDir ?? (await makeTempDir());
  const pcIdentity = options.pcIdentity ?? createSelfSignedIdentity({ commonName: "clopsie-test-pc" });
  const mock = new MockBridge({
    device: phoneDevice,
    ...options.mock,
    pairedClientFingerprints: options.mock?.pairedClientFingerprints ?? [pcIdentity.fingerprint],
  });
  const endpoint = await mock.listen();
  const peerStore = new FilePairedPeerStore(join(stateDir, "peers.json"));
  await peerStore.load();
  if (!options.noPair) {
    const record: PairedPeerRecord = {
      device: phoneDevice,
      fingerprint: options.peerFingerprintOverride ?? mock.fingerprint,
      pairedAt: Date.now(),
      lastLan: { host: endpoint.host, port: endpoint.port },
      endpoints: [{ transport: "lan", host: endpoint.host, port: endpoint.port, source: "test" }],
    };
    if (options.adbSerial !== undefined) record.adbSerial = options.adbSerial;
    await peerStore.add(record);
  }
  const bridge = await AgentBridge.create({
    stateDir,
    device: pcDevice,
    identity: pcIdentity,
    peerStore,
    adb: options.adb ?? { enabled: false },
    ...options.bridge,
  });
  const peerRecord = peerStore.get(phoneDevice.id) ?? {
    device: phoneDevice,
    fingerprint: mock.fingerprint,
    pairedAt: Date.now(),
  };
  return {
    mock,
    bridge,
    stateDir,
    pcIdentity,
    peerStore,
    peerRecord,
    endpoint,
    async cleanup() {
      await bridge.close().catch(() => {});
      await mock.close().catch(() => {});
      await removeDir(stateDir);
    },
  };
}
