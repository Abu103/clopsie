import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BroadcastBeaconDiscovery,
  createLinkNode,
  decodeBeaconMessage,
  deriveLocal24Cidr,
  diagnoseDiscovery,
  encodeBeaconMessage,
  inspectWindowsFirewall,
  mergeDiscoveredPeers,
  orderDiscoveredPeers,
  parseIpv4Cidr,
  parseTailscaleStatus,
  SubnetSweepDiscovery,
  TailscaleDiscovery,
  type BroadcastTransport,
  type BroadcastTransportMessageInfo,
  type DiscoveredPeer,
  type LinkDevice,
  type LinkNode,
  type MdnsDiscoveryService,
  type TailscaleRunner,
} from "../src/index.js";

const nodes: LinkNode[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const node of nodes.splice(0).reverse()) await node.close().catch(() => {});
  for (const dir of tempDirs.splice(0)) {
    const { removeDir } = await import("./helpers.js");
    await removeDir(dir);
  }
});

const pcDevice: LinkDevice = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Ladder PC",
  platform: "windows",
  version: "0.1.0",
};

async function makeNode(options: Parameters<typeof createLinkNode>[0]): Promise<LinkNode> {
  const { makeTempDir } = await import("./helpers.js");
  const root = await makeTempDir();
  tempDirs.push(root);
  const node = await createLinkNode({
    device: pcDevice,
    stateDir: join(root, "state"),
    destinationDir: join(root, "dest"),
    adb: { enabled: false },
    ...options,
  });
  nodes.push(node);
  return node;
}

describe("discovery merge, dedupe, and ordering", () => {
  const base = {
    transport: "lan" as const,
    id: "phone-1",
    name: "Pixel",
    host: "192.168.1.20",
    port: 47923,
    fingerprint: "a".repeat(64),
    lastSeenAt: 100,
  };

  it("merges duplicate endpoints, labels every source, and keeps unverified entries as hints", () => {
    const merged = mergeDiscoveredPeers([
      { ...base, source: "mdns", hint: true, identityVerified: false },
      { ...base, source: "broadcast", lastSeenAt: 200, latencyMs: 40 },
      { ...base, source: "subnet-sweep", latencyMs: 12 },
      { ...base, host: "192.168.1.21", source: "mdns" },
      { ...base, transport: "adb", host: "127.0.0.1", port: 50000, serial: "SERIAL", source: "adb" },
    ]);
    expect(merged).toHaveLength(3);
    const peer = merged.find((entry) => entry.host === "192.168.1.20");
    expect(peer?.source).toBe("mdns");
    expect(peer?.sources).toEqual(["mdns", "broadcast", "subnet-sweep"]);
    expect(peer?.lastSeenAt).toBe(200);
    expect(peer?.latencyMs).toBe(12);
    expect(peer?.hint).toBe(true);
    expect(peer?.identityVerified).not.toBe(true);
    const adb = merged.find((entry) => entry.transport === "adb");
    expect(adb?.serial).toBe("SERIAL");
  });

  it("orders by measured latency and recent failures", () => {
    const peers: DiscoveredPeer[] = [
      { ...base, host: "10.0.0.1", source: "mdns", latencyMs: 80, lastSeenAt: 1 },
      { ...base, host: "10.0.0.2", source: "mdns", latencyMs: 5, lastSeenAt: 1, recentFailures: 2 },
      { ...base, host: "10.0.0.3", source: "subnet-sweep", latencyMs: 30, lastSeenAt: 1 },
      { ...base, host: "10.0.0.4", source: "subnet-sweep", latencyMs: 10, lastSeenAt: 1 },
    ];
    const ordered = orderDiscoveredPeers(peers);
    expect(ordered.map((peer) => peer.host)).toEqual(["10.0.0.4", "10.0.0.3", "10.0.0.1", "10.0.0.2"]);
    const failuresAware = orderDiscoveredPeers(peers, {
      failuresByEndpoint: { "lan:10.0.0.4:47923": 3 },
    });
    expect(failuresAware.map((peer) => peer.host)).toEqual(["10.0.0.3", "10.0.0.1", "10.0.0.2", "10.0.0.4"]);
  });
});

