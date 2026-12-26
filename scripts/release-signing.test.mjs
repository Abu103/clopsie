// Tests for release signing helpers: tag-derived versionCode, pinned
// certificate parsing, APK metadata verification, and workflow invariants.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import * as releaseVersion from "./release-version.mjs";
const { DEFAULT_VERSION_CODE, manualVersionCodeForTags, versionCodeForTag } = releaseVersion;
import {
  loadPinnedSha256,
  parseBadging,
  parseSignerSha256,
  verifyReleaseMetadata,
} from "./verify-android-release.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");
const sha = (pair) => String(pair).repeat(64 / String(pair).length);
const badging = ({ debuggable = false, versionCode = 10003 } = {}) =>
  [
    `package: name='org.clopsie.app' versionCode='${versionCode}' versionName='0.1.0' compileSdkVersion='37'`,
    "sdkVersion:'26'",
    "targetSdkVersion:'36'",
    ...(debuggable ? ["application-debuggable"] : []),
  ].join("\n");
const signer = (digest) =>
  [
    "Verifies",
    "Verified using v2 scheme (APK Signature Scheme v2): true",
    "Signer #1 certificate DN: CN=Clopsie",
    `Signer #1 certificate SHA-256 digest: ${digest}`,
    "Signer #1 certificate SHA-1 digest: 00:00",
  ].join("\n");

test("versionCodeForTag is deterministic and increases across previews and releases", () => {
  const tags = [
    "clopsie-v0.1.0-dev.1",
    "clopsie-v0.1.0-dev.2",
    "clopsie-v0.1.0-dev.3",
    "clopsie-v0.1.0",
    "clopsie-v0.1.1-dev.1",
    "clopsie-v0.1.1",
    "clopsie-v0.2.0",
    "clopsie-v1.0.0",
  ];
  const codes = tags.map((tag) => versionCodeForTag(tag));
  assert.equal(new Set(codes).size, codes.length);
  for (let i = 1; i < codes.length; i++) {
    assert.ok(codes[i] > codes[i - 1], `${tags[i]} (${codes[i]}) must be > ${tags[i - 1]} (${codes[i - 1]})`);
  }
  assert.equal(versionCodeForTag(tags[2]), codes[2], "same tag must map to the same versionCode");
  assert.ok(versionCodeForTag("clopsie-v0.1.0-dev.3") > 1, "next release after dev.2 (versionCode 1)");
  assert.ok(DEFAULT_VERSION_CODE > 1, "untagged manual default must exceed dev.2 versionCode 1");
});

test("versionCodeForTag rejects malformed tags and values outside the encoding", () => {
  for (const tag of [
    "clopsie-v0.1",
    "clopsie-v0.1.0-rc.1",
    "v0.1.0",
    "clopsie-v0.1.0-dev.0",
    "clopsie-v0.1.0-dev.99",
    "clopsie-v0.100.0",
    "clopsie-v0.1.100",
    "clopsie-v2100.0.0",
  ]) {
    assert.throws(() => versionCodeForTag(tag), undefined, tag);
  }
});

test("untagged manual versionCode follows the highest clopsie-v* tag and falls back when none exists", () => {
  assert.equal(manualVersionCodeForTags(["clopsie-v0.1.0-dev.3"]), 10003);
  assert.equal(
    manualVersionCodeForTags(["clopsie-v0.1.0-dev.3", "clopsie-v0.1.0-dev.2", "clopsie-v0.1.0-dev.10"]),
    versionCodeForTag("clopsie-v0.1.0-dev.10"),
    "highest is chosen by versionCode, not by tag string order",
  );
  assert.equal(
    manualVersionCodeForTags(["clopsie-v0.1.0-dev.3", "clopsie-v0.1.0"]),
    versionCodeForTag("clopsie-v0.1.0"),
    "a final release is higher than its dev previews",
  );
  assert.equal(
    manualVersionCodeForTags([
      "",
      "  clopsie-v0.1.0-dev.3  ",
      "v9.9.9",
      "other-v5.0.0",
      "clopsie-v0.1.0-rc.1",
      "clopsie-vbad",
    ]),
    10003,
    "non-release tags and malformed tags are ignored",
  );
  assert.equal(manualVersionCodeForTags([]), DEFAULT_VERSION_CODE);
  assert.equal(manualVersionCodeForTags(["v0.1.0", "clopsie-v0.1.0-rc.1"]), DEFAULT_VERSION_CODE);
});

