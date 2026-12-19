import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import { renderHelp, VERSION } from "../src/help.js";

describe("help text", () => {
  it("keeps the existing global commands and options", () => {
    const help = renderHelp();
    expect(help).toContain(`clopsie ${VERSION}`);
    expect(help).toContain("clopsie doctor [--json]");
    expect(help).toContain("clopsie sources [--json]");
    expect(help).toContain("clopsie record [options]");
    expect(help).toContain("clopsie ai providers");
    expect(help).toContain("clopsie link status");
    expect(help).toContain("--json");
    expect(help).toContain("--transport auto|adb|lan");
    expect(help).toContain("No account, telemetry, upload, payment, or Clipy server is used.");
  });

  it("documents all ai subcommands and key handling", () => {
    const help = renderHelp("ai");
    for (const line of [
      "clopsie ai providers",
      "clopsie ai models",
      "clopsie ai configure",
      "clopsie ai status",
      "clopsie ai test",
      "clopsie ai analyze",
      "CLOPSIE_API_KEY_<PROVIDER>",
      "CLOPSIE_API_KEY",
      "never written to config, logs, or errors",
      "CLOPSIE_CONFIG_DIR",
    ]) {
      expect(help).toContain(line);
    }
  });

  it("documents link subcommands, transport modes, and the Link v1 pull limitation", () => {
    const help = renderHelp("link");
    for (const line of [
      "clopsie link status",
      "clopsie link devices",
      "clopsie link pair",
      "clopsie link listen",
      "clopsie link watch",
      "clopsie link send",
      "clopsie link pull",
      "clopsie link text",
      "--transport auto|adb|lan",
      "--port 47923",
      "--reverse-port",
      "47925",
      "--sas <digits>",
      "--state-dir",
      "--manual",
      "--once",
      "Set-NetConnectionProfile",
      "link devices --explain",
      "Link v1 has no pull-request message",
      "peer must push offers on connect",
    ]) {
      expect(help).toContain(line);
    }
  });

  it("routes group help through parseArgs", () => {
    expect(parseArgs(["ai", "--help"])).toEqual({ kind: "help", topic: "ai" });
    expect(parseArgs(["link", "-h"])).toEqual({ kind: "help", topic: "link" });
  });
});