class FakeBroadcastTransport implements BroadcastTransport {
  readonly sent: { message: Uint8Array; address: string; port: number }[] = [];
  private onMessage?: (message: Uint8Array, info: BroadcastTransportMessageInfo) => void;
  private started = false;

  constructor(
    private readonly bus: FakeBroadcastBus,
    readonly address: string,
  ) {}

  start(onMessage: (message: Uint8Array, info: BroadcastTransportMessageInfo) => void): void {
    this.onMessage = onMessage;
    this.started = true;
    this.bus.transports.add(this);
  }

  send(message: Uint8Array, address: string, port: number): void {
    this.sent.push({ message: Uint8Array.from(message), address, port });
    this.bus.broadcast(message, this.address, 47923);
  }

  stop(): void {
    this.started = false;
    this.bus.transports.delete(this);
  }

  deliver(message: Uint8Array, info: BroadcastTransportMessageInfo): void {
    if (this.started) this.onMessage?.(message, info);
  }
}

class FakeBroadcastBus {
  readonly transports = new Set<FakeBroadcastTransport>();

  broadcast(message: Uint8Array, address: string, port: number): void {
    for (const transport of [...this.transports]) {
      queueMicrotask(() => transport.deliver(message, { address, port }));
    }
  }
}

describe("UDP broadcast beacon", () => {
  it("encodes/decodes announcements and queries", () => {
    const query = decodeBeaconMessage(encodeBeaconMessage({ type: "query", version: 1 }));
    expect(query).toEqual({ type: "query", version: 1 });
    const announce = decodeBeaconMessage(
      encodeBeaconMessage({
        type: "announce",
        version: 1,
        id: "phone-1",
        name: "Pixel",
        port: 47923,
        fingerprint: "ab".repeat(32),
        protocolVersion: 1,
      }),
    );
    expect(announce).toMatchObject({
      type: "announce",
      id: "phone-1",
      name: "Pixel",
      port: 47923,
      fingerprint: "ab".repeat(32),
    });
    expect(() => decodeBeaconMessage("{")).toThrow();
    expect(() => decodeBeaconMessage(JSON.stringify({ magic: "other", v: 1, type: "query" }))).toThrow();
    // Beacon identity fields are remote input printed to terminals and used in
    // discovery keys: control characters and oversized values are rejected.
    const announcePacket = (id: string, name: string) =>
      JSON.stringify({ magic: "clopsie-link-beacon", v: 1, type: "announce", id, name, port: 47923 });
    expect(() => decodeBeaconMessage(announcePacket("phone\u0007", "Pixel"))).toThrow();
    expect(() => decodeBeaconMessage(announcePacket("phone-1", "Pixel\u001b[31m"))).toThrow();
    expect(() => decodeBeaconMessage(announcePacket("p".repeat(129), "Pixel"))).toThrow();
    expect(() => decodeBeaconMessage(announcePacket("phone-1", "n".repeat(257)))).toThrow();
  });

  it("queries directed subnet broadcasts and 255.255.255.255 and discovers announced peers", async () => {
    const bus = new FakeBroadcastBus();
    const interfaces = [
      { name: "wlan0", address: "192.168.1.10", netmask: "255.255.255.0", internal: false },
      { name: "lo", address: "127.0.0.1", netmask: "255.0.0.0", internal: true },
    ];
    const browserTransport = new FakeBroadcastTransport(bus, "192.168.1.10");
    const advertiserTransport = new FakeBroadcastTransport(bus, "192.168.1.20");
    const browser = new BroadcastBeaconDiscovery({
      transport: browserTransport,
      interfaces: () => interfaces,
      now: () => 1234,
    });
    const advertiser = new BroadcastBeaconDiscovery({
      transport: advertiserTransport,
      interfaces: () => interfaces,
      now: () => 1234,
    });
    try {
      await advertiser.advertise({
        id: "phone-1",
        name: "Pixel",
        port: 47923,
        fingerprint: "ab".repeat(32),
      });
      const peers = await browser.discover({ timeoutMs: 20 });
      expect(peers).toHaveLength(1);
      expect(peers[0]).toMatchObject({
        transport: "lan",
        id: "phone-1",
        name: "Pixel",
        host: "192.168.1.20",
        port: 47923,
        source: "broadcast",
        hint: true,
      });
      expect(peers[0].identityVerified).not.toBe(true);
      const query = browserTransport.sent.find((entry) => decodeBeaconMessage(entry.message).type === "query");
      expect(query).toBeDefined();
      expect(browserTransport.sent.map((entry) => entry.address)).toEqual(
        expect.arrayContaining(["192.168.1.255", "255.255.255.255"]),
      );
    } finally {
      await browser.stop();
      await advertiser.stop();
    }
  });
});