test("release-version CLI computes the manual versionCode from stdin tags and keeps tag builds unchanged", () => {
  const script = join(root, "scripts", "release-version.mjs");
  const manual = spawnSync(process.execPath, [script, "--from-tags"], {
    encoding: "utf8",
    input: "clopsie-v0.1.0-dev.2\nclopsie-v0.1.0-dev.3\n",
  });
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(manual.stdout.trim(), "10003");

  const noTags = spawnSync(process.execPath, [script, "--from-tags"], {
    encoding: "utf8",
    input: "",
  });
  assert.equal(noTags.status, 0, noTags.stderr);
  assert.equal(noTags.stdout.trim(), String(DEFAULT_VERSION_CODE));

  const tagged = spawnSync(process.execPath, [script, "--tag", "clopsie-v0.1.0-dev.3"], {
    encoding: "utf8",
  });
  assert.equal(tagged.status, 0, tagged.stderr);
  assert.equal(tagged.stdout.trim(), "10003");
});

test("Build apps derives manual dispatch versionCode from the highest clopsie-v* tag and leaves tag builds unchanged", () => {
  const workflow = read(".github/workflows/build-apps.yml");
  const versionStep = workflow
    .split(/\n(?=      - (?:name:|uses:))/)
    .find((step) => /Compute release versionCode/.test(step));
  assert.ok(versionStep, "expected the Compute release versionCode step");
  assert.match(versionStep, /if \[ "\$\{GITHUB_REF_TYPE:-\}" = "tag" \]/);
  assert.match(versionStep, /node scripts\/release-version\.mjs --tag "\$\{GITHUB_REF_NAME\}"/);
  assert.match(versionStep, /git ls-remote --refs --tags origin 'refs\/tags\/clopsie-v\*'/);
  assert.match(versionStep, /--from-tags/);
  assert.doesNotMatch(versionStep, /--default/);
});

test("loadPinnedSha256 rejects placeholders and normalizes a valid fingerprint", () => {
  assert.throws(
    () => loadPinnedSha256("# comment\n<paste-release-cert-sha256>\n"),
    /placeholder|not set|malformed/i,
  );
  assert.throws(() => loadPinnedSha256(""), /exactly one/i);
  assert.throws(() => loadPinnedSha256(`${sha("a")}\n${sha("b")}\n`), /exactly one/i);
  const expected = sha("a");
  assert.equal(loadPinnedSha256(`# pinned\n${expected}\n`), expected);
  assert.equal(loadPinnedSha256(expected.toUpperCase().match(/../g).join(":")), expected);
});

test("parseBadging reads package, versionCode, and the debuggable flag", () => {
  assert.deepEqual(parseBadging(badging()), {
    packageName: "org.clopsie.app",
    versionCode: 10003,
    debuggable: false,
  });
  assert.equal(parseBadging(badging({ debuggable: true })).debuggable, true);
});

test("parseSignerSha256 reads one signer digest and rejects unsigned or ambiguous output", () => {
  const expected = sha("ab");
  assert.equal(parseSignerSha256(signer(expected)), expected);
  assert.equal(parseSignerSha256(signer(expected.toUpperCase().match(/../g).join(":"))), expected);
  assert.throws(() => parseSignerSha256("Verifies\n"), /signer/i);
  assert.throws(() => parseSignerSha256(`${signer(expected)}\n${signer(expected)}`), /one signer/i);
});

test("verifyReleaseMetadata accepts a release APK with the pinned signer and versionCode", () => {
  const pinned = sha("a");
  assert.deepEqual(
    verifyReleaseMetadata({
      badging: badging(),
      signerOutput: signer(pinned.toUpperCase().match(/../g).join(":")),
      pinnedText: `# pinned\n${pinned}\n`,
      expectedVersionCode: 10003,
    }),
    { versionCode: 10003, sha256: pinned },
  );
});

test("verifyReleaseMetadata fails on a debuggable APK", () => {
  const pinned = sha("a");
  assert.throws(
    () =>
      verifyReleaseMetadata({
        badging: badging({ debuggable: true }),
        signerOutput: signer(pinned),
        pinnedText: pinned,
        expectedVersionCode: 10003,
      }),
    /debuggable/i,
  );
});

test("verifyReleaseMetadata fails when the signer differs from the pinned certificate", () => {
  assert.throws(
    () =>
      verifyReleaseMetadata({
        badging: badging(),
        signerOutput: signer(sha("b")),
        pinnedText: sha("a"),
        expectedVersionCode: 10003,
      }),
    /mismatch/i,
  );
});

