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
  it("parses status and devices with json and transport", () => {
    expect(parseArgs(["link", "status"])).toEqual({ kind: "link", action: "status", json: false, transport: "auto" });
    expect(parseArgs(["link", "status", "--json", "--transport", "lan"])).toEqual({
      kind: "link",
      action: "status",
      json: true,
      transport: "lan",
    });
    expect(parseArgs(["link", "devices", "--json"])).toEqual({
      kind: "link",
      action: "devices",
      json: true,
      transport: "auto",
    });
  });

  it("parses pair and listen ports with the contract default", () => {
    expect(parseArgs(["link", "pair"])).toEqual({ kind: "link", action: "pair", port: 47923, transport: "auto" });
    expect(parseArgs(["link", "listen", "--port", "50000", "--transport", "adb"])).toEqual({
      kind: "link",
      action: "listen",
      port: 50000,
      transport: "adb",
    });
    expect(() => parseArgs(["link", "pair", "--port", "70000"])).toThrow("between 1 and 65535");
    expect(() => parseArgs(["link", "listen", "--port", "abc"])).toThrow("between 1 and 65535");
  });

  it("parses watch with adb", () => {
    expect(parseArgs(["link", "watch", "--adb"])).toEqual({
      kind: "link",
      action: "watch",
      adb: true,
      transport: "auto",
    });
    expect(parseArgs(["link", "watch"])).toEqual({
      kind: "link",
      action: "watch",
      adb: false,
      transport: "auto",
    });
    expect(() => parseArgs(["link", "watch", "--adb", "--transport", "lan"])).toThrow("cannot be combined");
  });

  it("parses send, pull, and text with transport validation", () => {
    expect(parseArgs(["link", "send", "C:\\recordings\\clip.mp4", "--to", "pixel-9", "--transport", "adb"])).toEqual({
      kind: "link",
      action: "send",
      path: "C:\\recordings\\clip.mp4",
      to: "pixel-9",
      transport: "adb",
    });
    expect(parseArgs(["link", "pull"])).toEqual({
      kind: "link",
      action: "pull",
      scope: "latest",
      transport: "auto",
    });
    expect(parseArgs(["link", "pull", "--all", "--transport", "lan"])).toEqual({
      kind: "link",
      action: "pull",
      scope: "all",
      transport: "lan",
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
    expect(() => parseArgs(["link", "pull", "--latest", "--all"])).toThrow("cannot be used together");
    expect(() => parseArgs(["link", "send", "clip.mp4"])).toThrow("needs --to");
    expect(() => parseArgs(["link", "text", "--to", "pixel-9"])).toThrow("needs a message");
  });

  it("rejects unknown link commands and options", () => {
    expect(() => parseArgs(["link", "sync"])).toThrow("unknown link command");
    expect(() => parseArgs(["link", "status", "--json", "--port", "1"])).toThrow("unknown option");
  });
});
