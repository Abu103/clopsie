import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";

describe("parseArgs", () => {
  it("parses a local recording", () => {
    expect(parseArgs(["record", "--mic", "--max", "12", "--fps", "60", "--source", "display:1", "--json"])).toEqual({
      kind: "record",
      microphone: true,
      cursor: true,
      maxSeconds: 12,
      fps: 60,
      source: "display:1",
      json: true,
    });
  });

  it("supports a named microphone and cursor opt-out", () => {
    expect(parseArgs(["record", "--mic-device", "USB Mic", "--no-cursor"])).toMatchObject({
      kind: "record",
      microphone: "USB Mic",
      cursor: false,
    });
  });

  it("rejects unsafe frame rates", () => {
    expect(() => parseArgs(["record", "--fps", "121"])).toThrow("at most 120");
  });

  it("rejects unknown options", () => {
    expect(() => parseArgs(["doctor", "--upload"])).toThrow("unknown option");
  });

  it("keeps doctor, sources, json, help, and version behavior", () => {
    expect(parseArgs(["doctor", "--json"])).toEqual({ kind: "doctor", json: true });
    expect(parseArgs(["sources"])).toEqual({ kind: "sources", json: false });
    expect(parseArgs([])).toEqual({ kind: "help" });
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["record", "-h"])).toEqual({ kind: "help" });
    expect(parseArgs(["--version"])).toEqual({ kind: "version" });
    expect(parseArgs(["doctor", "-v"])).toEqual({ kind: "version" });
    expect(parseArgs(["ai", "--help"])).toEqual({ kind: "help", topic: "ai" });
    expect(parseArgs(["link", "--help"])).toEqual({ kind: "help", topic: "link" });
    expect(parseArgs(["ai"])).toEqual({ kind: "help", topic: "ai" });
    expect(parseArgs(["link"])).toEqual({ kind: "help", topic: "link" });
  });
});

describe("parseArgs ai commands", () => {
  it("parses ai providers and models with search and json", () => {
    expect(parseArgs(["ai", "providers", "--search", "anth", "--json"])).toEqual({
      kind: "ai",
      action: "providers",
      search: "anth",
      json: true,
    });
    expect(parseArgs(["ai", "models", "anthropic", "--search", "claude", "--json"])).toEqual({
      kind: "ai",
      action: "models",
      provider: "anthropic",
      search: "claude",
      json: true,
    });
  });

  it("parses ai configure options and repeated headers", () => {
    expect(
      parseArgs([
        "ai",
        "configure",
        "anthropic",
        "--model",
        "claude-opus-4-6",
        "--endpoint",
        "https://api.example.test/v1",
        "--protocol",
        "anthropic-messages",
        "--header",
        "X-Title=Clopsie",
        "--header",
        "X-Team=Local",
      ]),
    ).toEqual({
      kind: "ai",
      action: "configure",
      provider: "anthropic",
      model: "claude-opus-4-6",
      endpoint: "https://api.example.test/v1",
      protocol: "anthropic-messages",
      headers: { "X-Title": "Clopsie", "X-Team": "Local" },
    });
  });

  it("rejects malformed or credential headers at parse time", () => {
    expect(() => parseArgs(["ai", "configure", "anthropic", "--model", "m", "--header", "missing-equals"])).toThrow(
      "name=value",
    );
    expect(() =>
      parseArgs(["ai", "configure", "anthropic", "--model", "m", "--header", "Authorization=Bearer secret-value"]),
    ).toThrow("not allowed in config");
  });

  it("requires the configure provider and model", () => {
    expect(() => parseArgs(["ai", "configure", "--model", "m"])).toThrow("needs a provider");
    expect(() => parseArgs(["ai", "configure", "anthropic"])).toThrow("needs --model");
  });

  it("parses ai status, test, and analyze", () => {
    expect(parseArgs(["ai", "status", "--json"])).toEqual({ kind: "ai", action: "status", json: true });
    expect(parseArgs(["ai", "test"])).toEqual({ kind: "ai", action: "test", json: false });
    expect(parseArgs(["ai", "analyze", "recording.arec", "--json"])).toEqual({
      kind: "ai",
      action: "analyze",
      file: "recording.arec",
      json: true,
    });
    expect(parseArgs(["ai", "analyze", "EMPTY.TXT"])).toEqual({
      kind: "ai",
      action: "analyze",
      file: "EMPTY.TXT",
      json: false,
    });
  });

  it("rejects video and binary analysis inputs", () => {
    expect(() => parseArgs(["ai", "analyze", "recording.mp4"])).toThrow("only .arec or .txt");
    expect(() => parseArgs(["ai", "analyze"])).toThrow("needs a file");
  });

  it("rejects unknown ai commands and options", () => {
    expect(() => parseArgs(["ai", "bogus"])).toThrow("unknown ai command");
    expect(() => parseArgs(["ai", "providers", "--limit", "3"])).toThrow("unknown option");
    expect(() => parseArgs(["ai", "status", "extra"])).toThrow("unexpected argument");
  });
});

