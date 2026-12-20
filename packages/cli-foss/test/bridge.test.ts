import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdbCommandResult, AdbRunner } from "@clopsie/link-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearRememberedSecrets } from "../src/ai/redact.js";
import { parseArgs, type BridgeCommand, type LinkCommand } from "../src/args.js";
import { runBridgeCommand } from "../src/bridge/commands.js";
import { ACCESSIBILITY_ENABLED_KEY, ACCESSIBILITY_SERVICES_KEY } from "../src/bridge/constants.js";
import type { BridgeContext } from "../src/bridge/types.js";

const SERIAL = "R58M123ABC";
const PKG = "org.clopsie.app";
const SERVICE = `${PKG}/org.clopsie.app.interactions.InteractionAccessibilityService`;

function result(stdout = "", exitCode = 0, stderr = ""): AdbCommandResult {
  return { stdout, stderr, exitCode };
}

interface FakeOptions {
  serial?: string;
  state?: string;
  sdk?: number;
  installed?: boolean;
  serviceRunning?: boolean;
  grantOk?: boolean;
  install?: { stdout?: string; stderr?: string; exitCode?: number };
  /** Return true to make a `settings put secure <key>` fail. */
  putFails?: (key: string) => boolean;
  /** Simulate a vendor that reverts the accessibility service list write. */
  revertServiceWrites?: boolean;
  settings?: Record<string, string | null>;
}

/** In-memory device + adb server for setup and status tests. */
class FakeAdb implements AdbRunner {
  readonly calls: string[][] = [];
  readonly serial: string;
  state: string;
  sdk: number;
  installed: boolean;
  serviceRunning: boolean;
  grantOk: boolean;
  install: { stdout: string; stderr: string; exitCode: number };
  putFails?: (key: string) => boolean;
  revertServiceWrites: boolean;
  settings = new Map<string, string | null>();
  forwards: Array<{ local: number; target: number }> = [];
  reverses: Array<{ phone: number; pc: number }> = [];
  private nextPort = 49_000;

  constructor(options: FakeOptions = {}) {
    this.serial = options.serial ?? SERIAL;
    this.state = options.state ?? "device";
    this.sdk = options.sdk ?? 33;
    this.installed = options.installed ?? true;
    this.serviceRunning = options.serviceRunning ?? true;
    this.grantOk = options.grantOk ?? true;
    this.install = {
      stdout: options.install?.stdout ?? "Success",
      stderr: options.install?.stderr ?? "",
      exitCode: options.install?.exitCode ?? 0,
    };
    this.putFails = options.putFails;
    this.revertServiceWrites = options.revertServiceWrites ?? false;
    for (const [key, value] of Object.entries(options.settings ?? {})) this.settings.set(key, value);
  }

  /** Calls that would change device or adb server state. */
  get mutatingCalls(): string[][] {
    return this.calls.filter((args) => {
      if (args[0] === "install") return true;
      const rest = args[0] === "-s" ? args.slice(2) : args;
      if (rest[0] === "forward" && rest[1] !== "--list") return true;
      if (rest[0] === "reverse" && rest[1] !== "--list") return true;
      if (rest[0] === "shell") {
        const command = rest.slice(1);
        if (command[0] === "settings" && (command[1] === "put" || command[1] === "delete")) return true;
        if (command[0] === "pm" && command[1] === "grant") return true;
      }
      return false;
    });
  }

