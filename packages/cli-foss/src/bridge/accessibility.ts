/**
 * Enable the Clopsie accessibility service through secure settings, keeping the
 * previous values so a failed setup can restore exactly what was there before.
 *
 * Android stores enabled services as a colon-separated list of flattened
 * component names (`package/class`) plus a global `accessibility_enabled` flag.
 * `adb shell` runs as uid 2000 (shell), which holds WRITE_SECURE_SETTINGS, so
 * the write works without granting the app anything.
 */

import { isShellSafeValue, requireOk, requireOkOrSkipped, stdoutOf, type BridgeAdb } from "./adb.js";
import { ACCESSIBILITY_ENABLED_KEY, ACCESSIBILITY_SERVICES_KEY } from "./constants.js";
import { BridgeSetupError } from "./types.js";

const STEP = "accessibility";

export interface AccessibilityState {
  /** Raw `settings get` output, including the literal `null` when unset. */
  rawServices: string;
  rawEnabled: string;
  services: string[];
  enabled: boolean;
}

/** True when a stored component name refers to the Clopsie service. */
export function isClopsieComponent(entry: string, component: string): boolean {
  if (entry === component) return true;
  const [entryPackage, entryClass = ""] = entry.split("/");
  const [componentPackage, componentClass = ""] = component.split("/");
  if (entryPackage !== componentPackage || entryClass === "") return false;
  const normalizedEntry = entryClass.startsWith(".") ? entryClass.slice(1) : entryClass;
  const normalizedComponent = componentClass.startsWith(".")
    ? componentClass.slice(1)
    : componentClass;
  return (
    normalizedEntry === normalizedComponent ||
    `${entryPackage}.${normalizedEntry}` === normalizedComponent
  );
}

export function splitServices(raw: string): string[] {
  return raw
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry !== "null");
}

/** Append the component unless an equivalent entry already exists. */
export function withClopsieService(services: readonly string[], component: string): string[] {
  if (services.some((entry) => isClopsieComponent(entry, component))) return [...services];
  return [...services, component];
}

function assertSafeServices(services: readonly string[]): void {
  for (const entry of services) {
    if (!isShellSafeValue(entry) || !entry.includes("/")) {
      throw new BridgeSetupError(
        `refusing to write an unexpected accessibility service entry: ${JSON.stringify(entry)}`,
        STEP,
        [
          "Open Settings > Accessibility and check the enabled services list, then re-run.",
          "No setting was changed.",
        ],
      );
    }
  }
}

async function readKey(adb: BridgeAdb, serial: string, key: string): Promise<string> {
  const call = await adb.shell(serial, ["settings", "get", "secure", key]);
  requireOk(call.result, STEP, `could not read secure setting ${key}`);
  return stdoutOf(call.result) || "null";
}

export async function readAccessibility(adb: BridgeAdb, serial: string): Promise<AccessibilityState> {
  const rawServices = await readKey(adb, serial, ACCESSIBILITY_SERVICES_KEY);
  const rawEnabled = await readKey(adb, serial, ACCESSIBILITY_ENABLED_KEY);
  return {
    rawServices,
    rawEnabled,
    services: splitServices(rawServices),
    enabled: rawEnabled.trim() === "1",
  };
}

export function hasClopsieService(state: AccessibilityState, component: string): boolean {
  return state.services.some((entry) => isClopsieComponent(entry, component));
}

export interface EnableOutcome {
  changed: boolean;
  /** True when the write was planned rather than executed (dry run). */
  planned: boolean;
  services: string[];
}

/**
 * Write the service list and the global flag, then read both back. A read-back
 * mismatch is a failure: a partially applied setting is worse than none.
 */
