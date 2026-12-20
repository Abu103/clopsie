/**
 * `clopsie bridge setup`: make one ADB device ready for the Clopsie Agent Bridge.
 *
 * Every state change is a separate step so a failure names what broke and what
 * a human must do. Steps are safe to re-run: install uses `-r`, the
 * accessibility list is de-duplicated, an existing forward is reused, reverse
 * tunnels are idempotent, and pairing is skipped when this serial is already a
 * paired peer. A hard failure after the accessibility change restores the exact
 * prior secure settings values.
 */

import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { defaultLinkStateDir, NodeAdbRunner } from "@clopsie/link-core";
import type { BridgeSetupCommand, LinkCommand } from "../args.js";
import { runLinkCommand, type LinkCommandContext } from "../link/commands.js";
import { errorMessage, redactSecrets } from "../ai/redact.js";
import {
  enableAccessibility,
  hasClopsieService,
  readAccessibility,
  restoreAccessibility,
  type AccessibilityState,
} from "./accessibility.js";
import { BridgeAdb, failureDetail } from "./adb.js";
import {
  ACCESSIBILITY_SERVICES_KEY,
  CLOPSIE_ACCESSIBILITY_SERVICE,
  CLOPSIE_PACKAGE,
  WRITE_SECURE_SETTINGS,
} from "./constants.js";
import { probeDevice, readInstalledVersion } from "./device.js";
import { checkBridgeHealth, readPairedPeers } from "./health.js";
import { ensureForward, ensureReverse } from "./tunnel.js";
import {
  BridgeSetupError,
  type BridgeContext,
  type BridgeEndpoints,
  type SetupReport,
  type StepResult,
} from "./types.js";

const STEP_TITLES: Record<string, string> = {
  adb: "ADB",
  device: "Device",
  install: "Install / update APK",
  grant: "Grant WRITE_SECURE_SETTINGS",
  accessibility: "Enable accessibility service",
  tunnel: "ADB tunnels",
  pair: "Pair over ADB",
  restore: "Restore secure settings",
  health: "Bridge health",
};

function ok(id: string, detail?: string): StepResult {
  return { id, title: STEP_TITLES[id] ?? id, status: "ok", ...(detail === undefined ? {} : { detail }) };
}

function changed(id: string, detail: string): StepResult {
  return { id, title: STEP_TITLES[id] ?? id, status: "changed", detail };
}

function skipped(id: string, detail: string, human?: string[]): StepResult {
  return {
    id,
    title: STEP_TITLES[id] ?? id,
    status: "skipped",
    detail,
    ...(human === undefined ? {} : { human }),
  };
}

function planned(id: string, detail: string): StepResult {
  return { id, title: STEP_TITLES[id] ?? id, status: "planned", detail };
}

function warning(id: string, detail: string, human?: string[]): StepResult {
  return {
    id,
    title: STEP_TITLES[id] ?? id,
    status: "warning",
    detail,
    ...(human === undefined ? {} : { human }),
  };
}

export function resolveBridgeStateDir(override: string | undefined, context: BridgeContext): string {
  const env = context.env ?? process.env;
  const value = override ?? env.CLOPSIE_LINK_STATE_DIR;
  const cwd = context.cwd ?? process.cwd();
  if (typeof value === "string" && value.trim() !== "") return resolve(cwd, value.trim());
  return defaultLinkStateDir();
}

interface ApkFile {
  path: string;
  bytes: number;
}

async function inspectApk(apkPath: string, cwd: string): Promise<ApkFile> {
  const path = isAbsolute(apkPath) ? apkPath : resolve(cwd, apkPath);
  if (!path.toLowerCase().endsWith(".apk")) {
    throw new BridgeSetupError(`not an .apk file: ${path}`, "install", [
      "Pass a Clopsie APK built by CI (clopsie-android-debug.apk) with --apk <path>.",
    ]);
  }
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new BridgeSetupError(
      code === "ENOENT" ? `APK not found: ${path}` : `could not read ${path}: ${code ?? errorMessage(error)}`,
      "install",
      [
        "Pass the path to an APK you already have; clopsie bridge setup never downloads one.",
        "CI publishes clopsie-android-debug.apk as an Android job artifact.",
      ],
    );
  }
  if (!info.isFile()) {
    throw new BridgeSetupError(`not a file: ${path}`, "install", ["Pass the APK file itself, not a folder."]);
  }
  if (info.size === 0) {
    throw new BridgeSetupError(`APK is empty: ${path}`, "install", ["Download or rebuild the APK, then retry."]);
  }
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(2);
    await handle.read(header, 0, 2, 0);
    if (header.toString("latin1") !== "PK") {
      throw new BridgeSetupError(`${path} is not a ZIP/APK archive (missing PK header)`, "install", [
        "Check the path; an APK is a ZIP archive.",
      ]);
    }
  } finally {
    await handle.close();
  }
  return { path, bytes: info.size };
}

