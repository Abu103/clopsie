#!/usr/bin/env node
/**
 * Clopsie release provenance helpers.
 *
 * - Classifies `clopsie-vX.Y.Z-dev.N` tags as prereleases.
 * - Builds release notes that state the developer-preview status, the Agent
 *   Bridge misuse disclaimer, the dev.2 uninstall step, and the dev.2 asset
 *   replacement history.
 * - Verifies that downloaded CI artifacts belong to the tagged commit and
 *   build the release `SHA256SUMS` with LF line endings.
 *
 * Usage:
 *   node scripts/release-provenance.mjs notes --tag clopsie-v0.1.0-dev.3 [--out release-notes.md]
 *   node scripts/release-provenance.mjs verify --tag clopsie-v0.1.0-dev.3 \
 *     --checkout . --artifacts artifacts --out release-assets \
 *     --expected-commit <github.sha>
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { versionCodeForTag } from "./release-version.mjs";

const TAG_PATTERN = /^clopsie-v(\d+\.\d+\.\d+)(?:-dev\.(\d+))?$/;
const USAGE =
  "usage: node scripts/release-provenance.mjs (notes --tag <tag> [--out <file>] | " +
  "verify --tag <tag> --checkout <dir> --artifacts <dir> --out <dir> --expected-commit <sha>)";

const MISUSE_DISCLAIMER = [
  "### Misuse disclaimer",
  "",
  "Agent Bridge lets a paired PC see and control this phone's screen and inputs. Use it only on devices and apps you own or are authorized to control. Do not use it for unauthorized access, surveillance, fraud, or any unlawful activity. You are responsible for actions taken through Agent Bridge on this device.",
].join("\n");

const DEV2_UNINSTALL = [
  "### Upgrading from dev.2 and earlier previews",
  "",
  "dev.2 and earlier previews were debug-signed, so you must uninstall `org.clopsie.app` once before installing this release-signed build. Uninstalling deletes app data (settings, stored API keys, Link pairings, library index).",
  "",
  "```powershell",
  "adb -s <serial> uninstall org.clopsie.app",
  "```",
].join("\n");

const DEV2_PROVENANCE = [
  "### Release provenance",
  "",
  "Every asset in this release and `SHA256SUMS` were built by the GitHub Actions run for the tagged commit. dev.2 assets were replaced after its build and do not match the clopsie-v0.1.0-dev.2 tag; discard them and use this preview instead.",
].join("\n");

export function parseReleaseTag(tag) {
  const value = String(tag ?? "").trim();
  const match = TAG_PATTERN.exec(value);
  if (!match) {
    throw new Error(
      `Unsupported release tag "${tag}". Expected clopsie-vMAJOR.MINOR.PATCH or clopsie-vMAJOR.MINOR.PATCH-dev.N.`,
    );
  }
  versionCodeForTag(value);
  const dev = match[2] === undefined ? null : Number(match[2]);
  return { tag: value, version: match[1], dev, prerelease: dev !== null };
}

export function isPrereleaseTag(tag) {
  return parseReleaseTag(tag).prerelease;
}

export function expectedReleaseAssets(tag) {
  const { version } = parseReleaseTag(tag);
  const apk = `clopsie-android-${version}-release.apk`;
  return [
    apk,
    `${apk}.sha256`,
    "clopsie-windows-x64.zip",
    "clopsie-windows-x64.zip.sha256",
    "sbom.cdx.json",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_NOTICES.md",
    "setup-dev.ps1",
    "SHA256SUMS",
  ];
}

export function releaseNotesForTag(tag) {
  const info = parseReleaseTag(tag);
  if (info.prerelease) {
    return [
      `## Clopsie ${info.version} dev.${info.dev} developer preview`,
      "",
      "This is a developer preview, not production software. It is not on the Play Store, has no auto-update, and reinstalling can lose data. Use a test device only. See the README \"Developer preview (sideload)\" section.",
      "",
      DEV2_UNINSTALL,
      "",
      MISUSE_DISCLAIMER,
      "",
      DEV2_PROVENANCE,
      "",
    ].join("\n");
  }
  return [
    `## Clopsie ${info.version}`,
    "",
    "Clopsie release assets are built by the GitHub Actions run for the tagged commit; verify them against `SHA256SUMS`.",
    "",
    "If you have dev.2 or an earlier debug-signed preview installed, uninstall `org.clopsie.app` once before installing this release-signed build (this deletes app data).",
    "",
    MISUSE_DISCLAIMER,
    "",
  ].join("\n");
}

const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function walkFiles(dir, base = dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, base, found);
    } else if (entry.isFile()) {
      found.push({ full, name: entry.name, rel: relative(base, full) });
    }
  }
  return found;
}

export function parseChecksumFile(text, label = "checksum file") {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) {
    throw new Error(`${label} must contain exactly one checksum line`);
  }
  const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(lines[0]);
  if (!match) {
    throw new Error(`${label} is malformed: "${lines[0]}"`);
  }
  return { hash: match[1].toLowerCase(), name: match[2].trim() };
}

function readCheckoutVersions(checkoutRoot) {
  const gradle = readFileSync(join(checkoutRoot, "android", "app", "build.gradle.kts"), "utf8");
  const help = readFileSync(join(checkoutRoot, "packages", "cli-foss", "src", "help.ts"), "utf8");
  return {
    versionName: gradle.match(/versionName\s*=\s*"([^"]+)"/)?.[1] ?? null,
    cliVersion: help.match(/VERSION\s*=\s*"([^"]+)"/)?.[1] ?? null,
  };
}

export function verifyReleaseProvenance(options) {
  const {
    tag,
    artifactRoot,
    checkoutRoot,
    outRoot,
    expectedCommit,
    headCommit,
    tagCommit,
  } = options ?? {};
  for (const [name, value] of Object.entries({
    artifactRoot,
    checkoutRoot,
    outRoot,
    expectedCommit,
    headCommit,
    tagCommit,
  })) {
    if (!value) throw new Error(`missing required provenance option: ${name}`);
  }

  const info = parseReleaseTag(tag);
  if (headCommit !== expectedCommit) {
    throw new Error(
      `checkout HEAD ${headCommit} is not the tagged commit ${expectedCommit} for ${info.tag}`,
    );
  }
  if (tagCommit !== expectedCommit) {
    throw new Error(`tag ${info.tag} resolves to ${tagCommit}, expected ${expectedCommit}`);
  }

  const versions = readCheckoutVersions(checkoutRoot);
  if (versions.versionName !== info.version) {
    throw new Error(
      `Android versionName ${versions.versionName ?? "(missing)"} does not match tag version ${info.version}`,
    );
  }
  if (versions.cliVersion !== info.version) {
    throw new Error(
      `CLI VERSION ${versions.cliVersion ?? "(missing)"} does not match tag version ${info.version}`,
    );
  }

  const expected = expectedReleaseAssets(info.tag);
  const artifactAssets = expected.filter((name) => name !== "SHA256SUMS");
  if (!existsSync(artifactRoot)) {
    throw new Error(`artifact directory does not exist: ${artifactRoot}`);
  }
  const byName = new Map();
  for (const file of walkFiles(artifactRoot)) {
    if (!artifactAssets.includes(file.name)) {
      throw new Error(`unexpected release artifact: ${file.rel}`);
    }
    if (byName.has(file.name)) {
      throw new Error(`duplicate release artifact: ${file.name}`);
    }
    byName.set(file.name, file.full);
  }
  const missing = artifactAssets.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(`missing release artifact(s): ${missing.join(", ")}`);
  }

  const taggedSetup = join(checkoutRoot, "scripts", "setup-dev.ps1");
  if (!readFileSync(byName.get("setup-dev.ps1")).equals(readFileSync(taggedSetup))) {
    throw new Error(
      "setup-dev.ps1 artifact does not match the tagged commit's scripts/setup-dev.ps1",
    );
  }

  const apk = `clopsie-android-${info.version}-release.apk`;
  const checksumPairs = [
    [apk, `${apk}.sha256`],
    ["clopsie-windows-x64.zip", "clopsie-windows-x64.zip.sha256"],
  ];
  for (const [asset, checksumName] of checksumPairs) {
    const actual = sha256File(byName.get(asset));
    const parsed = parseChecksumFile(readFileSync(byName.get(checksumName), "utf8"), checksumName);
    if (parsed.name !== asset) {
      throw new Error(`${checksumName} names ${parsed.name}, expected ${asset}`);
    }
    if (parsed.hash !== actual) {
      throw new Error(`SHA-256 mismatch in ${checksumName} for ${asset}`);
    }
  }

  let sbom;
  try {
    sbom = JSON.parse(readFileSync(byName.get("sbom.cdx.json"), "utf8"));
  } catch {
    throw new Error("sbom.cdx.json is not valid JSON");
  }
  const sbomVersion = sbom?.metadata?.component?.version ?? null;
  if (sbomVersion !== info.version) {
    throw new Error(
      `sbom.cdx.json version ${sbomVersion ?? "(missing)"} does not match tag version ${info.version}`,
    );
  }

  mkdirSync(outRoot, { recursive: true });
  for (const name of artifactAssets) {
    copyFileSync(byName.get(name), join(outRoot, name));
  }

  const checksummed = [apk, "clopsie-windows-x64.zip", "setup-dev.ps1"].sort();
  const checksums = {};
  for (const name of checksummed) {
    checksums[name] = sha256File(join(outRoot, name));
  }
  const sums = checksummed.map((name) => `${checksums[name]}  ${name}\n`).join("");
  if (sums.includes("\r")) {
    throw new Error("SHA256SUMS must not contain CR bytes");
  }
  writeFileSync(join(outRoot, "SHA256SUMS"), sums, "utf8");

  const written = readFileSync(join(outRoot, "SHA256SUMS"), "utf8");
  if (written.includes("\r")) {
    throw new Error("SHA256SUMS must not contain CR bytes");
  }
  const writtenLines = written.split("\n").filter(Boolean);
  if (writtenLines.length !== checksummed.length) {
    throw new Error("SHA256SUMS entry count does not match the checksummed assets");
  }
  for (const [index, name] of checksummed.entries()) {
    const parsed = parseChecksumFile(writtenLines[index], "SHA256SUMS");
    if (parsed.name !== name || parsed.hash !== checksums[name]) {
      throw new Error(`SHA256SUMS did not round-trip for ${name}`);
    }
  }

  return { assets: expected, checksums };
}

function gitRevParse(checkoutRoot, ref) {
  return execFileSync("git", ["rev-parse", ref], {
    cwd: checkoutRoot,
    encoding: "utf8",
  }).trim();
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    const value = rest[i + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error(`invalid argument "${key ?? ""}"`);
    }
    flags[key.slice(2)] = value;
  }
  return { command, flags };
}

function main(argv) {
  if (argv.includes("--help")) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    const { command, flags } = parseArgs(argv);
    if (command === "notes") {
      if (!flags.tag) throw new Error("--tag is required");
      const notes = releaseNotesForTag(flags.tag);
      if (flags.out) {
        writeFileSync(flags.out, notes, "utf8");
        process.stdout.write(`release notes: ${flags.out} (${notes.length} characters)\n`);
      } else {
        process.stdout.write(notes);
      }
      return 0;
    }
    if (command === "verify") {
      for (const required of ["tag", "expected-commit"]) {
        if (!flags[required]) throw new Error(`--${required} is required`);
      }
      const checkoutRoot = flags.checkout ?? ".";
      const tag = parseReleaseTag(flags.tag).tag;
      const result = verifyReleaseProvenance({
        tag,
        artifactRoot: flags.artifacts ?? "artifacts",
        checkoutRoot,
        outRoot: flags.out ?? "release-assets",
        expectedCommit: flags["expected-commit"],
        headCommit: gitRevParse(checkoutRoot, "HEAD"),
        tagCommit: gitRevParse(checkoutRoot, `refs/tags/${tag}^{commit}`),
      });
      process.stdout.write(
        `verified ${result.assets.length} release assets for ${tag} from commit ${flags["expected-commit"]}\n`,
      );
      return 0;
    }
    throw new Error(`unknown command "${command ?? ""}"`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