describe("bounded subnet sweep", () => {
  it("parses CIDRs, bounds host counts, and derives the local /24 skipping VPN/loopback", () => {
    const parsed = parseIpv4Cidr("192.168.1.0/29");
    expect(parsed.hosts).toEqual([
      "192.168.1.1",
      "192.168.1.2",
      "192.168.1.3",
      "192.168.1.4",
      "192.168.1.5",
      "192.168.1.6",
    ]);
    expect(() => parseIpv4Cidr("10.0.0.0/16", 1024)).toThrow(/range|too large/i);
    expect(() => parseIpv4Cidr("bad")).toThrow();
    expect(
      deriveLocal24Cidr([
        { name: "tailscale0", address: "100.64.0.2", netmask: "255.192.0.0", internal: false },
        { name: "eth0", address: "192.168.1.10", netmask: "255.255.255.0", internal: false },
      ]),
    ).toBe("192.168.1.0/24");
    expect(deriveLocal24Cidr([{ name: "lo", address: "127.0.0.1", internal: true }])).toBeNull();
  });

  it("probes the configured CIDR with bounded concurrency and returns TLS-latency hints", async () => {
    let active = 0;
    let maxActive = 0;
    const probed: string[] = [];
    const sweep = new SubnetSweepDiscovery({
      cidr: "192.168.2.0/29",
      interfaces: () => [{ name: "eth0", address: "192.168.2.1", netmask: "255.255.255.248", internal: false }],
      concurrency: 2,
      port: 47923,
      timeoutMs: 50,
      now: () => 1000,
      probe: async (host) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        probed.push(host);
        await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 2));
        active -= 1;
        if (host === "192.168.2.3") return { reachable: true, latencyMs: 18, fingerprint: "cd".repeat(32) };
        if (host === "192.168.2.5") return { reachable: true, latencyMs: 4 };
        return { reachable: false };
      },
    });
    const result = await sweep.sweep();
    expect(result.cidr).toBe("192.168.2.0/29");
    expect(result.hostsProbed).toBe(5);
    expect(new Set(probed)).toEqual(new Set(["192.168.2.2", "192.168.2.3", "192.168.2.4", "192.168.2.5", "192.168.2.6"]));
    expect(maxActive).toBeLessThanOrEqual(2);
    expect(result.peers.map((peer) => peer.host)).toEqual(["192.168.2.5", "192.168.2.3"]);
    expect(result.peers[1]).toMatchObject({
      transport: "lan",
      port: 47923,
      source: "subnet-sweep",
      hint: true,
      latencyMs: 18,
      fingerprint: "cd".repeat(32),
    });
    expect(result.peers[1].identityVerified).not.toBe(true);
    expect(sweep.cidr).toBe("192.168.2.0/29");
  });

  it("honors an overall deadline so a tiny timeout budget skips slow probes", async () => {
    const sweep = new SubnetSweepDiscovery({
      cidr: "192.168.3.0/24",
      interfaces: () => [{ name: "eth0", address: "192.168.3.1", netmask: "255.255.255.0", internal: false }],
      concurrency: 4,
      timeoutMs: 200,
      probe: async () => {
        await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
        return true;
      },
    });
    const started = Date.now();
    const result = await sweep.sweep({ timeoutMs: 1 });
    expect(Date.now() - started).toBeLessThan(200);
    expect(result.peers).toEqual([]);
    expect(result.hostsProbed).toBeLessThanOrEqual(4);
  });
});