function installHints(raw: string): string[] {
  if (/UPDATE_INCOMPATIBLE|signatures do not match/i.test(raw)) {
    return [
      "The installed copy was signed with a different key. Uninstall it first:",
      `\`adb uninstall ${CLOPSIE_PACKAGE}\`, then re-run setup.`,
    ];
  }
  if (/INSUFFICIENT_STORAGE|No space left/i.test(raw)) {
    return ["Free space on the phone, then re-run setup."];
  }
  if (/VERSION_DOWNGRADE/i.test(raw)) {
    return ["The APK is older than the installed build; install a newer APK or uninstall the current one."];
  }
  return ["Confirm the APK matches this device ABI and that `adb devices -l` still shows it as `device`."];
}

async function installStep(
  adb: BridgeAdb,
  serial: string,
  apk: ApkFile,
): Promise<StepResult> {
  const call = await adb.serialCall(serial, ["install", "-r", apk.path], {
    mutates: true,
    note: `adb -s ${serial} install -r "${apk.path}"`,
  });
  if (call.skipped) return planned("install", `would install ${apk.path} (${apk.bytes} bytes) with -r`);
  const result = call.result;
  if (!result || result.exitCode !== 0 || !/Success/i.test(result.stdout)) {
    throw new BridgeSetupError(
      `install failed: ${failureDetail(result)}`,
      "install",
      installHints(`${result?.stderr ?? ""} ${result?.stdout ?? ""}`),
    );
  }
  const version = await readInstalledVersion(adb, serial, CLOPSIE_PACKAGE);
  const suffix = version === undefined ? "" : ` (${version})`;
  return changed("install", `installed ${apk.path} with adb install -r${suffix}`);
}

async function grantStep(adb: BridgeAdb, serial: string): Promise<StepResult> {
  const call = await adb.shell(serial, ["pm", "grant", CLOPSIE_PACKAGE, WRITE_SECURE_SETTINGS], {
    mutates: true,
    note: `adb -s ${serial} shell pm grant ${CLOPSIE_PACKAGE} ${WRITE_SECURE_SETTINGS}`,
  });
  if (call.skipped) {
    return planned("grant", `would grant ${WRITE_SECURE_SETTINGS} to ${CLOPSIE_PACKAGE} (best effort)`);
  }
  const result = call.result;
  if (result && result.exitCode === 0) {
    return ok("grant", `${WRITE_SECURE_SETTINGS} granted to ${CLOPSIE_PACKAGE}`);
  }
  const raw = `${result?.stderr ?? ""} ${result?.stdout ?? ""}`;
  const notDeclared = /not a changeable permission|Unknown permission|does not allow/i.test(raw);
  return warning(
    "grant",
    notDeclared
      ? `${CLOPSIE_PACKAGE} does not declare ${WRITE_SECURE_SETTINGS}, so pm grant cannot grant it`
      : `pm grant failed: ${failureDetail(result)}`,
    [
      notDeclared
        ? "Android side (issue #63 gap): add <uses-permission android:name=\"android.permission.WRITE_SECURE_SETTINGS\" /> to the app manifest so pm grant works."
        : `Run \`adb -s ${serial} shell pm grant ${CLOPSIE_PACKAGE} ${WRITE_SECURE_SETTINGS}\` by hand to see the full error.`,
      "This step is optional: adb shell already holds the permission, so enabling accessibility below still works.",
    ],
  );
}

function pairHumanSteps(serial: string): string[] {
  return [
    "On the phone: open Clopsie > Link, start the Link service, then Pair a device > Create pairing code.",
    `Read the 6-digit code and run \`clopsie bridge setup --serial ${serial} --skip-install --pair-code <code>\`.`,
  ];
}

