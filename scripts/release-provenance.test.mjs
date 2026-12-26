// Tests for release provenance: dev prerelease tagging, release notes,
// tagged-commit artifact verification, and Build apps workflow invariants.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expectedReleaseAssets,
  isPrereleaseTag,
  releaseNotesForTag,
  verifyReleaseProvenance,
} from "./release-provenance.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const COMMIT = "a".repeat(40);
const TAG = "clopsie-v0.1.0-dev.3";

function makeFixture(t, options = {}) {
  const version = options.version ?? "0.1.0";
  const dir = mkdtempSync(join(tmpdir(), "clopsie-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "checkout");
  const artifacts = join(dir, "artifacts");
  const out = join(dir, "release-assets");

  mkdirSync(join(checkout, "scripts"), { recursive: true });
  mkdirSync(join(checkout, "android", "app"), { recursive: true });
  mkdirSync(join(checkout, "packages", "cli-foss", "src"), { recursive: true });
  writeFileSync(
    join(checkout, "scripts", "setup-dev.ps1"),
    options.checkoutSetupDev ?? "Write-Output 'tagged setup-dev'\r\n",
  );
  writeFileSync(
    join(checkout, "android", "app", "build.gradle.kts"),
    `android {\n  defaultConfig {\n    versionName = "${options.gradleVersion ?? version}"\n  }\n}\n`,
  );
  writeFileSync(
    join(checkout, "packages", "cli-foss", "src", "help.ts"),
    `export const VERSION = "${options.cliVersion ?? version}";\n`,
  );

  const androidDir = join(artifacts, "clopsie-android-release", "dist");
  const cliDir = join(artifacts, "clopsie-windows-cli");
  mkdirSync(androidDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });

  const apkName = `clopsie-android-${version}-release.apk`;
  const apk = Buffer.from("apk-bytes");
  const zip = Buffer.from("zip-bytes");
  writeFileSync(join(androidDir, apkName), apk);
  writeFileSync(join(androidDir, `${apkName}.sha256`), `${sha256(apk)}  ${apkName}\n`);
  writeFileSync(join(androidDir, "LICENSE"), "Apache License 2.0\n");
  writeFileSync(join(androidDir, "NOTICE"), "Clopsie\n");
  writeFileSync(join(androidDir, "THIRD_PARTY_NOTICES.md"), "# Third party notices\n");
  writeFileSync(
    join(androidDir, "setup-dev.ps1"),
    options.artifactSetupDev ?? options.checkoutSetupDev ?? "Write-Output 'tagged setup-dev'\r\n",
  );
  writeFileSync(join(cliDir, "clopsie-windows-x64.zip"), zip);
  writeFileSync(join(cliDir, "clopsie-windows-x64.zip.sha256"), `${sha256(zip)}  clopsie-windows-x64.zip\r\n`);
  writeFileSync(
    join(cliDir, "sbom.cdx.json"),
    JSON.stringify({ metadata: { component: { name: "clopsie", version } } }, null, 2),
  );

  return { dir, checkout, artifacts, out, apkName, version, androidDir, cliDir };
}

function verify(fixture, overrides = {}) {
  return verifyReleaseProvenance({
    tag: overrides.tag ?? TAG,
    artifactRoot: fixture.artifacts,
    checkoutRoot: fixture.checkout,
    outRoot: fixture.out,
    expectedCommit: overrides.expectedCommit ?? COMMIT,
    headCommit: overrides.headCommit ?? COMMIT,
    tagCommit: overrides.tagCommit ?? COMMIT,
  });
}

test("dev tags are prereleases and stable tags are not", () => {
  assert.equal(isPrereleaseTag("clopsie-v0.1.0-dev.1"), true);
  assert.equal(isPrereleaseTag("clopsie-v0.1.0-dev.3"), true);
  assert.equal(isPrereleaseTag("clopsie-v0.1.0"), false);
  assert.equal(isPrereleaseTag("clopsie-v1.2.3"), false);
  for (const bad of ["clopsie-v0.1", "v0.1.0", "clopsie-v0.1.0-rc.1", "clopsie-v0.1.0-dev.0"]) {
    assert.throws(() => isPrereleaseTag(bad), undefined, bad);
  }
});

test("dev release notes state developer preview, misuse disclaimer, dev.2 uninstall, and dev.2 asset replacement", () => {
  const notes = releaseNotesForTag(TAG);
  assert.match(notes, /developer preview/i);
  assert.match(notes, /not production/i);
  assert.match(notes, /misuse disclaimer/i);
  assert.match(notes, /unauthorized access, surveillance, fraud/i);
  assert.match(notes, /you are responsible/i);
  assert.match(notes, /uninstall/i);
  assert.match(notes, /adb[^\n]*uninstall[^\n]*org\.clopsie\.app/i);
  assert.match(notes, /dev\.2/i);
  assert.match(notes, /dev\.2 assets were replaced after its build/i);
  assert.doesNotMatch(notes, /AI[- ]assist/i);
});

test("stable release notes keep the misuse disclaimer without calling the release a developer preview", () => {
  const notes = releaseNotesForTag("clopsie-v0.1.0");
  assert.match(notes, /misuse disclaimer/i);
  assert.match(notes, /unauthorized access, surveillance, fraud/i);
  assert.doesNotMatch(notes, /developer preview/i);
  assert.doesNotMatch(notes, /dev\.2 assets were replaced after its build/i);
  assert.doesNotMatch(notes, /AI[- ]assist/i);
});

test("expected release assets follow the tag version", () => {
  const assets = expectedReleaseAssets("clopsie-v0.1.1-dev.1");
  for (const name of [
    "clopsie-android-0.1.1-release.apk",
    "clopsie-android-0.1.1-release.apk.sha256",
    "clopsie-windows-x64.zip",
    "clopsie-windows-x64.zip.sha256",
    "sbom.cdx.json",
    "LICENSE",
    "NOTICE",
    "THIRD_PARTY_NOTICES.md",
    "setup-dev.ps1",
    "SHA256SUMS",
  ]) {
    assert.ok(assets.includes(name), `missing ${name}`);
  }
});

test("verifyReleaseProvenance collects artifacts, writes LF SHA256SUMS, and matches the tag", (t) => {
  const fixture = makeFixture(t);
  const result = verify(fixture);

  const expected = expectedReleaseAssets(TAG);
  assert.deepEqual(result.assets, expected);
  for (const name of expected) {
    assert.ok(existsSync(join(fixture.out, name)), `release-assets/${name}`);
  }
  const sums = readFileSync(join(fixture.out, "SHA256SUMS"), "utf8");
  assert.ok(!sums.includes("\r"), "SHA256SUMS must use LF line endings");
  const apkHash = sha256(readFileSync(join(fixture.out, fixture.apkName)));
  const zipHash = sha256(readFileSync(join(fixture.out, "clopsie-windows-x64.zip")));
  const setupHash = sha256(readFileSync(join(fixture.out, "setup-dev.ps1")));
  assert.equal(
    sums,
    `${apkHash}  ${fixture.apkName}\n${zipHash}  clopsie-windows-x64.zip\n${setupHash}  setup-dev.ps1\n`,
  );
  assert.deepEqual(result.checksums, {
    [fixture.apkName]: apkHash,
    "clopsie-windows-x64.zip": zipHash,
    "setup-dev.ps1": setupHash,
  });
});

test("verifyReleaseProvenance rejects a setup-dev.ps1 artifact that differs from the tagged commit", (t) => {
  const fixture = makeFixture(t, {
    checkoutSetupDev: "Write-Output 'old tagged setup-dev'\r\n",
    artifactSetupDev: "Write-Output 'fixed later setup-dev'\r\n",
  });
  assert.throws(() => verify(fixture), /setup-dev\.ps1[^\n]*tagged commit/i);
});

test("verifyReleaseProvenance rejects a missing expected artifact", (t) => {
  const fixture = makeFixture(t);
  rmSync(join(fixture.cliDir, "sbom.cdx.json"));
  assert.throws(() => verify(fixture), /missing[^\n]*sbom\.cdx\.json/i);
});

test("verifyReleaseProvenance rejects a checksum file that does not match its asset", (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.androidDir, fixture.apkName), "tampered-apk");
  assert.throws(() => verify(fixture), /sha-?256 mismatch[^\n]*apk/i);
});

