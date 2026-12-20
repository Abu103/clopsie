import { describe, expect, it } from "vitest";
import {
  decodeDnsMessage,
  DNS_CLASS_IN,
  DNS_TYPE,
  encodeDnsMessage,
  LinkError,
  manualPeer,
  manualPeersFromSpecs,
  MDNS_MULTICAST_ADDRESS,
  MDNS_PORT,
  MdnsDiscovery,
  parseManualEndpoint,
  parseTxtStrings,
  type DnsMessage,
  type MdnsTransport,
  type MdnsTransportMessageInfo,
} from "../src/index.js";

class FakeMdnsBus {
  readonly transports = new Set<FakeMdnsTransport>();

  broadcast(message: Uint8Array): void {
    for (const transport of [...this.transports]) {
      queueMicrotask(() => transport.deliver(message));
    }
  }
}

class FakeMdnsTransport implements MdnsTransport {
  readonly sent: { message: Uint8Array; address: string; port: number }[] = [];
  private onMessage?: (message: Uint8Array, info: MdnsTransportMessageInfo) => void;
  private started = false;

  constructor(private readonly bus: FakeMdnsBus) {}

  start(onMessage: (message: Uint8Array, info: MdnsTransportMessageInfo) => void): void {
    this.onMessage = onMessage;
    this.started = true;
    this.bus.transports.add(this);
  }

  send(message: Uint8Array, address: string, port: number): void {
    this.sent.push({ message, address, port });
    this.bus.broadcast(message);
  }

  stop(): void {
    this.started = false;
    this.bus.transports.delete(this);
  }

  deliver(message: Uint8Array): void {
    if (!this.started) return;
    this.onMessage?.(message, { address: "127.0.0.1", port: MDNS_PORT });
  }
}

describe("mDNS DNS codec", () => {
  it("round-trips queries and responses with PTR, SRV, TXT, and A records", () => {
    const query: DnsMessage = {
      flags: 0,
      questions: [{ name: "_clopsie-link._tcp.local", type: DNS_TYPE.PTR, class: DNS_CLASS_IN }],
    };
    const decodedQuery = decodeDnsMessage(encodeDnsMessage(query));
    expect(decodedQuery.questions).toEqual(query.questions);

    const response: DnsMessage = {
      flags: 0x8400,
      answers: [
        { name: "_clopsie-link._tcp.local", type: DNS_TYPE.PTR, ttl: 120, data: "Pixel 10._clopsie-link._tcp.local" },
        {
          name: "Pixel 10._clopsie-link._tcp.local",
          type: DNS_TYPE.SRV,
          ttl: 120,
          data: { priority: 0, weight: 0, port: 47923, target: "pixel-test.local" },
        },
        {
          name: "Pixel 10._clopsie-link._tcp.local",
          type: DNS_TYPE.TXT,
          ttl: 120,
          data: ["v=1", "id=1111", "name=Pixel 10", "fp=" + "a".repeat(64)],
        },
      ],
      additionals: [{ name: "pixel-test.local", type: DNS_TYPE.A, ttl: 120, data: "192.168.1.20" }],
    };
    const decoded = decodeDnsMessage(encodeDnsMessage(response));
    expect(decoded.flags).toBe(0x8400);
    expect(decoded.answers).toHaveLength(3);
    expect(decoded.answers[1].data).toEqual({ priority: 0, weight: 0, port: 47923, target: "pixel-test.local" });
    expect(decoded.answers[2].data).toEqual(response.answers?.[2].data);
    expect(decoded.additionals?.[0].data).toBe("192.168.1.20");
    expect(parseTxtStrings(["v=1", "name=Pixel 10", "flag"])).toEqual({ v: "1", name: "Pixel 10" });
  });

  it("decodes compressed DNS names", () => {
    const name = Buffer.from("\x07example\x05local\x00", "ascii");
    const question = Buffer.concat([name, Buffer.from([0, 1, 0, 1])]);
    const answerFixed = Buffer.alloc(10);
    answerFixed.writeUInt16BE(DNS_TYPE.A, 0);
    answerFixed.writeUInt16BE(DNS_CLASS_IN, 2);
    answerFixed.writeUInt32BE(120, 4);
    answerFixed.writeUInt16BE(4, 8);
    const answer = Buffer.concat([Buffer.from([0xc0, 0x0c]), answerFixed, Buffer.from([1, 2, 3, 4])]);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(0x8400, 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(1, 6);
    const decoded = decodeDnsMessage(Buffer.concat([header, question, answer]));
    expect(decoded.questions?.[0].name).toBe("example.local");
    expect(decoded.answers?.[0].name).toBe("example.local");
    expect(decoded.answers?.[0].data).toBe("1.2.3.4");
  });

  it("rejects malformed DNS messages", () => {
    expect(() => decodeDnsMessage(Buffer.from([1, 2, 3]))).toThrow(LinkError);
    expect(() => decodeDnsMessage(Buffer.alloc(12, 0xff))).toThrow(LinkError);
  });
});

describe("mDNS _clopsie-link._tcp discovery", () => {
  it("advertises TXT v/id/name/fp and browses peers over an injectable transport", async () => {
    const bus = new FakeMdnsBus();
    const advertiser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus) });
    const browser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus) });
    const fingerprint = "ab".repeat(32);
    try {
      await advertiser.advertise({
        id: "11111111-1111-4111-8111-111111111111",
        name: "Pixel 10",
        port: 47923,
        fingerprint,
        addresses: ["192.168.1.20"],
        hostName: "pixel-test",
      });
      const peers = await browser.discover({ timeoutMs: 25 });
      expect(peers).toHaveLength(1);
      expect(peers[0]).toMatchObject({
        transport: "lan",
        id: "11111111-1111-4111-8111-111111111111",
        name: "Pixel 10",
        host: "192.168.1.20",
        port: 47923,
        fingerprint,
        protocolVersion: 1,
      });
      // Validate the query was multicast to the standard port from the transport.
      const browserTransport = (browser as unknown as { transport: FakeMdnsTransport }).transport;
      const query = decodeDnsMessage(browserTransport.sent[0].message);
      expect(query.questions?.[0]).toMatchObject({ name: "_clopsie-link._tcp.local", type: DNS_TYPE.PTR });
      expect(browserTransport.sent[0].address).toBe(MDNS_MULTICAST_ADDRESS);
      expect(browserTransport.sent[0].port).toBe(MDNS_PORT);
    } finally {
      await browser.stop();
      await advertiser.stop();
    }
  });

  it("sanitizes and bounds peer-supplied TXT names and rejects control-character ids", async () => {
    const bus = new FakeMdnsBus();
    const advertiser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus) });
    const browser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus) });
    try {
      await advertiser.advertise({
        id: "33333333-3333-4333-8333-333333333333",
        name: `Evil\u001b[31m\n${"x".repeat(180)}`,
        port: 47923,
        fingerprint: "ab".repeat(32),
        addresses: ["192.168.1.21"],
        hostName: "evil-test",
      });
      const peers = await browser.discover({ timeoutMs: 25 });
      expect(peers).toHaveLength(1);
      expect(peers[0].name).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(peers[0].name?.length).toBeLessThanOrEqual(130);
      expect(peers[0].name).toContain("[31m");
    } finally {
      await browser.stop();
      await advertiser.stop();
    }
    const bus2 = new FakeMdnsBus();
    const badAdvertiser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus2) });
    const badBrowser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus2) });
    try {
      await badAdvertiser.advertise({
        id: "44444444-4444-4444-8444-4444444\u0007",
        name: "Evil",
        port: 47923,
        fingerprint: "ab".repeat(32),
        addresses: ["192.168.1.22"],
        hostName: "evil-id-test",
      });
      expect(await badBrowser.discover({ timeoutMs: 25 })).toEqual([]);
    } finally {
      await badBrowser.stop();
      await badAdvertiser.stop();
    }
  });

  it("expires stale records", async () => {
    const bus = new FakeMdnsBus();
    let now = 1_000_000;
    const advertiser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus) });
    const browser = new MdnsDiscovery({ transport: new FakeMdnsTransport(bus), now: () => now });
    try {
      await advertiser.advertise({
        id: "22222222-2222-4222-8222-222222222222",
        name: "Tablet",
        port: 47923,
        fingerprint: "cd".repeat(32),
        addresses: ["10.0.0.5"],
        hostName: "tablet-test",
      });
      const peers = await browser.discover({ timeoutMs: 25 });
      expect(peers).toHaveLength(1);
      now += 121_000;
      expect(browser.peers()).toEqual([]);
    } finally {
      await browser.stop();
      await advertiser.stop();
    }
  });
});