  async run(args: string[]): Promise<AdbCommandResult> {
    this.calls.push([...args]);
    if (args[0] === "version") return result("Android Debug Bridge version 1.0.41");
    if (args[0] === "devices") {
      return result(`List of devices attached\n${this.serial}\t${this.state} product:clopsie model:SM_A032F device:a03\n`);
    }
    if (args[0] !== "-s") return result("", 1, `unexpected adb call: ${args.join(" ")}`);
    if (args[1] !== this.serial) return result("", 1, "device not found");
    const rest = args.slice(2);

    if (rest[0] === "install") {
      return result(this.install.stdout, this.install.exitCode, this.install.stderr);
    }
    if (rest[0] === "forward" && rest[1] === "--list") {
      return result(this.forwards.map((entry) => `${this.serial} tcp:${entry.local} tcp:${entry.target}`).join("\n"));
    }
    if (rest[0] === "forward" && rest[1] === "tcp:0") {
      const local = this.nextPort++;
      this.forwards.push({ local, target: Number(rest[2].replace("tcp:", "")) });
      return result(`${local}\n`);
    }
    if (rest[0] === "reverse" && rest[1] === "--list") {
      return result(this.reverses.map((entry) => `${this.serial} tcp:${entry.phone} tcp:${entry.pc}`).join("\n"));
    }
    if (rest[0] === "reverse") {
      this.reverses.push({
        phone: Number(rest[1].replace("tcp:", "")),
        pc: Number(rest[2].replace("tcp:", "")),
      });
      return result("");
    }
    if (rest[0] !== "shell") return result("", 1, `unexpected adb call: ${args.join(" ")}`);

    const command = rest.slice(1);
    if (command[0] === "getprop") {
      return result(
        `[ro.build.version.sdk]: [${this.sdk}]\n[ro.build.version.release]: [13]\n[ro.product.model]: [SM-A032F]\n[ro.product.cpu.abi]: [arm64-v8a]\n`,
      );
    }
    if (command[0] === "pm" && command[1] === "path") {
      return result(this.installed ? "package:/data/app/~~abc/base.apk\n" : "");
    }
    if (command[0] === "pm" && command[1] === "grant") {
      return this.grantOk ? result("") : result("", 1, `Permission ${command[3]} is not a changeable permission type`);
    }
    if (command[0] === "settings" && command[1] === "get") {
      const value = this.settings.get(command[3]);
      return result(value === undefined || value === null ? "null" : value);
    }
    if (command[0] === "settings" && command[1] === "put") {
      const key = command[3];
      if (this.putFails?.(key)) return result("", 1, "settings write failed");
      if (key === ACCESSIBILITY_SERVICES_KEY && this.revertServiceWrites) {
        return result("");
      }
      this.settings.set(key, command[4]);
      return result("");
    }
    if (command[0] === "settings" && command[1] === "delete") {
      this.settings.delete(command[3]);
      return result("");
    }
    if (command[0] === "dumpsys" && command[1] === "package") {
      return this.installed
        ? result(`Packages:\n  Package [${PKG}] (abc):\n    versionCode=7 minSdk=26 targetSdk=36\n    versionName=0.1.0-dev\n`)
        : result("", 1, "Unable to find package");
    }
    if (command[0] === "dumpsys" && command[1] === "activity") {
      return result(
        this.serviceRunning
          ? `Services:\n  ServiceRecord{aa1 u0 ${PKG}/.agentbridge.AgentBridgeService}`
          : "Services:\n",
      );
    }
    return result("", 1, `unhandled shell command: ${command.join(" ")}`);
  }
}

let workDir: string;
let stateDir: string;
let apkPath: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "clopsie-bridge-test-"));
  stateDir = join(workDir, "link-state");
  await mkdir(stateDir, { recursive: true });
  apkPath = join(workDir, "clopsie.apk");
  await writeFile(apkPath, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]));
  clearRememberedSecrets();
});

afterEach(async () => {
  clearRememberedSecrets();
  await rm(workDir, { recursive: true, force: true });
});

interface RunOptions {
  argv: string[];
  fake: FakeAdb;
  runLink?: (command: LinkCommand, context: { write?: (text: string) => void }) => Promise<number>;
  probe?: boolean;
  extra?: Partial<BridgeContext>;
}

