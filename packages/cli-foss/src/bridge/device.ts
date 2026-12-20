/** Device discovery and capability checks for `clopsie bridge setup`. */

import { parseAdbDevices } from "@clopsie/link-core";
import { requireOk, stdoutOf, type BridgeAdb } from "./adb.js";
import { MIN_SDK } from "./constants.js";
import { BridgeSetupError, type DeviceInfo } from "./types.js";

const STEP = "device";

function parseGetprop(output: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const match = /^\[([^\]]+)\]:\s*\[(.*)\]$/.exec(line.trim());
    if (match) props[match[1]] = match[2];
  }
  return props;
}

function deviceStateHelp(serial: string, state: string): string[] {
  const quoted = `\`${serial}\``;
  if (state === "unauthorized") {
    return [
      `Unlock the phone and accept the "Allow USB debugging?" prompt for this computer (serial ${quoted}).`,
      `Then re-run the same command; \`adb -s ${serial} devices\` must show "device".`,
    ];
  }
  if (state === "offline") {
    return [
      `The device is offline. Reconnect the cable, or for wireless debugging run \`adb disconnect ${serial}\` then \`adb connect ${serial}\`.`,
      `Then re-run the same command.`,
    ];
  }
  if (state === "no permissions") {
    return [
      "adb cannot open the USB device on this host (Linux udev rules or a Windows driver issue).",
      "Fix host permissions, then re-run the same command.",
    ];
  }
  return [`Run \`adb -s ${serial} devices\` and confirm the phone is listed as "device".`];
}

/**
 * Confirm adb is usable and the requested serial is present, authorized, and
 * running an Android version the APK supports.
 */
export async function probeDevice(adb: BridgeAdb, serial: string): Promise<DeviceInfo> {
  requireOk(
    (await adb.call(["version"])).result,
    "adb",
    "adb is not available",
    ["Install Android platform-tools and make sure `adb` is on PATH (Clopsie never downloads it)."],
  );

  const listed = requireOk(
    (await adb.call(["devices", "-l"])).result,
    STEP,
    "adb devices failed",
  );
  const devices = parseAdbDevices(stdoutOf(listed));
  const device = devices.find((entry) => entry.serial === serial);
  if (!device) {
    const others = devices.map((entry) => entry.serial);
    const suffix = others.length === 0 ? "no devices are connected" : `connected: ${others.join(", ")}`;
    throw new BridgeSetupError(`device ${serial} was not found (${suffix})`, STEP, [
      "Connect the phone over USB or wireless debugging, confirm `adb devices -l` lists it, then re-run.",
      "Pass the exact serial from `adb devices` with --serial.",
    ]);
  }
  if (device.state !== "device") {
    throw new BridgeSetupError(
      `device ${serial} is ${device.state}`,
      STEP,
      deviceStateHelp(serial, device.state),
    );
  }

  const propsCall = await adb.shell(serial, ["getprop"]);
  const propsResult = requireOk(propsCall.result, STEP, `could not read device properties from ${serial}`);
  const props = parseGetprop(stdoutOf(propsResult));
  const sdkRaw = props["ro.build.version.sdk"] ?? "";
  const sdk = Number.parseInt(sdkRaw, 10);
  if (!Number.isInteger(sdk) || sdk <= 0) {
    throw new BridgeSetupError(
      `could not read the Android SDK level from ${serial} (got "${sdkRaw}")`,
      STEP,
      [`Run \`adb -s ${serial} shell getprop ro.build.version.sdk\` and check that the phone is fully booted.`],
    );
  }
  const android = props["ro.build.version.release"] || sdkRaw;
  if (sdk < MIN_SDK) {
    throw new BridgeSetupError(
      `Android SDK ${sdk} is below the supported minimum (${MIN_SDK})`,
      STEP,
      [`This APK requires Android ${MIN_SDK}+ (Android 8.0). Nothing was changed.`],
    );
  }

  const model = props["ro.product.model"] || undefined;
  return {
    serial,
    ...(model === undefined ? {} : { model }),
    android,
    sdk,
    abi: props["ro.product.cpu.abi"] || "unknown",
  };
}

/** Best-effort installed version line from `dumpsys package`. */
export function parseInstalledVersion(dumpsys: string): string | undefined {
  const name = /versionName=(\S+)/.exec(dumpsys)?.[1];
  const code = /versionCode=(\d+)/.exec(dumpsys)?.[1];
  if (!name && !code) return undefined;
  if (name && code) return `versionName=${name}, versionCode=${code}`;
  return name ? `versionName=${name}` : `versionCode=${code}`;
}

/** `pm path` returns one or more `package:` lines when the package is installed. */
export async function readInstalledPackage(adb: BridgeAdb, serial: string, pkg: string): Promise<boolean> {
  const call = await adb.shell(serial, ["pm", "path", pkg]);
  const result = call.result;
  if (!result) return false;
  return result.exitCode === 0 && /^package:/m.test(result.stdout);
}

export async function readInstalledVersion(
  adb: BridgeAdb,
  serial: string,
  pkg: string,
): Promise<string | undefined> {
  const call = await adb.shell(serial, ["dumpsys", "package", pkg]);
  const result = call.result;
  if (!result || result.exitCode !== 0) return undefined;
  return parseInstalledVersion(result.stdout);
}