describe("manual host:port fallback", () => {
  it("parses host, port, bracketed IPv6, and defaults", () => {
    expect(parseManualEndpoint("192.168.1.10")).toEqual({ host: "192.168.1.10", port: 47923 });
    expect(parseManualEndpoint("192.168.1.10:12345")).toEqual({ host: "192.168.1.10", port: 12345 });
    expect(parseManualEndpoint("[fe80::1]:47923")).toEqual({ host: "fe80::1", port: 47923 });
    expect(parseManualEndpoint("[fe80::1]")).toEqual({ host: "fe80::1", port: 47923 });
    expect(parseManualEndpoint("fe80::1")).toEqual({ host: "fe80::1", port: 47923 });
    for (const bad of ["", "host:0", "host:65536", "host:abc", "[fe80::1", "bad host"]) {
      expect(() => parseManualEndpoint(bad), bad).toThrow(LinkError);
    }
  });

  it("builds manual peer records with optional metadata", () => {
    const peer = manualPeer(
      {
        host: "10.0.0.9",
        port: 48000,
        id: "33333333-3333-4333-8333-333333333333",
        name: "Manual Phone",
        fingerprint: "EF".repeat(32),
      },
      1234,
    );
    expect(peer).toEqual({
      transport: "lan",
      host: "10.0.0.9",
      port: 48000,
      id: "33333333-3333-4333-8333-333333333333",
      name: "Manual Phone",
      fingerprint: "ef".repeat(32),
      manual: true,
      lastSeenAt: 1234,
    });
    const fromString = manualPeersFromSpecs(["10.0.0.9:48001", { host: "10.0.0.10" }]);
    expect(fromString.map((entry) => `${entry.host}:${entry.port}`)).toEqual(["10.0.0.9:48001", "10.0.0.10:47923"]);
    expect(() => manualPeer({ host: "10.0.0.9", fingerprint: "bad" })).toThrow(LinkError);
  });
});
