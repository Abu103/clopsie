#!/usr/bin/env node
/**
 * Deterministic Android versionCode mapping for Clopsie release tags.
 *
 * Tag shapes:
 *   clopsie-vMAJOR.MINOR.PATCH        stage = 99 (final release)
 *   clopsie-vMAJOR.MINOR.PATCH-dev.N  stage = N (1..98)
 *
 * versionCode = MAJOR * 1_000_000 + MINOR * 10_000 + PATCH * 100 + stage
 *
 * Examples:
 *   clopsie-v0.1.0-dev.3 -> 10003
 *   clopsie-v0.1.0       -> 10099
 *   clopsie-v0.1.1-dev.1 -> 10101
 *   clopsie-v0.2.0       -> 20099
 *
 * Untagged manual-dispatch builds use the highest clopsie-v* tag's versionCode so
 * the APK installs over the latest published preview. When the repository has no
 * release tag yet, they fall back to DEFAULT_VERSION_CODE = 2, above the
 * published dev.2 preview (versionCode 1). Every tag-derived code is deterministic
 * and increases across previews and releases.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_VERSION_CODE = 2;
export const MAX_VERSION_CODE = 2_100_000_000;
const RELEASE_TAG_PREFIX = "clopsie-v";
const TAG_PATTERN = /^clopsie-v(\d+)\.(\d+)\.(\d+)(?:-dev\.(\d+))?$/;

export function versionCodeForTag(tag) {
  const match = TAG_PATTERN.exec(String(tag).trim());
  if (!match) {
    throw new Error(
      `Unsupported release tag "${tag}". Expected clopsie-vMAJOR.MINOR.PATCH or clopsie-vMAJOR.MINOR.PATCH-dev.N.`,
    );
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const dev = match[4] === undefined ? null : Number(match[4]);
  if (minor > 99 || patch > 99) {
    throw new Error(`Release tag "${tag}" has MINOR or PATCH above 99, which the versionCode encoding does not fit.`);
  }
  if (dev !== null && (dev < 1 || dev > 98)) {
    throw new Error(`Release tag "${tag}" must use a dev preview number from 1 to 98.`);
  }
  const stage = dev === null ? 99 : dev;
  const code = major * 1_000_000 + minor * 10_000 + patch * 100 + stage;
  if (!Number.isSafeInteger(code) || code < 1 || code > MAX_VERSION_CODE) {
    throw new Error(`Release tag "${tag}" maps to versionCode ${code}, outside 1..${MAX_VERSION_CODE}.`);
  }
  return code;
}

/**
 * Returns the versionCode for an untagged manual-dispatch build: the highest
 * versionCode among valid clopsie-v* tags, or DEFAULT_VERSION_CODE when none
 * exists. Non-release and malformed tags are ignored.
 */
export function manualVersionCodeForTags(tags) {
  let highest = null;
  for (const raw of tags) {
    const tag = String(raw).trim();
    if (!tag.startsWith(RELEASE_TAG_PREFIX)) continue;
    let code;
    try {
      code = versionCodeForTag(tag);
    } catch {
      continue;
    }
    if (highest === null || code > highest) highest = code;
  }
  return highest ?? DEFAULT_VERSION_CODE;
}

function usage() {
  console.error(
    "usage: node scripts/release-version.mjs (--tag clopsie-vX.Y.Z[-dev.N] | --from-tags | --default)",
  );
}

function main(argv) {
  if (argv.includes("--help")) {
    console.log(
      "usage: node scripts/release-version.mjs (--tag clopsie-vX.Y.Z[-dev.N] | --from-tags | --default)\n" +
        "  --from-tags  read newline-separated tag names from stdin and print the highest clopsie-v* versionCode",
    );
    return 0;
  }
  if (argv.length === 1 && argv[0] === "--default") {
    console.log(DEFAULT_VERSION_CODE);
    return 0;
  }
  if (argv.length === 1 && argv[0] === "--from-tags") {
    const tags = readFileSync(0, "utf8").split(/\r?\n/);
    console.log(manualVersionCodeForTags(tags));
    return 0;
  }
  if (argv.length === 2 && argv[0] === "--tag") {
    console.log(versionCodeForTag(argv[1]));
    return 0;
  }
  usage();
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