describe("Tailscale discovery", () => {
  it("parses status JSON and discovers online peers with IPv4 addresses", async () => {
    const status = JSON.stringify({
      Peer: {
        node1: {
          ID: "node1",
          HostName: "Pixel",
          DNSName: "pixel.tailnet.ts.net.",
          TailscaleIPs: ["100.64.0.5", "fd7a::5"],
          Online: true,
          OS: "android",
        },
        node2: {
          ID: "node2",
          HostName: "Offline",
          DNSName: "offline.tailnet.ts.net.",
          TailscaleIPs: ["100.64.0.6"],
          Online: false,
        },
        node3: { ID: "node3", HostName: "IPv6 only", TailscaleIPs: ["fd7a::9"], Online: true },
      },
    });
    const parsed = parseTailscaleStatus(status);
    expect(parsed).toHaveLength(2);
    const runner: TailscaleRunner = {
      async run(args) {
        return { stdout: status, stderr: "", exitCode: args[0] === "status" ? 0 : 1 };
      },
    };
    const discovery = new TailscaleDiscovery({ runner, now: () => 500 });
    const peers = await discovery.discover();
    expect(peers).toHaveLength(1);
    expect(peers[0]).toMatchObject({
      transport: "lan",
      host: "100.64.0.5",
      port: 47923,
      name: "Pixel",
      source: "tailscale",
      hint: true,
      tailscaleName: "pixel.tailnet.ts.net",
    });
    expect(await discovery.resolveName("pixel")).toBe("100.64.0.5");
    expect(await discovery.resolveName("Pixel.tailnet.ts.net")).toBe("100.64.0.5");
    await expect(discovery.resolveName("missing")).rejects.toMatchObject({ code: "tailscale_peer_not_found" });
  });
});

