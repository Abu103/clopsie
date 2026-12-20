import { describe, expect, it } from "vitest";
import { parseArgs, type BridgeSetupCommand, type BridgeStatusCommand } from "../src/args.js";
import { renderHelp } from "../src/help.js";

function setupArgs(extra: string[] = []): BridgeSetupCommand {
  const command = parseArgs(["bridge", "setup", "--serial", "R58M123ABC", "--apk", "app.apk", ...extra]);
  if (command.kind !== "bridge" || command.action !== "setup") throw new Error("expected bridge setup");
  return command;
}

function statusArgs(extra: string[] = []): BridgeStatusCommand {
  const command = parseArgs(["bridge", "status", "--serial", "R58M123ABC", ...extra]);
  if (command.kind !== "bridge" || command.action !== "status") throw new Error("expected bridge status");
  return command;
}

describe("bridge argument parsing", () => {
  it("requires an explicit serial", () => {
    expect(() => parseArgs(["bridge", "setup", "--apk", "app.apk"])).toThrow(/needs --serial/);
    expect(() => parseArgs(["bridge", "status"])).toThrow(/needs --serial/);
  });

  it("requires an apk unless install is skipped", () => {
    expect(() => parseArgs(["bridge", "setup", "--serial", "dev"])).toThrow(/needs --apk/);
    const command = setupArgs(["--skip-install"]);
    expect(command.skip.install).toBe(true);
    expect(command.apk).toBe("app.apk");
  });

  it("validates the serial like link-core does", () => {
    expect(() => parseArgs(["bridge", "setup", "--serial", "", "--apk", "a.apk"])).toThrow(/needs a value/);
    expect(() => parseArgs(["bridge", "setup", "--serial", "-s", "--apk", "a.apk"])).toThrow(/must not start with '-'/);
    expect(() => parseArgs(["bridge", "setup", "--serial", "has space", "--apk", "a.apk"])).toThrow(
      /whitespace or control/,
    );
    expect(() => parseArgs(["bridge", "setup", "--serial", "x".repeat(129), "--apk", "a.apk"])).toThrow(
      /at most 128 characters/,
    );
    expect(statusArgs().serial).toBe("R58M123ABC");
  });

  it("defaults ports to the documented bridge path", () => {
    const command = setupArgs();
    expect(command.linkPort).toBe(47923);
    expect(command.bridgePort).toBe(47924);
    expect(command.reversePort).toBe(47925);
    expect(command.reverse).toBe(true);
    expect(command.dryRun).toBe(false);
    expect(command.json).toBe(false);
  });

  it("accepts port overrides and --no-reverse", () => {
    const command = setupArgs(["--port", "48000", "--bridge-port", "48001", "--reverse-port", "48002", "--no-reverse"]);
    expect(command.linkPort).toBe(48000);
    expect(command.bridgePort).toBe(48001);
    expect(command.reversePort).toBe(48002);
    expect(command.reverse).toBe(false);
    expect(() => setupArgs(["--bridge-port", "70000"])).toThrow(/between 1 and 65535/);
  });

  it("parses pairing inputs and rejects contradictions", () => {
    expect(setupArgs(["--pair-code", "123456"]).pairCode).toBe("123456");
    expect(() => setupArgs(["--pair-code", "12"])).toThrow(/4-12 digit/);
    expect(() => setupArgs(["--pair-code", "123456", "--qr", "clopsie://pair/v1?x=1"])).toThrow(
      /cannot be used together/,
    );
    expect(() => setupArgs(["--qr", "clopsie://pair/v1?x=1", "--skip-pair"])).toThrow(/--skip-pair cannot/);
    expect(() => setupArgs(["--qr"])).toThrow(/needs a QR payload/);
    expect(() => setupArgs(["--fingerprint", "abc"])).toThrow(/64-character hex/);
    expect(setupArgs(["--fingerprint", "a".repeat(64)]).fingerprint).toBe("a".repeat(64));
  });

  it("normalizes --sas forms exactly like link pair", () => {
    expect(setupArgs(["--sas"]).sas).toBe(true);
    expect(setupArgs(["--sas", "123456"]).sas).toBe("123456");
    expect(setupArgs(["--sas=654321"]).sas).toBe("654321");
    expect(() => setupArgs(["--sas", "12"])).toThrow(/6-digit/);
    expect(() => setupArgs(["--sas", "--sas=123456"])).toThrow(/cannot be combined/);
  });

  it("parses skip flags, dry run, json, timeout, and state dir", () => {
    const command = setupArgs([
      "--skip-install",
      "--skip-grant",
      "--skip-accessibility",
      "--skip-tunnel",
      "--skip-pair",
      "--dry-run",
      "--json",
      "--timeout-ms",
      "5000",
      "--state-dir",
      "state",
    ]);
    expect(command.skip).toEqual({ install: true, grant: true, accessibility: true, tunnel: true, pair: true });
    expect(command.dryRun).toBe(true);
    expect(command.json).toBe(true);
    expect(command.timeoutMs).toBe(5000);
    expect(command.stateDir).toBe("state");
  });

  it("rejects unknown options and positionals", () => {
    expect(() => setupArgs(["--nope"])).toThrow(/unknown option/);
    expect(() => parseArgs(["bridge", "setup", "extra", "--serial", "dev", "--apk", "a.apk"])).toThrow(
      /unexpected argument/,
    );
    expect(() => parseArgs(["bridge", "frobnicate"])).toThrow(/unknown bridge command/);
  });

  it("routes bridge help", () => {
    expect(parseArgs(["bridge", "--help"])).toEqual({ kind: "help", topic: "bridge" });
    expect(parseArgs(["bridge", "setup", "-h"])).toEqual({ kind: "help", topic: "bridge" });
    expect(parseArgs(["bridge"])).toEqual({ kind: "help", topic: "bridge" });
  });

  it("documents setup, restore, and secret handling in help", () => {
    const help = renderHelp("bridge");
    expect(help).toContain("clopsie bridge setup --serial <adb-serial> --apk <path>");
    expect(help).toContain("clopsie bridge status --serial <adb-serial>");
    expect(help).toContain("enabled_accessibility_services");
    expect(help).toContain("never printed or logged");
    expect(help).toContain("forward tcp:0 tcp:47924");
    expect(renderHelp()).toContain("clopsie bridge <command> [options]");
  });
});