export async function enableAccessibility(
  adb: BridgeAdb,
  serial: string,
  state: AccessibilityState,
  component: string,
): Promise<EnableOutcome> {
  const services = withClopsieService(state.services, component);
  const needsServices = services.length !== state.services.length;
  const needsEnabled = !state.enabled;
  if (!needsServices && !needsEnabled) {
    return { changed: false, planned: false, services };
  }
  assertSafeServices(services);
  const joined = services.join(":");

  if (needsServices) {
    const call = await adb.shell(
      serial,
      ["settings", "put", "secure", ACCESSIBILITY_SERVICES_KEY, joined],
      { mutates: true, note: `adb -s ${serial} shell settings put secure ${ACCESSIBILITY_SERVICES_KEY} ${joined}` },
    );
    requireOkOrSkipped(call, STEP, "could not enable the accessibility service list");
  }
  if (needsEnabled) {
    const call = await adb.shell(
      serial,
      ["settings", "put", "secure", ACCESSIBILITY_ENABLED_KEY, "1"],
      { mutates: true, note: `adb -s ${serial} shell settings put secure ${ACCESSIBILITY_ENABLED_KEY} 1` },
    );
    requireOkOrSkipped(call, STEP, "could not set accessibility_enabled");
  }
  if (adb.dryRun) return { changed: true, planned: true, services };

  const verify = await readAccessibility(adb, serial);
  if (!hasClopsieService(verify, component) || !verify.enabled) {
    throw new BridgeSetupError(
      "the accessibility service did not stay enabled after the settings write",
      STEP,
      [
        "Open Settings > Accessibility on the phone and enable Clopsie interaction capture once by hand.",
        "Some vendors revert secure settings writes; the previous values were restored.",
      ],
    );
  }
  return { changed: true, planned: false, services };
}

/** Put back the exact values read before a failed setup. */
export async function restoreAccessibility(
  adb: BridgeAdb,
  serial: string,
  state: AccessibilityState,
): Promise<{ restored: boolean; detail: string }> {
  const writes: string[] = [];
  const serviceValue = state.rawServices.trim();
  const enabledValue = state.rawEnabled.trim();
  if (serviceValue === "null" || serviceValue === "") {
    const call = await adb.shell(
      serial,
      ["settings", "delete", "secure", ACCESSIBILITY_SERVICES_KEY],
      { mutates: true, note: `adb -s ${serial} shell settings delete secure ${ACCESSIBILITY_SERVICES_KEY}` },
    );
    if (!call.skipped) writes.push(`delete ${ACCESSIBILITY_SERVICES_KEY}`);
    if (!call.skipped && call.result && call.result.exitCode !== 0) {
      return { restored: false, detail: `could not delete ${ACCESSIBILITY_SERVICES_KEY}` };
    }
  } else {
    if (!isShellSafeValue(serviceValue)) {
      return { restored: false, detail: `prior ${ACCESSIBILITY_SERVICES_KEY} value is not safe to write back` };
    }
    const call = await adb.shell(
      serial,
      ["settings", "put", "secure", ACCESSIBILITY_SERVICES_KEY, serviceValue],
      { mutates: true, note: `adb -s ${serial} shell settings put secure ${ACCESSIBILITY_SERVICES_KEY} ${serviceValue}` },
    );
    if (!call.skipped) writes.push(`${ACCESSIBILITY_SERVICES_KEY}=${serviceValue}`);
    if (!call.skipped && call.result && call.result.exitCode !== 0) {
      return { restored: false, detail: `could not restore ${ACCESSIBILITY_SERVICES_KEY}` };
    }
  }
  if (enabledValue === "null" || enabledValue === "") {
    const call = await adb.shell(
      serial,
      ["settings", "delete", "secure", ACCESSIBILITY_ENABLED_KEY],
      { mutates: true, note: `adb -s ${serial} shell settings delete secure ${ACCESSIBILITY_ENABLED_KEY}` },
    );
    if (!call.skipped) writes.push(`delete ${ACCESSIBILITY_ENABLED_KEY}`);
    if (!call.skipped && call.result && call.result.exitCode !== 0) {
      return { restored: false, detail: `could not delete ${ACCESSIBILITY_ENABLED_KEY}` };
    }
  } else {
    const call = await adb.shell(
      serial,
      ["settings", "put", "secure", ACCESSIBILITY_ENABLED_KEY, enabledValue],
      { mutates: true, note: `adb -s ${serial} shell settings put secure ${ACCESSIBILITY_ENABLED_KEY} ${enabledValue}` },
    );
    if (!call.skipped) writes.push(`${ACCESSIBILITY_ENABLED_KEY}=${enabledValue}`);
    if (!call.skipped && call.result && call.result.exitCode !== 0) {
      return { restored: false, detail: `could not restore ${ACCESSIBILITY_ENABLED_KEY}` };
    }
  }
  return { restored: true, detail: writes.length === 0 ? "nothing to restore" : writes.join(", ") };
}