describe("discovery --explain diagnostics", () => {
  it("reports mDNS multicast blocked, AP isolation, Windows firewall, VPN, Android permission, and Link service off", async () => {
    const diagnostics = await diagnoseDiscovery({
      peers: [],
      sources: [
        { source: "mdns", ok: false, count: 0, durationMs: 10, error: "EACCES multicast" },
        { source: "broadcast", ok: true, count: 0, durationMs: 10 },
        { source: "subnet-sweep", ok: true, count: 0, durationMs: 10 },
      ],
      platform: "win32",
      interfaces: [
        { name: "tun0", address: "10.8.0.2", internal: false },
        { name: "wlan0", address: "192.168.1.10", internal: false },
      ],
      firewall: { enabled: true, rulesAllowLink: false, detail: "no rule" },
    });
    const codes = diagnostics.map((entry) => entry.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "mdns_multicast_blocked",
        "ap_isolation",
        "windows_firewall",
        "vpn_interface",
        "android_local_network_permission",
        "link_service_off",
        "no_peers",
      ]),
    );
    expect(diagnostics.find((entry) => entry.code === "mdns_multicast_blocked")?.hint).toContain("--manual");
    expect(diagnostics.find((entry) => entry.code === "windows_firewall")?.message).toContain("no rule");
  });

  it("flags mDNS multicast blocked when sweep finds peers but mDNS sees none", async () => {
    const diagnostics = await diagnoseDiscovery({
      peers: [
        {
          transport: "lan",
          host: "192.168.1.30",
          port: 47923,
          lastSeenAt: 1,
          source: "subnet-sweep",
          sources: ["subnet-sweep"],
          hint: true,
        },
      ],
      sources: [
        { source: "mdns", ok: true, count: 0, durationMs: 10 },
        { source: "broadcast", ok: true, count: 0, durationMs: 10 },
        { source: "subnet-sweep", ok: true, count: 1, durationMs: 10 },
      ],
      platform: "linux",
      interfaces: [{ name: "wlan0", address: "192.168.1.10", internal: false }],
      firewall: null,
    });
    const codes = diagnostics.map((entry) => entry.code);
    expect(codes).toContain("mdns_multicast_blocked");
    expect(codes).toContain("broadcast_blocked");
    expect(codes).not.toContain("ap_isolation");
    expect(codes).not.toContain("android_local_network_permission");
    expect(codes).not.toContain("link_service_off");
  });

  it("inspects Windows firewall state via an injectable command runner", async () => {
    const runner = {
      async run(command: string, args: string[]) {
        if (command === "netsh" && args.includes("state")) {
          return {
            stdout:
              "Domain Profile Settings:\nState ON\nPrivate Profile Settings:\nState ON\nPublic Profile Settings:\nState ON\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (command === "powershell.exe") {
          return { stdout: "Wi-Fi|Home Wi-Fi|Private\n", stderr: "", exitCode: 0 };
        }
        return {
          stdout:
            "Rule Name: Clopsie Link\nEnabled: Yes\nDirection: In\nAction: Allow\nLocalPort: 47923\n",
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const inspection = await inspectWindowsFirewall(runner);
    expect(inspection).toMatchObject({
      enabled: true,
      rulesAllowLink: true,
      firewallStateKnown: true,
      rulesKnown: true,
      profilesKnown: true,
      unknown: false,
      networkProfiles: [{ interfaceAlias: "Wi-Fi", name: "Home Wi-Fi", category: "private" }],
      firewallCommands: [],
      networkCommands: [],
    });
    expect(inspection.detail).toContain("Clopsie");
    expect(inspection.inboundBlockRules).toEqual([]);
    expect(inspection.inboundAllowRules?.[0]?.name).toBe("Clopsie Link");
  });

  it("detects an inbound Block rule for the running executable and a Public Wi-Fi profile with exact fixes", async () => {
    const executablePath = "C:\\Tools\\clopsie-windows-x64.exe";
    const rulesOutput = [
      "Rule Name:                            Clopsie Link",
      "----------------------------------------------------------------------",
      "Enabled:                              Yes",
      "Direction:                            In",
      "Profiles:                             Domain,Private,Public",
      "LocalPort:                            47923",
      "Action:                               Allow",
      "",
      "Rule Name:                            Clopsie Blocked",
      "----------------------------------------------------------------------",
      "Enabled:                              Yes",
      "Direction:                            In",
      "Profiles:                             Public",
      "LocalPort:                            Any",
      "Program:                              C:\\Tools\\clopsie-windows-x64.exe",
      "Action:                               Block",
      "",
    ].join("\r\n");
    const runner = {
      calls: [] as Array<{ command: string; args: string[] }>,
      async run(command: string, args: string[]) {
        this.calls.push({ command, args });
        if (command === "netsh" && args.includes("state")) {
          return {
            stdout:
              "Domain Profile Settings:\nState ON\nPrivate Profile Settings:\nState ON\nPublic Profile Settings:\nState ON\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (command === "powershell.exe") {
          return { stdout: "Wi-Fi|Home Wi-Fi|Public\n", stderr: "", exitCode: 0 };
        }
        return { stdout: rulesOutput, stderr: "", exitCode: 0 };
      },
    };
    const inspection = await inspectWindowsFirewall(runner, { executablePath });
    expect(inspection.rulesAllowLink).toBe(false);
    expect(inspection.inboundBlockRules).toEqual([
      {
        name: "Clopsie Blocked",
        action: "block",
        program: executablePath,
        localPort: "Any",
        profiles: "Public",
      },
    ]);
    expect(inspection.inboundAllowRules?.[0]?.name).toBe("Clopsie Link");
    expect(inspection.publicNetworkProfiles).toEqual([
      { interfaceAlias: "Wi-Fi", name: "Home Wi-Fi", category: "public" },
    ]);
    expect(inspection.firewallCommands).toEqual([
      'netsh advfirewall firewall delete rule name="Clopsie Blocked"',
      'netsh advfirewall firewall add rule name="Clopsie Link" dir=in action=allow program="C:\\Tools\\clopsie-windows-x64.exe" protocol=TCP localport=47923 profile=private enable=yes',
    ]);
    expect(inspection.networkCommands).toEqual([
      `powershell -NoProfile -Command "Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -NetworkCategory Private"`,
    ]);

    const diagnostics = await diagnoseDiscovery({
      peers: [],
      sources: [{ source: "mdns", ok: true, count: 0, durationMs: 1 }],
      platform: "win32",
      interfaces: [],
      firewallRunner: runner,
      executablePath,
    });
    const firewall = diagnostics.find((entry) => entry.code === "windows_firewall");
    expect(firewall?.severity).toBe("warning");
    expect(firewall?.message).toContain("Block rule");
    expect(firewall?.message).toContain("Clopsie Blocked");
    expect(firewall?.commands).toEqual(inspection.firewallCommands);
    expect(firewall?.commands?.join("\n")).toContain("netsh advfirewall firewall delete rule");
    expect(firewall?.commands?.join("\n")).toContain("dir=in action=allow");
    const network = diagnostics.find((entry) => entry.code === "windows_network_profile");
    expect(network?.severity).toBe("warning");
    expect(network?.message).toContain("Public");
    expect(network?.commands).toEqual(inspection.networkCommands);
    expect(network?.commands?.[0]).toContain("Set-NetConnectionProfile");
    expect(network?.commands?.[0]).toContain("-NetworkCategory Private");
  });

  it("reports unknown Windows firewall and network profile state when commands are unavailable", async () => {
    const unavailable = {
      async run() {
        return { stdout: "", stderr: "not found", exitCode: 127 };
      },
    };
    const inspection = await inspectWindowsFirewall(unavailable, { executablePath: "C:\\Tools\\clopsie.exe" });
    expect(inspection.unknown).toBe(true);
    expect(inspection.firewallStateKnown).toBe(false);
    expect(inspection.rulesKnown).toBe(false);
    expect(inspection.profilesKnown).toBe(false);
    expect(inspection.unknownReasons?.join(" ")).toContain("Windows Firewall state unavailable");
    expect(inspection.unknownReasons?.join(" ")).toContain("active network profile unavailable");
    expect(inspection.firewallCommands).toEqual([]);
    expect(inspection.networkCommands).toEqual([]);

    const diagnostics = await diagnoseDiscovery({
      peers: [],
      sources: [{ source: "mdns", ok: true, count: 0, durationMs: 1 }],
      platform: "win32",
      interfaces: [],
      firewallRunner: unavailable,
    });
    const firewall = diagnostics.find((entry) => entry.code === "windows_firewall");
    expect(firewall?.severity).toBe("info");
    expect(firewall?.message).toContain("unknown");
    const network = diagnostics.find((entry) => entry.code === "windows_network_profile");
    expect(network?.severity).toBe("info");
    expect(network?.message).toContain("unknown");

    const thrown = await diagnoseDiscovery({
      peers: [],
      platform: "win32",
      interfaces: [],
      firewallCheck: () => {
        throw new Error("netsh missing");
      },
    });
    expect(thrown.find((entry) => entry.code === "windows_firewall")?.message).toContain("unknown");
    expect(thrown.find((entry) => entry.code === "windows_network_profile")?.message).toContain("unknown");
  });
});

describe("LinkNode discovery ladder integration", () => {
  it("merges mDNS, broadcast, sweep, Tailscale, manual, and ADB sources with reports", async () => {
    const fakeMdns: MdnsDiscoveryService = {
      async discover() {
        return [
          {
            transport: "lan",
            id: "phone-1",
            name: "Pixel",
            host: "192.168.1.20",
            port: 47923,
            fingerprint: "a".repeat(64),
            protocolVersion: 1,
            lastSeenAt: 100,
            source: "mdns",
          },
        ];
      },
      advertise() {},
      stop() {},
    };
    const fakeBroadcast = {
      async discover() {
        return [
          {
            transport: "lan" as const,
            id: "phone-1",
            name: "Pixel",
            host: "192.168.1.20",
            port: 47923,
            lastSeenAt: 200,
            source: "broadcast" as const,
          },
        ];
      },
      advertise() {},
      stop() {},
    } as unknown as BroadcastBeaconDiscovery;
    const fakeSweep = {
      cidr: "192.168.1.0/24",
      async discover() {
        return [
          {
            transport: "lan" as const,
            host: "192.168.1.20",
            port: 47923,
            latencyMs: 7,
            lastSeenAt: 300,
            source: "subnet-sweep" as const,
          },
          {
            transport: "lan" as const,
            host: "192.168.1.30",
            port: 47923,
            latencyMs: 40,
            lastSeenAt: 300,
            source: "subnet-sweep" as const,
          },
        ];
      },
    } as unknown as SubnetSweepDiscovery;
    const fakeTailscale = {
      async discover() {
        return [
          {
            transport: "lan" as const,
            host: "100.64.0.5",
            port: 47923,
            name: "Pixel TS",
            lastSeenAt: 300,
            source: "tailscale" as const,
            tailscaleName: "pixel.tailnet.ts.net",
          },
        ];
      },
    } as unknown as TailscaleDiscovery;
    const node = await makeNode({
      mdns: fakeMdns,
      discovery: {
        broadcast: fakeBroadcast,
        sweep: fakeSweep,
        tailscale: fakeTailscale,
        diagnostics: {
          platform: "linux",
          interfaces: () => [{ name: "wlan0", address: "192.168.1.10", internal: false }],
          firewall: null,
        },
      },
    });
    const peers = await node.discover({
      timeoutMs: 1,
      manual: ["192.168.1.40:47923"],
      includeAdb: false,
    });
    const merged = peers.find((peer) => peer.host === "192.168.1.20");
    expect(merged?.source).toBe("mdns");
    expect(merged?.sources).toEqual(["mdns", "broadcast", "subnet-sweep"]);
    expect(merged?.latencyMs).toBe(7);
    expect(merged?.hint).toBe(true);
    expect(merged?.identityVerified).not.toBe(true);
    expect(peers.find((peer) => peer.host === "100.64.0.5")?.tailscaleName).toBe("pixel.tailnet.ts.net");
    expect(peers.find((peer) => peer.host === "192.168.1.40")?.sources).toEqual(["manual"]);

    const report = await node.explainDiscovery({
      timeoutMs: 1,
      includeAdb: false,
      manual: ["192.168.1.40:47923"],
    });
    expect(report.sources.map((entry) => entry.source)).toEqual(
      expect.arrayContaining(["mdns", "broadcast", "subnet-sweep", "tailscale", "manual", "adb"]),
    );
    expect(report.peers).toHaveLength(4);
    expect(Array.isArray(report.diagnostics)).toBe(true);
    const status = node.status();
    expect(status.discoverySources?.map((entry) => entry.source)).toContain("subnet-sweep");
    expect(status.lastDiscovery?.peerCount).toBe(4);
  });
});