test("verifyReleaseMetadata fails while the pinned fingerprint is unset", () => {
  assert.throws(
    () =>
      verifyReleaseMetadata({
        badging: badging(),
        signerOutput: signer(sha("a")),
        pinnedText: "<paste-release-cert-sha256>",
        expectedVersionCode: 10003,
      }),
    /placeholder|not set|malformed/i,
  );
});

test("verifyReleaseMetadata fails when the APK versionCode differs from the expected release versionCode", () => {
  const pinned = sha("a");
  assert.throws(
    () =>
      verifyReleaseMetadata({
        badging: badging({ versionCode: 1 }),
        signerOutput: signer(pinned),
        pinnedText: pinned,
        expectedVersionCode: 10003,
      }),
    /versionCode/i,
  );
});

test("release certificate pin file holds the approved fingerprint", () => {
  assert.equal(
    loadPinnedSha256(read("android/release-signing/certificate-sha256.txt")),
    "a99f1181810925cbb6f158f40b9fd94e96e1e7bd5b6b252f513bc9820716face",
  );
});

test("Build apps signing job is release-only, uses the release environment, and cleans up the keystore", () => {
  const workflow = read(".github/workflows/build-apps.yml");
  const envMatches = workflow.match(/^\s*environment:\s*release\s*$/gm) ?? [];
  assert.equal(envMatches.length, 1, "only the signing job may use environment: release");
  assert.match(workflow, /:app:assembleRelease/);
  for (const secret of [
    "secrets.ANDROID_KEYSTORE_BASE64",
    "secrets.ANDROID_KEYSTORE_PASSWORD",
    "secrets.ANDROID_KEY_ALIAS",
    "secrets.ANDROID_KEY_PASSWORD",
  ]) {
    assert.ok(workflow.includes(secret), `missing ${secret}`);
  }
  assert.match(workflow, /base64/);
  assert.match(workflow, /verify-android-release\.mjs/);
  assert.match(workflow, /if:\s*always\(\)[\s\S]*rm -f[\s\S]*clopsie-release\.keystore/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /startsWith\(github\.ref, 'refs\/tags\/clopsie-v'\)/);
  assert.doesNotMatch(workflow, /assembleDebug/);
});

test("Build apps runs Android unit tests and lint before the signed release build without signing secrets", () => {
  const workflow = read(".github/workflows/build-apps.yml");
  const steps = workflow.split(/\n(?=      - (?:name:|uses:))/);
  const checkStep = steps.find(
    (step) => /:app:testDebugUnitTest/.test(step) && /:app:lintDebug/.test(step),
  );
  assert.ok(checkStep, "expected one step running :app:testDebugUnitTest and :app:lintDebug");
  const buildIndex = workflow.indexOf(":app:assembleRelease");
  assert.ok(buildIndex !== -1, "expected an :app:assembleRelease step");
  assert.ok(
    workflow.indexOf(checkStep) < buildIndex,
    "the Android test and lint step must run before :app:assembleRelease",
  );
  for (const secret of [
    "secrets.ANDROID_KEYSTORE_BASE64",
    "secrets.ANDROID_KEYSTORE_PASSWORD",
    "secrets.ANDROID_KEY_ALIAS",
    "secrets.ANDROID_KEY_PASSWORD",
  ]) {
    assert.ok(!checkStep.includes(secret), `test and lint step must not reference ${secret}`);
  }
  assert.doesNotMatch(checkStep, /secrets\./, "test and lint step must not reference any secrets");
});

test("Gradle derives versionCode from clopsieVersionCode with a bumped default and optional release signing", () => {
  const gradle = read("android/app/build.gradle.kts");
  const defaultMatch = gradle.match(/defaultVersionCode\s*=\s*(\d+)/);
  assert.ok(defaultMatch, "build.gradle.kts must define defaultVersionCode");
  assert.equal(Number(defaultMatch[1]), DEFAULT_VERSION_CODE);
  assert.match(gradle, /providers\.gradleProperty\("clopsieVersionCode"\)/);
  assert.match(gradle, /versionCode\s*=\s*configuredVersionCode/);
  assert.match(gradle, /signingConfigs\s*\{/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEYSTORE_PATH"\)/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEYSTORE_PASSWORD"\)/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEY_ALIAS"\)/);
  assert.match(gradle, /System\.getenv\("ANDROID_KEY_PASSWORD"\)/);
});