test("verifyReleaseProvenance rejects an asset whose version does not match the tag", (t) => {
  const fixture = makeFixture(t, { gradleVersion: "0.1.1" });
  assert.throws(() => verify(fixture), /versionName[^\n]*tag version/i);
});

test("verifyReleaseProvenance rejects a CLI version that does not match the tag", (t) => {
  const fixture = makeFixture(t, { cliVersion: "0.1.1" });
  assert.throws(() => verify(fixture), /CLI VERSION[^\n]*tag version/i);
});

test("verifyReleaseProvenance rejects a tag commit that differs from the workflow run commit", (t) => {
  const fixture = makeFixture(t);
  assert.throws(
    () => verify(fixture, { tagCommit: "b".repeat(40) }),
    /tag clopsie-v0\.1\.0-dev\.3 resolves to b{40}, expected a{40}/,
  );
});

test("verifyReleaseProvenance rejects a checkout HEAD that is not the tagged commit", (t) => {
  const fixture = makeFixture(t);
  assert.throws(
    () => verify(fixture, { headCommit: "c".repeat(40) }),
    /HEAD c{40} is not the tagged commit a{40}/,
  );
});

test("verifyReleaseProvenance rejects duplicate artifact names across artifact downloads", (t) => {
  const fixture = makeFixture(t);
  writeFileSync(join(fixture.cliDir, "LICENSE"), "second license\n");
  assert.throws(() => verify(fixture), /duplicate release artifact[^\n]*LICENSE/i);
});