describe("parseArgs link commands", () => {
  const fingerprint = "a".repeat(64);

  it("parses status and devices with json, transport, discovery, and state flags", () => {
    expect(parseArgs(["link", "status"])).toEqual({ kind: "link", action: "status", json: false, transport: "auto" });
    expect(parseArgs(["link", "status", "--json", "--transport", "lan", "--state-dir", "state"])).toEqual({
      kind: "link",
      action: "status",
      json: true,
      transport: "lan",
      stateDir: "state",
    });
    expect(parseArgs(["link", "devices", "--json"])).toEqual({
      kind: "link",
      action: "devices",
      json: true,
      transport: "auto",
      manual: [],
      includeMdns: true,
      includeAdb: true,
    });
    expect(
      parseArgs([
        "link",
        "devices",
        "--manual",
        "192.168.1.9:47923",
        "--manual",
        "[::1]:47923",
        "--no-mdns",
        "--no-adb",
        "--timeout-ms",
        "100",
      ]),
    ).toEqual({
      kind: "link",
      action: "devices",
      json: false,
      transport: "auto",
      manual: ["192.168.1.9:47923", "[::1]:47923"],
      includeMdns: false,
      includeAdb: false,
      timeoutMs: 100,
    });
  });

  it("parses pair host mode defaults and options", () => {
    expect(parseArgs(["link", "pair"])).toEqual({
      kind: "link",
      action: "pair",
      mode: "host",
      port: 47923,
      transport: "auto",
    });
    expect(
      parseArgs(["link", "pair", "--port", "48000", "--code-length", "8", "--ttl-ms", "60000", "--timeout-ms", "5000"]),
    ).toEqual({
      kind: "link",
      action: "pair",
      mode: "host",
      port: 48000,
      transport: "auto",
      codeLength: 8,
      ttlMs: 60000,
      timeoutMs: 5000,
    });
    expect(() => parseArgs(["link", "pair", "--port", "70000"])).toThrow("between 1 and 65535");
    expect(() => parseArgs(["link", "pair", "--code-length", "3"])).toThrow("between 4 and 12");
    expect(() => parseArgs(["link", "pair", "--code-length", "13"])).toThrow("between 4 and 12");
  });

  it("parses pair client mode for host or ADB serial", () => {
    expect(
      parseArgs([
        "link",
        "pair",
        "--host",
        "192.168.1.5",
        "--port",
        "47924",
        "--code",
        "123456",
        "--fingerprint",
        fingerprint,
        "--timeout-ms",
        "4000",
        "--state-dir",
        "state",
      ]),
    ).toEqual({
      kind: "link",
      action: "pair",
      mode: "client",
      host: "192.168.1.5",
      port: 47924,
      code: "123456",
      fingerprint,
      timeoutMs: 4000,
      transport: "auto",
      stateDir: "state",
    });
    expect(parseArgs(["link", "pair", "--serial", "R58M", "--code", "123456", "--transport", "adb"])).toEqual({
      kind: "link",
      action: "pair",
      mode: "client",
      serial: "R58M",
      port: 47923,
      code: "123456",
      transport: "adb",
    });
    expect(() => parseArgs(["link", "pair", "--host", "192.168.1.5"])).toThrow("needs --code");
    expect(() => parseArgs(["link", "pair", "--code", "123456"])).toThrow("needs --host");
    expect(() => parseArgs(["link", "pair", "--host", "h", "--serial", "s", "--code", "123456"])).toThrow(
      "cannot be used together",
    );
    expect(() => parseArgs(["link", "pair", "--host", "h", "--code", "123456", "--fingerprint", "bad"])).toThrow(
      "--fingerprint must be a 64-character hex SHA-256 fingerprint",
    );
    expect(() => parseArgs(["link", "pair", "--host", "h", "--code", "123456", "--code-length", "6"])).toThrow(
      "only valid in host pairing mode",
    );
  });

  it("parses listen with port, destination, and timeout", () => {
    expect(parseArgs(["link", "listen", "--port", "50000", "--transport", "adb"])).toEqual({
      kind: "link",
      action: "listen",
      port: 50000,
      transport: "adb",
    });
    expect(parseArgs(["link", "listen", "--out", "incoming", "--timeout-ms", "250", "--state-dir", "state"])).toEqual({
      kind: "link",
      action: "listen",
      port: 47923,
      transport: "auto",
      out: "incoming",
      timeoutMs: 250,
      stateDir: "state",
    });
    expect(() => parseArgs(["link", "listen", "--port", "abc"])).toThrow("between 1 and 65535");
  });

  it("parses watch with adb, interval, once, timeout, and destination", () => {
    expect(parseArgs(["link", "watch"])).toEqual({
      kind: "link",
      action: "watch",
      adb: false,
      transport: "auto",
      intervalMs: 5000,
      once: false,
    });
    expect(
      parseArgs(["link", "watch", "--adb", "--interval-ms", "250", "--timeout-ms", "100", "--once", "--out", "in"]),
    ).toEqual({
      kind: "link",
      action: "watch",
      adb: true,
      transport: "auto",
      intervalMs: 250,
      timeoutMs: 100,
      once: true,
      out: "in",
    });
    expect(() => parseArgs(["link", "watch", "--adb", "--transport", "lan"])).toThrow("cannot be combined");
    expect(() => parseArgs(["link", "watch", "--interval-ms", "0"])).toThrow("positive integer");
  });

  it("parses send, pull, and text with transport and bundle validation", () => {
    expect(parseArgs(["link", "send", "C:\\recordings\\clip.mp4", "--to", "pixel-9", "--transport", "adb"])).toEqual({
      kind: "link",
      action: "send",
      path: "C:\\recordings\\clip.mp4",
      to: "pixel-9",
      transport: "adb",
      bundle: false,
    });
    expect(parseArgs(["link", "send", "bundle-dir", "--to", "pixel-9", "--bundle", "--state-dir", "state"])).toEqual({
      kind: "link",
      action: "send",
      path: "bundle-dir",
      to: "pixel-9",
      transport: "auto",
      bundle: true,
      stateDir: "state",
    });
    expect(parseArgs(["link", "pull", "--to", "pixel-9"])).toEqual({
      kind: "link",
      action: "pull",
      to: "pixel-9",
      scope: "latest",
      transport: "auto",
    });
    expect(
      parseArgs([
        "link",
        "pull",
        "--to",
        "pixel-9",
        "--all",
        "--transport",
        "lan",
        "--timeout-ms",
        "1234",
        "--out",
        "incoming",
      ]),
    ).toEqual({
      kind: "link",
      action: "pull",
      to: "pixel-9",
      scope: "all",
      transport: "lan",
      timeoutMs: 1234,
      out: "incoming",
    });
    expect(parseArgs(["link", "text", "hello", "phone", "--to", "pixel-9", "--transport", "auto"])).toEqual({
      kind: "link",
      action: "text",
      message: "hello phone",
      to: "pixel-9",
      transport: "auto",
    });
    expect(() => parseArgs(["link", "send", "clip.mp4", "--to", "pixel-9", "--transport", "usb"])).toThrow(
      "--transport must be one of: auto, adb, lan",
    );
    expect(() => parseArgs(["link", "pull", "--to", "pixel-9", "--latest", "--all"])).toThrow("cannot be used together");
    expect(() => parseArgs(["link", "pull"])).toThrow("needs --to");
    expect(() => parseArgs(["link", "send", "clip.mp4"])).toThrow("needs --to");
    expect(() => parseArgs(["link", "text", "--to", "pixel-9"])).toThrow("needs a message");
    expect(() => parseArgs(["link", "text", "hi"])).toThrow("needs --to");
  });

  it("rejects unknown link commands and options", () => {
    expect(() => parseArgs(["link", "sync"])).toThrow("unknown link command");
    expect(() => parseArgs(["link", "status", "--json", "--port", "1"])).toThrow("unknown option");
    expect(() => parseArgs(["link", "devices", "--manual"])).toThrow("needs a value");
  });

  it("parses discovery diagnostics, QR, SAS, manual, and Tailscale pairing flags", () => {
    expect(
      parseArgs([
        "link",
        "devices",
        "--explain",
        "--no-broadcast",
        "--no-sweep",
        "--no-tailscale",
        "--cidr",
        "192.168.1.0/24",
      ]),
    ).toEqual({
      kind: "link",
      action: "devices",
      json: false,
      transport: "auto",
      manual: [],
      includeMdns: true,
      includeAdb: true,
      includeBroadcast: false,
      includeSweep: false,
      includeTailscale: false,
      explain: true,
      cidr: "192.168.1.0/24",
    });

    expect(parseArgs(["link", "pair", "--qr", "--sas"])).toEqual({
      kind: "link",
      action: "pair",
      mode: "host",
      port: 47923,
      transport: "auto",
      qr: true,
      sas: true,
    });

    expect(
      parseArgs([
        "link",
        "pair",
        "--manual",
        "192.168.1.9:47924",
        "--code",
        "123456",
        "--transport",
        "lan",
        "--sas",
      ]),
    ).toMatchObject({
      kind: "link",
      action: "pair",
      mode: "client",
      host: "192.168.1.9",
      port: 47924,
      manual: "192.168.1.9:47924",
      code: "123456",
      transport: "lan",
      sas: true,
    });

    expect(
      parseArgs(["link", "pair", "--tailscale", "pixel.tailnet.ts.net", "--code", "123456"]),
    ).toEqual({
      kind: "link",
      action: "pair",
      mode: "client",
      port: 47923,
      transport: "auto",
      tailscale: "pixel.tailnet.ts.net",
      code: "123456",
    });

    const qr = "clopsie://pair/v1?host=192.168.1.5&port=47923&fp=" + fingerprint + "&secret=" + "a".repeat(32);
    expect(parseArgs(["link", "pair", "--qr", qr])).toEqual({
      kind: "link",
      action: "pair",
      mode: "client",
      port: 47923,
      transport: "auto",
      qr,
    });
    expect(parseArgs(["link", "pair", "--qr=" + qr])).toMatchObject({ mode: "client", qr });
    expect(parseArgs(["link", "pair", "--qr", qr, "--trust-qr-sas"])).toMatchObject({
      mode: "client",
      qr,
      trustQrSas: true,
    });
    expect(() => parseArgs(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--trust-qr-sas"])).toThrow(
      "--trust-qr-sas",
    );
    expect(() => parseArgs(["link", "pair", "--qr", "--trust-qr-sas"])).toThrow("--trust-qr-sas");
    expect(
      parseArgs([
        "link",
        "listen",
        "--auto-accept",
        "--max-transfer-bytes",
        "1024",
        "--max-pending-offers",
        "4",
      ]),
    ).toMatchObject({ autoAccept: true, maxTransferBytes: 1024, maxPendingOffers: 4 });
    expect(() => parseArgs(["link", "listen", "--max-transfer-bytes", "0"])).toThrow("--max-transfer-bytes");
    expect(() => parseArgs(["link", "pair", "--manual", "bad host", "--code", "123456"])).toThrow("--manual");
    expect(() => parseArgs(["link", "pair", "--manual", "192.168.1.9:47924", "--tailscale", "x", "--code", "123456"])).toThrow(
      "cannot be used together",
    );
  });

  it("parses --reverse-port for ADB reverse tunnels and --sas <digits> confirmation", () => {
    expect(parseArgs(["link", "listen", "--reverse-port", "47926"])).toEqual({
      kind: "link",
      action: "listen",
      port: 47923,
      transport: "auto",
      reversePort: 47926,
    });
    expect(
      parseArgs(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--reverse-port", "48010"]),
    ).toEqual({
      kind: "link",
      action: "pair",
      mode: "client",
      port: 47923,
      transport: "auto",
      host: "192.168.1.5",
      code: "123456",
      reversePort: 48010,
    });
    expect(parseArgs(["link", "devices", "--explain", "--reverse-port", "47927"])).toMatchObject({
      action: "devices",
      explain: true,
      reversePort: 47927,
    });
    expect(() => parseArgs(["link", "listen", "--reverse-port", "70000"])).toThrow("between 1 and 65535");

    expect(parseArgs(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--sas", "123456"])).toEqual({
      kind: "link",
      action: "pair",
      mode: "client",
      port: 47923,
      transport: "auto",
      host: "192.168.1.5",
      code: "123456",
      sas: "123456",
    });
    expect(parseArgs(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--sas=654321"])).toMatchObject({
      mode: "client",
      sas: "654321",
    });
    expect(parseArgs(["link", "pair", "--sas", "123456"])).toEqual({
      kind: "link",
      action: "pair",
      mode: "host",
      port: 47923,
      transport: "auto",
      sas: "123456",
    });
    expect(() =>
      parseArgs(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--sas", "12345"]),
    ).toThrow("--sas must be a 6-digit numeric SAS");
    expect(() =>
      parseArgs(["link", "pair", "--host", "192.168.1.5", "--code", "123456", "--sas", "abcdef"]),
    ).toThrow("--sas must be a 6-digit numeric SAS");
  });
});