async function run(options: RunOptions): Promise<{ code: number; out: string; err: string; json: any }> {
  const parsed = parseArgs(options.argv);
  if (parsed.kind !== "bridge") throw new Error("expected a bridge command");
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBridgeCommand(parsed as BridgeCommand, {
    adb: options.fake,
    cwd: workDir,
    env: { CLOPSIE_LINK_STATE_DIR: stateDir },
    write: (text) => out.push(text),
    writeError: (text) => err.push(text),
    probeTcp: async () => options.probe ?? true,
    ...(options.runLink === undefined
      ? {}
      : { runLink: async (command: LinkCommand, context: { write?: (text: string) => void }) => options.runLink!(command, context) }),
    ...options.extra,
  });
  const text = out.join("");
  let json: any = undefined;
  if (text.trim().startsWith("{")) json = JSON.parse(text);
  return { code, out: text, err: err.join(""), json };
}

function setupArgv(extra: string[] = []): string[] {
  return ["bridge", "setup", "--serial", SERIAL, "--apk", apkPath, "--json", ...extra];
}

const pairedPeer = {
  version: 1,
  peers: [
    {
      device: { id: "phone-1", name: "Samsung A03", platform: "android", version: "0.1.0" },
      fingerprint: "a".repeat(64),
      pairedAt: 1,
      adbSerial: SERIAL,
    },
  ],
};

