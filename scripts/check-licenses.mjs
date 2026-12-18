#!/usr/bin/env node
/**
 * Clopsie license gate.
 *
 * Checks that the repository ships its license files, keeps all first-party
 * packages on the Apache-2.0 allowlist, contains no AGPL/GPL markers in
 * shipped first-party code, and documents key third-party notices.
 * This is intentionally dependency-free so it runs before pnpm install.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];

const requiredFiles = [
  "LICENSE",
  "NOTICE",
  "THIRD_PARTY_NOTICES.md",
  "FOSS.md",
  "LICENSES/Apache-2.0.txt",
];
for (const file of requiredFiles) {
  if (!existsSync(join(root, file))) problems.push(`missing required license file: ${file}`);
}
if (existsSync(join(root, "LICENSES", "AGPL-3.0-or-later.txt"))) {
  problems.push("unexpected LICENSES/AGPL-3.0-or-later.txt; Clopsie code is Apache-2.0");
}

const allowedLicenses = new Set([
  "Apache-2.0",
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
]);

const licenseText = readFileSync(join(root, "LICENSE"), "utf8");
if (!licenseText.includes("Apache License") || !licenseText.includes("Version 2.0")) {
  problems.push("LICENSE does not contain the Apache License 2.0 text");
}

const manifests = [join(root, "package.json")];
const packagesDir = join(root, "packages");
for (const name of readdirSync(packagesDir)) {
  const candidate = join(packagesDir, name, "package.json");
  if (existsSync(candidate)) manifests.push(candidate);
}

for (const manifestPath of manifests) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const rel = relative(root, manifestPath);
  const value = manifest.license;
  if (!allowedLicenses.has(value)) {
    problems.push(`${rel}: license "${value ?? "(missing)"}" is not in the allowlist`);
  }
  if (typeof value === "string" && /AGPL|GPL/i.test(value)) {
    problems.push(`${rel}: copyleft license "${value}" is not allowed in first-party core packages`);
  }
}

const notices = readFileSync(join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
for (const needle of ["models.dev", "MIT", "FFmpeg", "Apache-2.0", "Bun"]) {
  if (!notices.includes(needle)) problems.push(`THIRD_PARTY_NOTICES.md is missing "${needle}"`);
}

const scanRoots = [
  join(root, "android", "app", "src"),
  join(root, "packages", "ai-catalog", "src"),
  join(root, "packages", "link-core", "src"),
  join(root, "packages", "cli-foss", "src"),
];
const scanExtensions = new Set([".ts", ".tsx", ".kt", ".java", ".xml", ".json", ".md", ".kts"]);
const banned = /AGPL-3\.0|GNU Affero|AGPL-3\.0-or-later/;

function scan(directory) {
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      scan(full);
    } else if (scanExtensions.has(extname(entry)) || entry === "README.md") {
      const rel = relative(root, full);
      const text = readFileSync(full, "utf8");
      if (banned.test(text)) problems.push(`${rel}: contains an AGPL marker`);
    }
  }
}

for (const directory of scanRoots) {
  if (existsSync(directory)) scan(directory);
  else problems.push(`missing expected source directory: ${relative(root, directory)}`);
}

const manifest = readFileSync(join(root, "android", "app", "src", "main", "AndroidManifest.xml"), "utf8");
const appGradle = readFileSync(join(root, "android", "app", "build.gradle.kts"), "utf8");
if (!appGradle.includes('applicationId = "org.clopsie.app"')) {
  problems.push("android/app/build.gradle.kts: applicationId must be org.clopsie.app");
}
if (/org\.clipyfoss/.test(manifest) || /org\.clipyfoss/.test(appGradle)) {
  problems.push("legacy org.clipyfoss application id found in Android files");
}

if (problems.length > 0) {
  console.error("license checks failed:");
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}
console.log(`license checks: ok (${manifests.length} manifests, ${scanRoots.length} source roots)`);
