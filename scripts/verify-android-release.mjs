#!/usr/bin/env node
/**
 * Verifies a built Clopsie release APK before it is uploaded:
 *   - it is not debuggable (no application-debuggable in aapt2 badging)
 *   - its signer certificate SHA-256 matches the pinned certificate file
 *   - optionally its versionCode matches the tag-derived expected value
 *
 * Runs on the Android SDK build-tools (aapt2 and apksigner) in CI. Unit tests
 * cover the parsing and comparison logic without an SDK or a signed APK.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const PIN_FILE = join(root, "android", "release-signing", "certificate-sha256.txt");

export function loadPinnedSha256(text) {
  const lines = String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (lines.length !== 1) {
    throw new Error(
      "Pinned release certificate file must contain exactly one SHA-256 line (comments and blank lines are allowed).",
    );
  }
  const normalized = lines[0].replace(/:/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error(
      "Pinned release certificate SHA-256 is not set or malformed (placeholder or invalid value). Update android/release-signing/certificate-sha256.txt.",
    );
  }
  return normalized;
}

export function parseBadging(text) {
  const firstLine = String(text).split(/\r?\n/, 1)[0] ?? "";
  const packageName = /\bname='([^']+)'/.exec(firstLine)?.[1];
  const versionCode = /^package:.*\bversionCode='(\d+)'/m.exec(text)?.[1];
  if (!packageName || !versionCode) {
    throw new Error("Could not read package name and versionCode from aapt2 badging output.");
  }
  return {
    packageName,
    versionCode: Number(versionCode),
    debuggable: /^application-debuggable\b/m.test(text),
  };
}

export function parseSignerSha256(text) {
  const matches = [
    ...String(text).matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F:]+)\s*$/gm),
  ];
  if (matches.length === 0) {
    throw new Error("No signer certificate SHA-256 digest found; the APK is unsigned or apksigner output changed.");
  }
  if (matches.length !== 1) {
    throw new Error(`Expected exactly one signer certificate SHA-256 digest, found ${matches.length}.`);
  }
  const normalized = matches[0][1].replace(/:/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new Error("Signer certificate SHA-256 digest is malformed.");
  }
  return normalized;
}

export function verifyReleaseMetadata({ badging, signerOutput, pinnedText, expectedVersionCode }) {
  const pinned = loadPinnedSha256(pinnedText);
  const info = parseBadging(badging);
  if (info.debuggable) {
    throw new Error("Release APK must not be debuggable (application-debuggable is present).");
  }
  if (expectedVersionCode !== undefined && info.versionCode !== expectedVersionCode) {
    throw new Error(
      `Release APK versionCode ${info.versionCode} does not match expected versionCode ${expectedVersionCode}.`,
    );
  }
  const actual = parseSignerSha256(signerOutput);
  if (actual !== pinned) {
    throw new Error(`Release APK signing certificate SHA-256 mismatch: expected ${pinned}, got ${actual}.`);
  }
  return { versionCode: info.versionCode, sha256: actual };
}

function defaultBuildTools() {
  const buildTools =
    process.env.CLOPSIE_BUILD_TOOLS ??
    (process.env.ANDROID_HOME ? join(process.env.ANDROID_HOME, "build-tools", "36.0.0") : null);
  if (!buildTools) {
    throw new Error("Set ANDROID_HOME or pass --aapt2 and --apksigner.");
  }
  return { aapt2: join(buildTools, "aapt2"), apksigner: join(buildTools, "apksigner") };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? null : (argv[index + 1] ?? null);
}

function usage() {
  console.error(
    "usage: node scripts/verify-android-release.mjs --apk <path> [--aapt2 <path>] [--apksigner <path>] [--pin-file <path>] [--expected-version-code <n>]",
  );
}

function main(argv) {
  if (argv.includes("--help")) {
    console.log(
      "usage: node scripts/verify-android-release.mjs --apk <path> [--aapt2 <path>] [--apksigner <path>] [--pin-file <path>] [--expected-version-code <n>]",
    );
    return 0;
  }
  const apk = option(argv, "--apk");
  if (!apk) {
    usage();
    return 2;
  }
  const tools = defaultBuildTools();
  const aapt2 = option(argv, "--aapt2") ?? tools.aapt2;
  const apksigner = option(argv, "--apksigner") ?? tools.apksigner;
  const pinFile = option(argv, "--pin-file") ?? PIN_FILE;
  const expectedRaw = option(argv, "--expected-version-code");
  const expectedVersionCode = expectedRaw === null ? undefined : Number(expectedRaw);
  if (expectedVersionCode !== undefined && !Number.isInteger(expectedVersionCode)) {
    console.error("--expected-version-code must be an integer");
    return 2;
  }
  const pinnedText = readFileSync(pinFile, "utf8");
  const badging = execFileSync(aapt2, ["dump", "badging", apk], { encoding: "utf8" });
  const signerOutput = execFileSync(apksigner, ["verify", "--print-certs", apk], { encoding: "utf8" });
  const result = verifyReleaseMetadata({ badging, signerOutput, pinnedText, expectedVersionCode });
  console.log(`release APK ok: versionCode ${result.versionCode}, signer SHA-256 ${result.sha256}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