describe("clopsie bridge setup", () => {
  it("runs every step, enables accessibility, pairs, and reports ready", async () => {
    await writeFile(join(stateDir, "peers.json"), JSON.stringify(pairedPeer), "utf8");
    const fake = new FakeAdb({
      settings: {
        [ACCESSIBILITY_SERVICES_KEY]: "com.example.talkback/com.example.TalkBack",
        [ACCESSIBILITY_ENABLED_KEY]: "1",
      },
    });
    const linkCalls: LinkCommand[] = [];
    const { code, out, json } = await run({
      argv: setupArgv(["--pair-code", "123456"]),
      fake,
      runLink: async (command, context) => {
        linkCalls.push(command);
        context.write?.("SAS: 654321\n");
        context.write?.("Paired with Samsung A03 (phone-1)\n");
        return 0;
      },
    });

    expect(code).toBe(0);
    expect(json.ok).toBe(true);
    expect(json.ready).toBe(true);
    expect(json.serial).toBe(SERIAL);
    expect(json.device).toMatchObject({ sdk: 33, abi: "arm64-v8a", model: "SM-A032F" });

    const statuses = Object.fromEntries(json.steps.map((step: any) => [step.id, step.status]));
    expect(statuses).toMatchObject({
      device: "ok",
      install: "changed",
      grant: "ok",
      accessibility: "changed",
      tunnel: "changed",
      pair: "changed",
      health: "ok",
    });

    // Existing services are preserved and the Clopsie service is appended once.
    expect(fake.settings.get(ACCESSIBILITY_SERVICES_KEY)).toBe(
      `com.example.talkback/com.example.TalkBack:${SERVICE}`,
    );
    expect(fake.settings.get(ACCESSIBILITY_ENABLED_KEY)).toBe("1");
    expect(fake.forwards).toEqual([{ local: 49_000, target: 47924 }]);
    expect(fake.reverses).toEqual([{ phone: 47925, pc: 47923 }]);

    expect(linkCalls).toHaveLength(1);
    expect(linkCalls[0]).toMatchObject({
      kind: "link",
      action: "pair",
      mode: "client",
      serial: SERIAL,
      port: 47923,
      transport: "adb",
      code: "123456",
    });

    // SAS digits are a comparison value: never in JSON, and the code never at all.
    expect(out).not.toContain("654321");
    expect(out).not.toContain("123456");
    expect(json.steps.find((step: any) => step.id === "pair").output).toEqual([
      "Paired with Samsung A03 (phone-1)",
    ]);
  });

  it("is idempotent on a second run", async () => {
    const fake = new FakeAdb({
      settings: { [ACCESSIBILITY_SERVICES_KEY]: SERVICE, [ACCESSIBILITY_ENABLED_KEY]: "1" },
    });
    await writeFile(join(stateDir, "peers.json"), JSON.stringify(pairedPeer), "utf8");

    const first = await run({ argv: setupArgv(["--skip-install"]), fake });
    expect(first.code).toBe(0);
    const second = await run({ argv: setupArgv(["--skip-install"]), fake });
    expect(second.code).toBe(0);

    expect(fake.settings.get(ACCESSIBILITY_SERVICES_KEY)).toBe(SERVICE);
    expect(fake.forwards).toHaveLength(1);
    expect(fake.reverses).toHaveLength(1);

    const statuses = Object.fromEntries(second.json.steps.map((step: any) => [step.id, step.status]));
    expect(statuses.accessibility).toBe("ok");
    expect(statuses.tunnel).toBe("ok");
    expect(statuses.pair).toBe("ok");
    expect(second.json.steps.find((step: any) => step.id === "pair").detail).toContain("already paired");
    expect(second.json.ready).toBe(true);
  });

  it("changes nothing in a dry run", async () => {
    const fake = new FakeAdb();
    const { code, json } = await run({ argv: setupArgv(["--dry-run", "--pair-code", "123456"]), fake });

    expect(code).toBe(0);
    expect(fake.mutatingCalls).toEqual([]);
    expect(json.dryRun).toBe(true);
    const dryStatuses = Object.fromEntries(json.steps.map((step: any) => [step.id, step.status]));
    expect(dryStatuses).toMatchObject({
      install: "planned",
      grant: "planned",
      accessibility: "planned",
      tunnel: "planned",
      pair: "planned",
    });
    expect(json.plan.join("\n")).toContain("install -r");
    expect(json.plan.join("\n")).toContain(`settings put secure ${ACCESSIBILITY_SERVICES_KEY}`);
    expect(json.plan.join("\n")).toContain("forward tcp:0 tcp:47924");
    expect(json.plan.join("\n")).toContain("reverse tcp:47925 tcp:47923");
    expect(json.humanSteps).toEqual([]);
  });

  it("fails early for a serial that is not connected", async () => {
    const fake = new FakeAdb({ serial: "OTHER" });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(1);
    expect(json.ok).toBe(false);
    expect(json.steps.at(-1)).toMatchObject({ id: "device", status: "failed" });
    expect(json.steps.at(-1).detail).toContain(`device ${SERIAL} was not found`);
    expect(json.humanSteps.join("\n")).toContain("adb devices -l");
    expect(fake.mutatingCalls).toEqual([]);
  });

  it("fails with the accept-the-prompt step when the device is unauthorized", async () => {
    const fake = new FakeAdb({ state: "unauthorized" });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(1);
    expect(json.steps.at(-1).detail).toContain("is unauthorized");
    expect(json.humanSteps.join("\n")).toContain("Allow USB debugging");
    expect(fake.mutatingCalls).toEqual([]);
  });

  it("rejects an unsupported Android version without changing anything", async () => {
    const fake = new FakeAdb({ sdk: 25 });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(1);
    expect(json.steps.at(-1).detail).toContain("below the supported minimum");
    expect(fake.mutatingCalls).toEqual([]);
  });

  it("reports a missing APK instead of downloading one", async () => {
    const fake = new FakeAdb();
    const { code, json } = await run({
      argv: ["bridge", "setup", "--serial", SERIAL, "--apk", join(workDir, "missing.apk"), "--json"],
      fake,
    });

    expect(code).toBe(1);
    expect(json.steps.at(-1)).toMatchObject({ id: "install", status: "failed" });
    expect(json.steps.at(-1).detail).toContain("APK not found");
    expect(json.humanSteps.join("\n")).toContain("never downloads one");
    expect(fake.calls.some((args) => args[0] === "install")).toBe(false);
  });

  it("rejects a file that is not a ZIP/APK", async () => {
    const fake = new FakeAdb();
    const notApk = join(workDir, "notes.apk");
    await writeFile(notApk, "not an apk", "utf8");
    const { code, json } = await run({
      argv: ["bridge", "setup", "--serial", SERIAL, "--apk", notApk, "--json"],
      fake,
    });

    expect(code).toBe(1);
    expect(json.steps.at(-1).detail).toContain("missing PK header");
  });

  it("explains an install failure", async () => {
    const fake = new FakeAdb({ install: { stdout: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]", exitCode: 1 } });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(1);
    expect(json.steps.at(-1).id).toBe("install");
    expect(json.humanSteps.join("\n")).toContain("signed with a different key");
  });

  it("continues when WRITE_SECURE_SETTINGS is not declared and names the Android gap", async () => {
    await writeFile(join(stateDir, "peers.json"), JSON.stringify(pairedPeer), "utf8");
    const fake = new FakeAdb({ grantOk: false });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(0);
    const grant = json.steps.find((step: any) => step.id === "grant");
    expect(grant.status).toBe("warning");
    expect(grant.detail).toContain("does not declare");
    expect(json.humanSteps.join("\n")).toContain("uses-permission android:name=\"android.permission.WRITE_SECURE_SETTINGS\"");
  });

  it("restores the exact prior accessibility values when the write does not stick", async () => {
    const fake = new FakeAdb({
      revertServiceWrites: true,
      settings: {
        [ACCESSIBILITY_SERVICES_KEY]: "com.example.talkback/com.example.TalkBack",
        [ACCESSIBILITY_ENABLED_KEY]: "0",
      },
    });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(1);
    const accessibility = json.steps.find((step: any) => step.id === "accessibility");
    expect(accessibility.status).toBe("failed");
    expect(json.steps.at(-1)).toMatchObject({ id: "restore", status: "ok" });
    expect(fake.settings.get(ACCESSIBILITY_SERVICES_KEY)).toBe("com.example.talkback/com.example.TalkBack");
    expect(fake.settings.get(ACCESSIBILITY_ENABLED_KEY)).toBe("0");
    expect(fake.forwards).toHaveLength(0);
  });

  it("restores unset secure settings when the first accessibility write fails", async () => {
    const fake = new FakeAdb({ putFails: (key) => key === ACCESSIBILITY_SERVICES_KEY });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(1);
    const accessibility = json.steps.find((step: any) => step.id === "accessibility");
    expect(accessibility.status).toBe("failed");
    expect(accessibility.detail).toContain("could not enable the accessibility service list");
    expect(json.steps.at(-1)).toMatchObject({ id: "restore", status: "ok" });
    expect(fake.settings.has(ACCESSIBILITY_SERVICES_KEY)).toBe(false);
    expect(fake.settings.has(ACCESSIBILITY_ENABLED_KEY)).toBe(false);
  });

  it("restores prior values when pairing fails and never leaks the code", async () => {
    const fake = new FakeAdb({
      settings: { [ACCESSIBILITY_SERVICES_KEY]: "com.example.talkback/com.example.TalkBack", [ACCESSIBILITY_ENABLED_KEY]: "1" },
    });
    const { code, out, json } = await run({
      argv: setupArgv(["--pair-code", "246810"]),
      fake,
      runLink: async () => {
        throw new Error("pairing rejected for code 246810");
      },
    });

    expect(code).toBe(1);
    expect(json.steps.at(-2)).toMatchObject({ id: "pair", status: "failed" });
    expect(json.steps.at(-1)).toMatchObject({ id: "restore", status: "ok" });
    expect(out).not.toContain("246810");
    expect(json.steps.at(-2).detail).toContain("[REDACTED]");
    expect(fake.settings.get(ACCESSIBILITY_SERVICES_KEY)).toBe("com.example.talkback/com.example.TalkBack");
  });

  it("skips pairing with exact human steps when no code is given and nothing is paired", async () => {
    const fake = new FakeAdb({ serviceRunning: false });
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(2);
    expect(json.steps.find((step: any) => step.id === "pair").status).toBe("skipped");
    expect(json.humanSteps.join("\n")).toContain("Clopsie > Link");
    expect(json.humanSteps.join("\n")).toContain("--pair-code <code>");
    expect(json.ready).toBe(false);
  });

  it("skips pairing when the serial is already a paired peer", async () => {
    await writeFile(join(stateDir, "peers.json"), JSON.stringify(pairedPeer), "utf8");
    const fake = new FakeAdb();
    const { code, json } = await run({ argv: setupArgv(), fake });

    expect(code).toBe(0);
    const pair = json.steps.find((step: any) => step.id === "pair");
    expect(pair.status).toBe("ok");
    expect(pair.detail).toContain("already paired with Samsung A03");
  });

  it("reports not-ready with human steps while the bridge service is off", async () => {
    await writeFile(join(stateDir, "peers.json"), JSON.stringify(pairedPeer), "utf8");
    const fake = new FakeAdb({ serviceRunning: false });
    const { code, json } = await run({ argv: setupArgv(["--skip-install"]), fake });

    expect(code).toBe(2);
    expect(json.ok).toBe(true);
    expect(json.ready).toBe(false);
    expect(json.health.ok).toBe(false);
    const service = json.health.checks.find((check: any) => check.id === "service");
    expect(service.status).toBe("failed");
    expect(json.humanSteps.join("\n")).toContain("turn on Agent Bridge");
    expect(json.humanSteps.join("\n")).toContain("not exported");
  });

  it("honours --skip flags instead of running those steps", async () => {
    const fake = new FakeAdb();
    const { code } = await run({
      argv: setupArgv([
        "--skip-install",
        "--skip-grant",
        "--skip-accessibility",
        "--skip-tunnel",
        "--skip-pair",
      ]),
      fake,
    });

    expect(code).toBe(2);
    expect(fake.mutatingCalls).toEqual([]);
  });
});

describe("clopsie bridge status", () => {
  const statusArgv = (extra: string[] = []): string[] => [
    "bridge",
    "status",
    "--serial",
    SERIAL,
    "--json",
    ...extra,
  ];

  it("reports ready for a healthy device without changing state", async () => {
    await writeFile(join(stateDir, "peers.json"), JSON.stringify(pairedPeer), "utf8");
    const fake = new FakeAdb({
      settings: { [ACCESSIBILITY_SERVICES_KEY]: SERVICE, [ACCESSIBILITY_ENABLED_KEY]: "1" },
    });
    fake.forwards.push({ local: 49_123, target: 47924 });
    fake.reverses.push({ phone: 47925, pc: 47923 });

    const { code, json } = await run({ argv: statusArgv(), fake });

    expect(code).toBe(0);
    expect(json.ok).toBe(true);
    expect(json.device.model).toBe("SM-A032F");
    const ids = json.checks.map((check: any) => check.id);
    expect(ids).toEqual(["package", "accessibility", "service", "forward", "listener", "pairing", "reverse"]);
    expect(fake.mutatingCalls).toEqual([]);
  });

  it("exits 2 and names the exact phone steps when the bridge is not ready", async () => {
    const fake = new FakeAdb({ serviceRunning: false });
    const { code, json } = await run({ argv: statusArgv(), fake });

    expect(code).toBe(2);
    expect(json.ok).toBe(false);
    const failed = json.checks.filter((check: any) => check.status === "failed").map((check: any) => check.id);
    expect(failed).toContain("service");
    expect(json.humanSteps.join("\n")).toContain("Clopsie > Settings");
    expect(json.humanSteps.join("\n")).toContain("clopsie bridge status --serial");
  });

  it("fails with a device error instead of an empty health report", async () => {
    const fake = new FakeAdb({ serial: "OTHER" });
    const { code, err } = await run({ argv: statusArgv(), fake });

    expect(code).toBe(1);
    expect(err).toContain(`device ${SERIAL} was not found`);
  });
});