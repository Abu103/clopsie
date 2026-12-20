import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectTlsPinned,
  createLinkNode,
  encodePairingQr,
  exchangeHello,
  FrameStream,
  LINK_DEFAULT_PORT,
  LINK_INTERACTIVE_PAIRING_TIMEOUT_MS,
  LINK_PAIRING_TIMEOUT_MS,
  resolvePairingTimeouts,
  type DiscoveredPeer,
  type LinkDevice,
  type LinkNode,
  type LinkNodeOptions,
  type MdnsDiscoveryService,
} from "../src/index.js";
import { delay, makeTempDir, removeDir } from "./helpers.js";

const nodes: LinkNode[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const node of nodes.splice(0).reverse()) await node.close().catch(() => {});
  for (const dir of tempDirs.splice(0)) await removeDir(dir);
});

const phoneDevice: LinkDevice = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Pixel SPAKE2",
  platform: "android",
  version: "0.1.0",
};
const pcDevice: LinkDevice = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "PC SPAKE2",
  platform: "windows",
  version: "0.1.0",
};
const rogueDevice: LinkDevice = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Rogue",
  platform: "windows",
  version: "0.1.0",
};

async function makeNode(device: LinkDevice, options: Partial<LinkNodeOptions> = {}): Promise<LinkNode> {
  const root = await makeTempDir();
  tempDirs.push(root);
  const node = await createLinkNode({
    device,
    stateDir: join(root, "state"),
    destinationDir: join(root, "dest"),
    adb: { enabled: false },
    ...options,
  });
  nodes.push(node);
  return node;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await delay(5);
  }
}