/** Pair through the existing Link client flow; the code and QR secret are never printed. */
async function pairStep(
  adb: BridgeAdb,
  command: BridgeSetupCommand,
  context: BridgeContext,
  stateDir: string,
): Promise<StepResult> {
  const serial = command.serial;
  const hasInput = command.pairCode !== undefined || command.qr !== undefined;
  if (!hasInput) {
    const peers = await readPairedPeers(stateDir);
    const paired = peers.find((peer) => peer.adbSerial === serial);
    if (paired) return ok("pair", `already paired with ${paired.name} on ${serial}`);
    return skipped("pair", "no --pair-code or --qr given", pairHumanSteps(serial));
  }

  const linkCommand: LinkCommand = {
    kind: "link",
    action: "pair",
    mode: "client",
    port: command.linkPort,
    transport: "adb",
    serial,
    stateDir,
    ...(command.pairCode === undefined ? {} : { code: command.pairCode }),
    ...(command.qr === undefined ? {} : { qr: command.qr }),
    ...(command.fingerprint === undefined ? {} : { fingerprint: command.fingerprint }),
    ...(command.sas === undefined ? {} : { sas: command.sas }),
    ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
    reversePort: command.reversePort,
  };
  const write = context.write ?? ((text: string) => process.stdout.write(text));
  const writeError = context.writeError ?? ((text: string) => process.stderr.write(text));
  const captured: string[] = [];
  const capture = (text: string) => {
    captured.push(text);
    if (!command.json) write(text);
  };
  const linkContext: LinkCommandContext = {
    ...(context.linkContext ?? {}),
    ...(command.json ? { write: capture, writeError: capture } : { write, writeError }),
  };
  if (adb.dryRun) {
    return planned("pair", `would pair with ${serial} over adb forward to phone tcp:${command.linkPort}`);
  }
  try {
    const runLink = context.runLink ?? runLinkCommand;
    await runLink(linkCommand, linkContext);
  } catch (error) {
    throw new BridgeSetupError(`pairing failed: ${errorMessage(error)}`, "pair", pairHumanSteps(serial));
  }
  // Keep only status lines in JSON; SAS digits are a comparison value for humans.
  const visible = captured
    .flatMap((line) => line.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/^SAS:/i.test(line));
  return { ...changed("pair", `paired with ${serial} over ADB`), ...(visible.length === 0 ? {} : { output: visible }) };
}

export interface SetupOutcome {
  report: SetupReport;
  exitCode: number;
}