test("verifyReleaseProvenance rejects an SBOM built for another version", (t) => {
  const fixture = makeFixture(t);
  writeFileSync(
    join(fixture.cliDir, "sbom.cdx.json"),
    JSON.stringify({ metadata: { component: { name: "clopsie", version: "9.9.9" } } }),
  );
  assert.throws(() => verify(fixture), /sbom\.cdx\.json[^\n]*tag version/i);
});

test("release-provenance notes CLI writes the notes file used by the release job", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "clopsie-notes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "release-notes.md");
  const result = spawnSync(
    process.execPath,
    [join(root, "scripts", "release-provenance.mjs"), "notes", "--tag", TAG, "--out", out],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const notes = readFileSync(out, "utf8");
  assert.equal(notes, releaseNotesForTag(TAG));
});

test("Build apps never overwrites published release assets and fails when the release already exists", () => {
  const workflow = read(".github/workflows/build-apps.yml");
  const releaseJob = workflow.slice(workflow.indexOf("  release:"));
  assert.doesNotMatch(workflow, /--clobber/);
  assert.doesNotMatch(releaseJob, /gh release upload/);
  assert.match(releaseJob, /if gh release view "\$TAG"[\s\S]*?exit 1/);
  assert.match(releaseJob, /gh release create "\$TAG" release-assets\/\*/);
});

test("Build apps publishes dev tags as prereleases with generated notes from the provenance script", () => {
  const workflow = read(".github/workflows/build-apps.yml");
  const releaseJob = workflow.slice(workflow.indexOf("  release:"));
  assert.match(releaseJob, /case "\$TAG" in[\s\S]*?clopsie-v\*-dev\.\*\) prerelease_args\+=\(--prerelease\)/);
  assert.match(releaseJob, /--prerelease/);
  assert.match(
    releaseJob,
    /node scripts\/release-provenance\.mjs notes --tag "\$TAG" --out release-notes\.md/,
  );
  assert.match(releaseJob, /--notes-file release-notes\.md/);
  assert.match(releaseJob, /--generate-notes/);
  assert.match(releaseJob, /--verify-tag/);
});

test("Build apps release publishes only assets verified against the tagged commit and its own run", () => {
  const workflow = read(".github/workflows/build-apps.yml");
  const releaseJob = workflow.slice(workflow.indexOf("  release:"));
  assert.match(
    releaseJob,
    /if: github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/clopsie-v'\)/,
  );
  assert.match(releaseJob, /ref: \$\{\{ github\.ref \}\}/);
  assert.match(releaseJob, /EXPECTED_COMMIT: \$\{\{ github\.sha \}\}/);
  assert.match(releaseJob, /node scripts\/release-provenance\.mjs verify/);
  assert.match(releaseJob, /--checkout \.[\s\S]*?--artifacts artifacts[\s\S]*?--out release-assets/);
  assert.match(releaseJob, /--expected-commit "\$EXPECTED_COMMIT"/);
  assert.match(releaseJob, /sha256sum --check --strict SHA256SUMS/);
  assert.doesNotMatch(releaseJob, /sha256sum \*\.apk/);

  const downloadStep = releaseJob
    .split(/\n(?=      - (?:name:|uses:))/)
    .find((step) => /actions\/download-artifact@/.test(step));
  assert.ok(downloadStep, "expected an actions/download-artifact step in the release job");
  assert.match(downloadStep, /path: artifacts/);
  assert.doesNotMatch(downloadStep, /run-id:|github-token:|repository:/);
});