describe("LinkNode SPAKE2 pairing and QR", () => {
  it("pairs with a QR payload containing host, port, fingerprint, and high-entropy secret", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const hostSas: string[] = [];
    const clientSas: string[] = [];
    host.on("pairingSas", (event: { sas: string }) => hostSas.push(event.sas));
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({ qr: { host: "127.0.0.1", port: listen.port } });
    expect(invite.secret?.length).toBeGreaterThanOrEqual(22);
    expect(invite.qr).toContain("clopsie://pair/v1?");
    const record = await client.pairWithPeer({
      qr: invite.qr as string,
      trustQrSas: true,
      onSas: (sas) => clientSas.push(sas),
    });
    expect(record.device.id).toBe(phoneDevice.id);
    expect(record.fingerprint).toBe(host.fingerprint);
    expect(record.lastLan).toEqual({ host: "127.0.0.1", port: listen.port });
    expect(record.endpoints?.[0]).toMatchObject({ transport: "lan", host: "127.0.0.1", port: listen.port, source: "qr" });
    expect(client.peerStore.get(phoneDevice.id)?.endpoints?.[0].source).toBe("qr");
    expect(host.peerStore.findByFingerprint(client.fingerprint)?.device.id).toBe(pcDevice.id);
    expect(hostSas).toHaveLength(1);
    expect(clientSas).toHaveLength(1);
    expect(hostSas[0]).toBe(clientSas[0]);
    expect(hostSas[0]).toMatch(/^\d{6}$/);
  });

  it("requires SAS confirmation for QR pairing unless trustQrSas is set explicitly", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({ qr: { host: "127.0.0.1", port: listen.port } });
    await expect(client.pairWithPeer({ qr: invite.qr as string })).rejects.toMatchObject({
      code: "sas_confirmation_required",
    });
    expect(client.peerStore.list()).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);

    // The default path shows the SAS and asks the user to confirm it; the
    // host derives the same value.
    let prompted = "";
    const hostSas: string[] = [];
    host.on("pairingSas", (event: { sas: string }) => hostSas.push(event.sas));
    const record = await client.pairWithPeer({
      qr: invite.qr as string,
      confirmSas: (sas) => {
        prompted = sas;
        return true;
      },
    });
    expect(record.device.id).toBe(phoneDevice.id);
    expect(prompted).toMatch(/^\d{6}$/);
    expect(hostSas).toEqual([prompted]);
  });

  it("persists the client endpoint on the host so a fresh host process can send to the client", async () => {
    const root = await makeTempDir();
    tempDirs.push(root);
    const hostStateDir = join(root, "host-state");
    const clientStateDir = join(root, "client-state");
    const hostOptions: LinkNodeOptions = {
      device: pcDevice,
      stateDir: hostStateDir,
      destinationDir: join(root, "host-dest"),
      adb: { enabled: false },
    };
    const host = await createLinkNode(hostOptions);
    const client = await createLinkNode({
      device: phoneDevice,
      stateDir: clientStateDir,
      destinationDir: join(root, "client-dest"),
      adb: { enabled: false },
    });
    nodes.push(host, client);
    const clientTexts: string[] = [];
    client.on("text", (event: { message: { body: string } }) => clientTexts.push(event.message.body));

    const clientListen = await client.listen({ host: "127.0.0.1", port: LINK_DEFAULT_PORT });
    expect(clientListen.port).toBe(LINK_DEFAULT_PORT);
    const hostListen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    const paired = await client.pairWithPeer({
      host: "127.0.0.1",
      port: hostListen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });
    expect(paired.device.id).toBe(pcDevice.id);
    const hostPeer = host.peerStore.get(phoneDevice.id);
    expect(hostPeer?.lastLan).toEqual({ host: "127.0.0.1", port: LINK_DEFAULT_PORT });
    expect(hostPeer?.endpoints).toEqual([
      expect.objectContaining({
        transport: "lan",
        host: "127.0.0.1",
        port: LINK_DEFAULT_PORT,
        source: "pairing",
      }),
    ]);

    await host.close();
    const hostIndex = nodes.indexOf(host);
    if (hostIndex >= 0) nodes.splice(hostIndex, 1);

    const freshHost = await createLinkNode(hostOptions);
    nodes.push(freshHost);
    expect(freshHost.peerStore.get(phoneDevice.id)?.lastLan).toEqual({
      host: "127.0.0.1",
      port: LINK_DEFAULT_PORT,
    });
    await freshHost.sendText(phoneDevice.id, "host to phone");
    await waitFor(() => clientTexts.includes("host to phone"));
    expect(clientTexts).toEqual(["host to phone"]);
  }, 10_000);

  it("rejects a tampered QR fingerprint and persists no peer", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({ qr: { host: "127.0.0.1", port: listen.port } });
    const tampered = encodePairingQr({
      host: "127.0.0.1",
      port: listen.port,
      fingerprint: "f".repeat(64),
      secret: invite.secret as string,
    });
    await expect(client.pairWithPeer({ qr: tampered, trustQrSas: true })).rejects.toMatchObject({ code: "fingerprint_mismatch" });
    expect(client.peerStore.list()).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);
  });

  it("fails active MITM/wrong-code pairing and does not consume confirmation on SAS mismatch", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const wrongCode = host.beginPairing().code;
    const attackerCode = wrongCode === "000000" ? "000001" : "000000";
    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: attackerCode,
        fingerprint: host.fingerprint,
      }),
    ).rejects.toMatchObject({ code: "pair_rejected" });
    expect(host.peerStore.list()).toEqual([]);

    const invite = host.beginPairing();
    const wrongSas = "000000" === "000000" ? "111111" : "000000";
    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: host.fingerprint,
        expectedSas: wrongSas,
      }),
    ).rejects.toMatchObject({ code: "sas_mismatch" });
    await delay(20);
    expect(client.peerStore.list()).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);
  });

  it("aborts before persisting when the client declines the SAS confirm prompt", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    let promptedSas = "";
    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: host.fingerprint,
        confirmSas: (sas) => {
          promptedSas = sas;
          return false;
        },
      }),
    ).rejects.toMatchObject({ code: "sas_mismatch" });
    expect(promptedSas).toMatch(/^\d{6}$/);
    await delay(20);
    expect(client.peerStore.list()).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);
  });

  it("supports host-side SAS confirmation and aborts before persisting on mismatch", async () => {
    const declinedHost = await makeNode(phoneDevice);
    const declinedClient = await makeNode(pcDevice);
    const declinedListen = await declinedHost.listen({ host: "127.0.0.1", port: 0 });
    const declinedInvite = declinedHost.beginPairing({ confirmSas: () => false });
    await expect(
      declinedClient.pairWithPeer({
        host: "127.0.0.1",
        port: declinedListen.port,
        code: declinedInvite.code,
        fingerprint: declinedHost.fingerprint,
      }),
    ).rejects.toMatchObject({ code: "pair_rejected" });
    await delay(20);
    expect(declinedHost.peerStore.list()).toEqual([]);
    expect(declinedClient.peerStore.list()).toEqual([]);

    const mismatchHost = await makeNode(phoneDevice);
    const mismatchClient = await makeNode(pcDevice);
    const mismatchListen = await mismatchHost.listen({ host: "127.0.0.1", port: 0 });
    const mismatchInvite = mismatchHost.beginPairing({ expectedSas: "12345" });
    await expect(
      mismatchClient.pairWithPeer({
        host: "127.0.0.1",
        port: mismatchListen.port,
        code: mismatchInvite.code,
        fingerprint: mismatchHost.fingerprint,
      }),
    ).rejects.toMatchObject({ code: "pair_rejected" });
    await delay(20);
    expect(mismatchHost.peerStore.list()).toEqual([]);
    expect(mismatchClient.peerStore.list()).toEqual([]);
  });

  it("rejects legacy plaintext pair.request and does not leak the code on the wire", async () => {
    const host = await makeNode(phoneDevice);
    const invite = host.beginPairing();
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const rogue = await makeNode(rogueDevice);
    const { socket } = await connectTlsPinned({
      host: "127.0.0.1",
      port: listen.port,
      identity: rogue.identity,
      expectedFingerprint: host.fingerprint,
    });
    const stream = new FrameStream(socket, socket);
    try {
      await exchangeHello(stream, rogueDevice);
      await stream.sendControl({
        type: "pair.request",
        code: invite.code,
        device: rogueDevice,
        fingerprint: rogue.fingerprint,
      });
      const response = await stream.nextFrame();
      expect(response.kind).toBe("J");
      if (response.kind === "J") {
        expect(response.message.type).toBe("pair.reject");
        if (response.message.type === "pair.reject") {
          expect(response.message.reason).toContain("SPAKE2");
        }
      }
    } finally {
      stream.close();
    }
    await delay(30);
    expect(host.peerStore.list()).toEqual([]);
  });

  it("treats spoofed mDNS TXT identity as a hint and never pins or sends to the rogue endpoint", async () => {
    const host = await makeNode(phoneDevice);
    const listener = await host.listen({ host: "127.0.0.1", port: 0 });
    const rogue = await makeNode(rogueDevice);
    const rogueTexts: string[] = [];
    rogue.on("text", (event: { message: { body: string } }) => rogueTexts.push(event.message.body));
    const fakeMdns: MdnsDiscoveryService = {
      async discover(): Promise<DiscoveredPeer[]> {
        return [
          {
            transport: "lan",
            id: phoneDevice.id,
            name: phoneDevice.name,
            host: "127.0.0.1",
            port: listener.port,
            fingerprint: "f".repeat(64),
            protocolVersion: 1,
            lastSeenAt: Date.now(),
          },
        ];
      },
      advertise() {},
      stop() {},
    };
    const client = await makeNode(pcDevice, { mdns: fakeMdns });
    const discovered = await client.discover({ timeoutMs: 1, includeAdb: false });
    expect(discovered).toHaveLength(1);
    expect(discovered[0].hint).toBe(true);
    expect(discovered[0].identityVerified).not.toBe(true);

    const invite = host.beginPairing();
    const paired = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listener.port,
      code: invite.code,
    });
    expect(paired.fingerprint).toBe(host.fingerprint);
    expect(paired.fingerprint).not.toBe("f".repeat(64));

    // Poison the discovery cache with the rogue endpoint under the paired id/name
    // and drop the real listener: the pinned TLS check must reject the rogue host.
    const rogueListen = await rogue.listen({ host: "127.0.0.1", port: 0 });
    const spoofedMdns: MdnsDiscoveryService = {
      async discover(): Promise<DiscoveredPeer[]> {
        return [
          {
            transport: "lan",
            id: phoneDevice.id,
            name: phoneDevice.name,
            host: "127.0.0.1",
            port: rogueListen.port,
            fingerprint: "f".repeat(64),
            protocolVersion: 1,
            lastSeenAt: Date.now(),
          },
        ];
      },
      advertise() {},
      stop() {},
    };
    const spoofClient = await makeNode(pcDevice, { mdns: spoofedMdns });
    await spoofClient.peerStore.add(paired);
    await spoofClient.discover({ timeoutMs: 1, includeAdb: false });
    await listener.close();
    await expect(spoofClient.sendText(phoneDevice.id, "sealed")).rejects.toBeInstanceOf(Error);
    await delay(40);
    expect(rogueTexts).toEqual([]);
    await rogueListen.close();
  });

  it("does not let a spoofed beacon endpoint into a paired peer's LAN cache", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const rogue = await makeNode(rogueDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const rogueListen = await rogue.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing();
    const paired = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
    });
    const spoofedMdns: MdnsDiscoveryService = {
      async discover(): Promise<DiscoveredPeer[]> {
        return [
          {
            transport: "lan",
            id: phoneDevice.id,
            name: phoneDevice.name,
            host: "127.0.0.1",
            port: rogueListen.port,
            fingerprint: "f".repeat(64),
            protocolVersion: 1,
            lastSeenAt: Date.now(),
          },
        ];
      },
      advertise() {},
      stop() {},
    };
    const spoofClient = await makeNode(pcDevice, { mdns: spoofedMdns });
    // No stored LAN endpoint: only the discovery cache could supply one.
    await spoofClient.peerStore.add({ device: paired.device, fingerprint: paired.fingerprint, pairedAt: 1 });
    await spoofClient.discover({ timeoutMs: 1, includeAdb: false });
    await expect(spoofClient.sendText(phoneDevice.id, "sealed")).rejects.toMatchObject({
      code: "transport_unavailable",
    });
    await rogueListen.close();
  });

  it("pins interactive pairing budgets: 120 s post-confirm, 15 s network, explicit wins", () => {
    expect(LINK_PAIRING_TIMEOUT_MS).toBe(15_000);
    expect(LINK_INTERACTIVE_PAIRING_TIMEOUT_MS).toBe(120_000);
    // Interactive, no explicit timeout: only the post-confirm wait stretches.
    expect(resolvePairingTimeouts({ interactive: true })).toEqual({
      networkMs: 15_000,
      postConfirmMs: 120_000,
    });
    // Explicit timeout always wins, on both roles and both arms.
    expect(resolvePairingTimeouts({ explicitTimeoutMs: 1234, interactive: true })).toEqual({
      networkMs: 1234,
      postConfirmMs: 1234,
    });
    expect(resolvePairingTimeouts({ explicitTimeoutMs: 1234 })).toEqual({
      networkMs: 1234,
      postConfirmMs: 1234,
    });
  });

  it("keeps 15 s defaults for non-interactive pairing (no confirmSas or expectedSas-only guard)", () => {
    // No confirmSas, and the host's expectedSas-only guard, both resolve with
    // interactive=false at the call sites, so both waits stay at 15 s.
    expect(resolvePairingTimeouts({})).toEqual({ networkMs: 15_000, postConfirmMs: 15_000 });
    expect(resolvePairingTimeouts({ interactive: false })).toEqual({
      networkMs: 15_000,
      postConfirmMs: 15_000,
    });
  });

  it("host with interactive confirmSas accepts a delayed pair.confirm", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({
      confirmSas: async () => {
        await delay(300);
        return true;
      },
    });
    const record = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
      confirmSas: async () => {
        await delay(300);
        return true;
      },
    });
    expect(record.device.id).toBe(phoneDevice.id);
    expect(host.peerStore.findByFingerprint(client.fingerprint)?.device.id).toBe(pcDevice.id);
    expect(client.peerStore.findByFingerprint(host.fingerprint)?.device.id).toBe(phoneDevice.id);
  });

  it("client with confirmSas waits for a delayed host pair.accept", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({
      confirmSas: async () => {
        await delay(300);
        return true;
      },
    });
    const record = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
      confirmSas: () => true,
    });
    expect(record.device.id).toBe(phoneDevice.id);
    expect(client.peerStore.findByFingerprint(host.fingerprint)?.device.id).toBe(phoneDevice.id);
  });

  it("explicit host pairingTimeoutMs overrides the interactive window and the invite survives the timeout", async () => {
    // Explicit budget wins over the 120 s interactive default: the host's
    // pair.confirm wait expires before the client's delayed confirm arrives.
    const host = await makeNode(phoneDevice, { pairingTimeoutMs: 800 });
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({ confirmSas: () => true });
    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: host.fingerprint,
        confirmSas: async () => {
          await delay(1800);
          return true;
        },
      }),
    ).rejects.toBeInstanceOf(Error);
    await delay(50);
    expect(client.peerStore.list()).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);
    // Timeout counting unchanged: the failed attempt did not consume the invite.
    const record = await client.pairWithPeer({
      host: "127.0.0.1",
      port: listen.port,
      code: invite.code,
      fingerprint: host.fingerprint,
      confirmSas: () => true,
    });
    expect(record.device.id).toBe(phoneDevice.id);
  });

  it("explicit client timeoutMs overrides the interactive window on the pair.accept wait", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({
      confirmSas: async () => {
        await delay(2200);
        return false;
      },
    });
    await expect(
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: host.fingerprint,
        timeoutMs: 1000,
        confirmSas: () => true,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(client.peerStore.list()).toEqual([]);
    await delay(1500);
    expect(host.peerStore.list()).toEqual([]);
  });

  it("keeps SAS decline attempt counting unchanged", async () => {
    const host = await makeNode(phoneDevice);
    const client = await makeNode(pcDevice);
    const listen = await host.listen({ host: "127.0.0.1", port: 0 });
    const invite = host.beginPairing({ maxAttempts: 2, confirmSas: () => false });
    const pair = () =>
      client.pairWithPeer({
        host: "127.0.0.1",
        port: listen.port,
        code: invite.code,
        fingerprint: host.fingerprint,
      });
    await expect(pair()).rejects.toMatchObject({ code: "pair_rejected" });
    await delay(20);
    // One counted decline: invite neither consumed nor yet exhausted.
    expect(host.pairingManager.hasActiveCode).toBe(true);
    await expect(pair()).rejects.toMatchObject({ code: "pair_rejected" });
    await delay(20);
    // Second counted decline reaches maxAttempts and clears the invite,
    // exactly as failSpake2Attempt did before #40.
    expect(host.pairingManager.hasActiveCode).toBe(false);
    expect(client.peerStore.list()).toEqual([]);
    expect(host.peerStore.list()).toEqual([]);
  });
});