export async function runBridgeSetup(
  command: BridgeSetupCommand,
  context: BridgeContext = {},
): Promise<SetupOutcome> {
  const adb = new BridgeAdb(context.adb ?? new NodeAdbRunner(), {
    dryRun: command.dryRun,
    ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
  });
  const stateDir = resolveBridgeStateDir(command.stateDir, context);
  const steps: StepResult[] = [];
  let device: SetupReport["device"];
  let endpoints: BridgeEndpoints | undefined;
  let priorAccessibility: AccessibilityState | undefined;
  let accessibilityChanged = false;
  let failedStep: string | undefined;

  try {
    device = await probeDevice(adb, command.serial);
    steps.push(
      ok(
        "device",
        `${device.model ?? "Android device"} (Android ${device.android}, SDK ${device.sdk}, ${device.abi})`,
      ),
    );

    if (command.skip.install) {
      steps.push(skipped("install", "skipped with --skip-install"));
    } else {
      if (command.apk === undefined) {
        throw new BridgeSetupError("--apk is required unless --skip-install is used", "install");
      }
      const apk = await inspectApk(command.apk, context.cwd ?? process.cwd());
      steps.push(await installStep(adb, command.serial, apk));
    }

    if (command.skip.grant) {
      steps.push(skipped("grant", "skipped with --skip-grant"));
    } else {
      steps.push(await grantStep(adb, command.serial));
    }

    if (command.skip.accessibility) {
      steps.push(skipped("accessibility", "skipped with --skip-accessibility"));
    } else {
      priorAccessibility = await readAccessibility(adb, command.serial);
      // Restore if we attempt any change and a later step fails, even when the
      // accessibility write itself fails part-way through.
      accessibilityChanged =
        !hasClopsieService(priorAccessibility, CLOPSIE_ACCESSIBILITY_SERVICE) ||
        !priorAccessibility.enabled;
      const outcome = await enableAccessibility(
        adb,
        command.serial,
        priorAccessibility,
        CLOPSIE_ACCESSIBILITY_SERVICE,
      );
      if (outcome.planned) {
        steps.push(
          planned("accessibility", `would enable ${CLOPSIE_ACCESSIBILITY_SERVICE} in secure settings`),
        );
      } else if (outcome.changed) {
        steps.push(changed("accessibility", `enabled ${CLOPSIE_ACCESSIBILITY_SERVICE} in secure settings`));
      } else {
        steps.push(ok("accessibility", `${CLOPSIE_ACCESSIBILITY_SERVICE} was already enabled`));
      }
    }

    if (command.skip.tunnel) {
      endpoints = {
        bridgePort: command.bridgePort,
        linkPort: command.linkPort,
        reversePort: command.reversePort,
      };
      steps.push(skipped("tunnel", "skipped with --skip-tunnel"));
    } else {
      const forward = await ensureForward(adb, command.serial, command.bridgePort);
      const reverse = command.reverse
        ? await ensureReverse(adb, command.serial, command.reversePort, command.linkPort)
        : { changed: false, planned: false };
      endpoints = {
        ...(forward.port === undefined ? {} : { bridgeForwardPort: forward.port }),
        bridgePort: command.bridgePort,
        linkPort: command.linkPort,
        reversePort: command.reversePort,
      };
      const forwardText =
        forward.port === undefined
          ? `would forward a loopback port to phone tcp:${command.bridgePort}`
          : `127.0.0.1:${forward.port} -> phone tcp:${command.bridgePort}${forward.reused ? " (existing)" : ""}`;
      const reverseText = command.reverse
        ? reverse.changed
          ? `phone tcp:${command.reversePort} -> PC tcp:${command.linkPort}`
          : `phone tcp:${command.reversePort} -> PC tcp:${command.linkPort} (existing)`
        : "reverse tunnel disabled with --no-reverse";
      const changedAny = forward.changed || reverse.changed;
      const plannedAny = forward.planned || reverse.planned;
      const detail = `${forwardText}; ${reverseText}`;
      steps.push(
        plannedAny
          ? planned("tunnel", detail)
          : changedAny
            ? changed("tunnel", detail)
            : ok("tunnel", detail),
      );
    }

    if (command.skip.pair) {
      steps.push(skipped("pair", "skipped with --skip-pair"));
    } else {
      steps.push(await pairStep(adb, command, context, stateDir));
    }
  } catch (error) {
    if (!(error instanceof BridgeSetupError)) throw error;
    failedStep = error.step;
    const secrets = [command.pairCode, command.qr].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    steps.push({
      id: error.step,
      title: STEP_TITLES[error.step] ?? error.step,
      status: "failed",
      detail: redactSecrets(error.message, secrets),
      ...(error.human.length === 0 ? {} : { human: error.human }),
    });
  }

  const humanSteps: string[] = [];
  for (const step of steps) if (step.human) humanSteps.push(...step.human);

  if (failedStep !== undefined) {
    // A failed setup must not leave the accessibility list changed. A dry run
    // never changed anything, so it has nothing to restore.
    if (accessibilityChanged && priorAccessibility !== undefined && !adb.dryRun) {
      try {
        const outcome = await restoreAccessibility(adb, command.serial, priorAccessibility);
        steps.push({
          id: "restore",
          title: STEP_TITLES.restore,
          status: outcome.restored ? "ok" : "failed",
          detail: outcome.restored ? `restored ${outcome.detail}` : outcome.detail,
          ...(outcome.restored
            ? {}
            : {
                human: [
                  "Set the accessibility service back by hand in Settings > Accessibility.",
                  `Prior values: ${ACCESSIBILITY_SERVICES_KEY}=${priorAccessibility.rawServices}, accessibility_enabled=${priorAccessibility.rawEnabled}`,
                ],
              }),
        });
      } catch (error) {
        steps.push({
          id: "restore",
          title: STEP_TITLES.restore,
          status: "failed",
          detail: errorMessage(error),
          human: [
            "Set the accessibility service back by hand in Settings > Accessibility.",
            `Prior values: ${ACCESSIBILITY_SERVICES_KEY}=${priorAccessibility.rawServices}, accessibility_enabled=${priorAccessibility.rawEnabled}`,
          ],
        });
      }
    }
    return {
      report: {
        ok: false,
        ready: false,
        dryRun: command.dryRun,
        serial: command.serial,
        ...(device === undefined ? {} : { device }),
        ...(endpoints === undefined ? {} : { endpoints }),
        steps,
        humanSteps: [...new Set(humanSteps)],
        ...(adb.dryRun ? { plan: adb.plan } : {}),
      },
      exitCode: 1,
    };
  }

  if (adb.dryRun) {
    return {
      report: {
        ok: true,
        ready: true,
        dryRun: true,
        serial: command.serial,
        ...(device === undefined ? {} : { device }),
        ...(endpoints === undefined ? {} : { endpoints }),
        steps,
        humanSteps: [...new Set(humanSteps)],
        plan: adb.plan,
      },
      exitCode: 0,
    };
  }

  const health = await checkBridgeHealth({
    adb,
    serial: command.serial,
    bridgePort: command.bridgePort,
    linkPort: command.linkPort,
    reversePort: command.reversePort,
    stateDir,
    ...(endpoints?.bridgeForwardPort === undefined
      ? {}
      : { forwardPort: endpoints.bridgeForwardPort }),
    ...(context.probeTcp === undefined ? {} : { probeTcp: context.probeTcp }),
  });
  steps.push(
    health.ok
      ? ok("health", "every bridge check passed")
      : {
          id: "health",
          title: STEP_TITLES.health,
          status: "failed",
          detail: `${health.checks.filter((check) => check.status !== "ok").length} check(s) need attention`,
        },
  );
  return {
    report: {
      ok: true,
      ready: health.ok,
      dryRun: false,
      serial: command.serial,
      ...(device === undefined ? {} : { device }),
      ...(endpoints === undefined ? {} : { endpoints }),
      steps,
      health,
      humanSteps: [...new Set([...humanSteps, ...health.humanSteps])],
    },
    exitCode: health.ok ? 0 : 2,
  };
}
