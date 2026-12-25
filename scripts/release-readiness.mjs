#!/usr/bin/env node
/**
 * Clopsie release-readiness gate.
 *
 * One command that proves the repository is ready to tag a release:
 *   1. license, notice, docs, and About-screen data exist and say the right things
 *   2. every direct dependency is covered by THIRD_PARTY_NOTICES.md or an allowlist
 *   3. no secrets, keystores, or private keys are tracked by git
 *   4. workflow actions are pinned to full commit SHAs and release workflows exist
 *   5. a deterministic CycloneDX SBOM is written to release/sbom.cdx.json
 *   6. BUILD.md artifact names and checksum instructions match the workflows
 *
 * Dependency-free on purpose: it runs before `pnpm install` and in a bare image.
 * Exit code 1 means not release-ready. Warnings never fail the gate.
 *
 * Usage: node scripts/release-readiness.mjs [--quiet]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const quiet = argv.includes("--quiet");

if (argv.includes("--help")) {
  console.log("usage: node scripts/release-readiness.mjs [--quiet]");
  process.exit(0);
}
const unknown = argv.filter((arg) => arg !== "--quiet" && arg !== "--help");
if (unknown.length > 0) {
  console.error(`unknown argument: ${unknown[0]}`);
  console.error("usage: node scripts/release-readiness.mjs [--quiet]");
  process.exit(2);
}

const failures = [];
const warnings = [];
let active = "";

const heading = (text) => {
  active = text;
  console.log(`\n${text}`);
};
const ok = (message) => {
  if (!quiet) console.log(`  ok    ${message}`);
};
const note = (message) => console.log(`  note  ${message}`);
const warn = (message) => {
  warnings.push(`${active} -> ${message}`);
  console.log(`  WARN  ${message}`);
};
const bad = (message) => {
  failures.push(`${active} -> ${message}`);
  console.log(`  FAIL  ${message}`);
};
const has = (rel) => existsSync(join(root, rel));
/** Missing files read as empty text so later checks fail cleanly instead of throwing. */
const read = (rel) => (has(rel) ? readFileSync(join(root, rel), "utf8") : "");
const unquote = (value) => value.trim().replace(/^["']|["']$/g, "");

// ---------------------------------------------------------------------------
// 1. License, notice, docs, and About-screen data
// ---------------------------------------------------------------------------
heading("1. License, notice, docs, and About data");

const buildDocCandidates = ["docs/BUILD.md", "BUILD.md"];
let buildDoc = buildDocCandidates.find(has) ?? "BUILD.md";
if (!has(buildDoc)) {
  bad(`no build document found (looked for ${buildDocCandidates.join(" and ")})`);
} else if (buildDoc !== "docs/BUILD.md") {
  warn(`build document lives at ${buildDoc}, not docs/BUILD.md; the readiness check accepts either`);
} else {
  ok(`build document: ${buildDoc}`);
}

const requiredFiles = [
  { path: "LICENSE", min: 9000, text: ["Apache License", "Version 2.0"] },
  { path: "NOTICE", min: 100, text: ["Clopsie", "Apache License"] },
  { path: "THIRD_PARTY_NOTICES.md", min: 500, text: [] },
  { path: "FOSS.md", min: 200, text: [] },
  { path: "LICENSES/Apache-2.0.txt", min: 9000, text: ["Apache License"] },
  { path: "docs/contracts/link-v1.md", min: 500, text: [] },
  ...(has(buildDoc) ? [{ path: buildDoc, min: 1000, text: [] }] : []),
];
for (const file of requiredFiles) {
  if (!has(file.path)) {
    bad(`missing required file: ${file.path}`);
    continue;
  }
  const text = read(file.path);
  if (text.trim().length < file.min) {
    bad(`${file.path} looks empty or truncated (${text.trim().length} characters)`);
    continue;
  }
  const missing = file.text.filter((needle) => !text.includes(needle));
  if (missing.length > 0) bad(`${file.path} does not contain: ${missing.join(", ")}`);
  else ok(`${file.path}`);
}

const aboutScreen = "android/app/src/main/java/org/clopsie/app/ui/SettingsScreen.kt";
if (!has(aboutScreen)) {
  bad(`missing app About screen source: ${aboutScreen}`);
} else {
  const about = read(aboutScreen);
  const needles = ["About and notices", "Apache-2.0", "models.dev", "Shizuku", "FFmpeg", "org.clopsie.app"];
  const missing = needles.filter((needle) => !about.includes(needle));
  if (missing.length > 0) bad(`${aboutScreen} About section is missing: ${missing.join(", ")}`);
  else ok("app About screen lists the license, catalog, Shizuku, FFmpeg, and application id");
}

// ---------------------------------------------------------------------------
// 2. Dependency and notices coverage
// ---------------------------------------------------------------------------
heading("2. Dependency and notices coverage");

const notices = read("THIRD_PARTY_NOTICES.md");
const manifests = [{ dir: "", file: "package.json" }];
for (const entry of readdirSync(join(root, "packages"))) {
  const rel = `packages/${entry}/package.json`;
  if (has(rel) && statSync(join(root, rel)).isFile()) manifests.push({ dir: `packages/${entry}`, file: rel });
}

/** Notice rows that label a tool by family rather than by package name. */
const toolingNoticeNames = new Map([["@types/node", "Node.js"]]);

function mentionedInNotices(name) {
  const haystack = notices.toLowerCase();
  const needle = name.toLowerCase();
  if (/^[a-z0-9_-]+$/.test(needle)) {
    return new RegExp(`(^|[^a-z0-9_-])${needle}([^a-z0-9_-]|$)`).test(haystack);
  }
  return haystack.includes(needle);
}

const npmDeps = new Map();
for (const manifest of manifests) {
  const pkg = JSON.parse(read(manifest.file));
  const optionalPeers = pkg.peerDependenciesMeta ?? {};
  const buckets = [
    ["dependencies", "runtime"],
    ["optionalDependencies", "runtime"],
    ["peerDependencies", "peer"],
    ["devDependencies", "tooling"],
  ];
  for (const [field, kind] of buckets) {
    for (const [name, range] of Object.entries(pkg[field] ?? {})) {
      if (name.startsWith("@clopsie/") || name.startsWith("@clipy/")) continue; // first-party workspace
      const resolvedKind =
        field === "peerDependencies" && optionalPeers[name]?.optional ? "optional-peer" : kind;
      const previous = npmDeps.get(name);
      const severity = resolvedKind === "runtime" || resolvedKind === "peer" ? "fail" : "warn";
      if (!previous || (previous.severity === "warn" && severity === "fail")) {
        npmDeps.set(name, { range, manifests: [manifest.file], kind: resolvedKind, severity });
      } else if (!previous.manifests.includes(manifest.file)) {
        previous.manifests.push(manifest.file);
      }
    }
  }
}

for (const name of [...npmDeps.keys()].sort()) {
  const dep = npmDeps.get(name);
  const covered = mentionedInNotices(toolingNoticeNames.get(name) ?? name);
  if (covered) {
    ok(`${name} ${dep.range} (${dep.kind})`);
    continue;
  }
  if (dep.severity === "fail") {
    bad(`${name} ${dep.range} (${dep.kind}, ${dep.manifests.join(", ")}) has no THIRD_PARTY_NOTICES.md entry`);
  } else {
    warn(`${name} ${dep.range} (${dep.kind}, ${dep.manifests.join(", ")}) has no notices entry; add a row or extend the allowlist`);
  }
}

function parseInlineTable(body) {
  const entries = {};
  for (const part of body.split(",")) {
    const match = part.match(/^\s*([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"\s*$/);
    if (match) entries[match[1]] = match[2];
  }
  return entries;
}

function parseVersionsToml(rel) {
  const versions = new Map();
  const libraries = [];
  const plugins = [];
  let section = "";
  for (const raw of read(rel).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const header = line.match(/^\[([a-z-]+)\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    const entry = line.match(/^([A-Za-z0-9_-]+)\s*=\s*\{(.*)\}$/);
    if (!entry) {
      const version = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"/);
      if (version && section === "versions") versions.set(version[1], version[2]);
      continue;
    }
    const fields = parseInlineTable(entry[2]);
    if (section === "libraries") libraries.push({ alias: entry[1], ...fields });
    if (section === "plugins") plugins.push({ alias: entry[1], ...fields });
  }
  return { versions, libraries, plugins };
}

const gradleToml = "android/gradle/libs.versions.toml";
let gradle = { versions: new Map(), libraries: [], plugins: [] };
if (!has(gradleToml)) {
  bad(`missing ${gradleToml}`);
} else {
  gradle = parseVersionsToml(gradleToml);
}
const resolveVersion = (entry) => {
  if (entry.version) return entry.version;
  if (entry["version.ref"]) return gradle.versions.get(entry["version.ref"]) ?? null;
  return null;
};

function gradleNoticeKeyword(group) {
  if (!group) return null;
  if (group.startsWith("androidx.")) return "AndroidX";
  if (group.startsWith("org.jetbrains.kotlin")) return "Kotlin";
  if (group === "dev.rikka.shizuku") return "Shizuku";
  return null;
}
const testOnlyAlias = (alias) => /(junit|test|benchmark|uiautomator)/i.test(alias);

let gradleCovered = 0;
const gradleGaps = [];
for (const library of gradle.libraries) {
  const label = `${library.group}:${library.name} ${resolveVersion(library) ?? "(BOM managed)"}`;
  const keyword = gradleNoticeKeyword(library.group);
  if (keyword && mentionedInNotices(keyword)) {
    gradleCovered += 1;
    ok(`${label} (${keyword})`);
  } else {
    gradleGaps.push({ library, label });
  }
}
for (const gap of gradleGaps) {
  if (mentionedInNotices(gap.library.name)) {
    gradleCovered += 1;
    ok(`${gap.label}`);
  } else if (testOnlyAlias(gap.library.alias)) {
    warn(`${gap.label} is test-only and ships nothing, but THIRD_PARTY_NOTICES.md has no row (license: EPL-1.0 for JUnit 4)`);
  } else {
    bad(`${gap.label} has no THIRD_PARTY_NOTICES.md entry or allowlisted license line`);
  }
}

const standardPlugins = (id) =>
  id.startsWith("com.android.") || id.startsWith("org.jetbrains.kotlin.") || id === "androidx.baselineprofile";
let pluginsChecked = 0;
for (const plugin of gradle.plugins) {
  const version = resolveVersion(plugin) ?? "(unspecified)";
  if (standardPlugins(plugin.id)) {
    pluginsChecked += 1;
    continue;
  }
  if (mentionedInNotices(plugin.id)) {
    pluginsChecked += 1;
    ok(`${plugin.id} ${version} (plugin)`);
  } else {
    warn(`${plugin.id} ${version} is build tooling with no notices entry`);
  }
}
ok(
  `${manifests.length} npm manifests, ${gradle.libraries.length} Gradle libraries, ${gradle.plugins.length} Gradle plugins checked`,
);

// ---------------------------------------------------------------------------
// 3. Tracked secrets and keystores
// ---------------------------------------------------------------------------
heading("3. Tracked secrets and keystores");

const keyPathRules = [
  [/\.(jks|keystore|p12|pfx|p8)$/i, "keystore or signing key"],
  [/\.(mobileprovision)$/i, "provisioning profile"],
  [/(^|\/)(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i, "ssh private key"],
  [/(^|\/)\.netrc$/i, "credentials file"],
  [/(^|\/)local\.properties$/i, "machine-local config"],
  [/(^|\/)google-services\.(json|plist)$/i, "Firebase config"],
  [/(^|\/)\.env(\.local|\.production|\.development)?$/i, "environment file"],
];
const secretRules = [
  [new RegExp("(^|[^A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}([^0-9A-Z]|$)"), "AWS access key id"],
  [new RegExp("AIza[0-9A-Za-z_-]{35}"), "Google API key"],
  [new RegExp("(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9]{32,}"), "bearer API key"],
  [new RegExp("gh[pousr]_[A-Za-z0-9]{36,}"), "GitHub token"],
  [new RegExp("xox[baprs]-[A-Za-z0-9-]{10,}"), "Slack token"],
  [new RegExp("glpat-[A-Za-z0-9_-]{20,}"), "GitLab token"],
  [new RegExp("-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----"), "private key block"],
];
const textExtensions = new Set([
  ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".kt", ".kts", ".java", ".xml",
  ".md", ".yml", ".yaml", ".toml", ".properties", ".sh", ".ps1", ".gradle", ".txt",
  ".cfg", ".ini", ".pem", ".key", ".env",
]);
const skipContentScan = new Set(["pnpm-lock.yaml", "scripts/release-readiness.mjs"]);

let tracked = [];
try {
  tracked = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
} catch {
  bad("git ls-files failed; run this check inside a git checkout");
}

const pathProblems = [];
for (const rel of tracked) {
  for (const [pattern, label] of keyPathRules) {
    if (pattern.test(rel)) pathProblems.push(`${rel} (${label})`);
  }
}
if (pathProblems.length > 0) {
  for (const problem of pathProblems) bad(`tracked key material: ${problem}`);
} else {
  ok(`${tracked.length} tracked files, no keystores, private keys, env files, or machine-local config`);
}

// Redaction unit tests embed synthetic tokens on purpose; only key material
// paths are still enforced there.
const testFixturePath = (rel) =>
  /(^|\/)(src\/test|tests?|__tests__)\//.test(rel) || /\.(test|spec)\.[A-Za-z0-9]+$/.test(rel);
const contentProblems = [];
let testFixturesSkipped = 0;
for (const rel of tracked) {
  if (skipContentScan.has(rel)) continue;
  if (testFixturePath(rel)) {
    testFixturesSkipped += 1;
    continue;
  }
  const ext = rel.slice(rel.lastIndexOf(".")).toLowerCase();
  if (!textExtensions.has(ext)) continue;
  const full = join(root, rel);
  let size = 0;
  try {
    size = statSync(full).size;
  } catch {
    continue;
  }
  if (size === 0 || size > 512 * 1024) continue;
  let text = "";
  try {
    text = readFileSync(full, "utf8");
  } catch {
    continue;
  }
  for (const [pattern, label] of secretRules) {
    if (pattern.test(text)) contentProblems.push(`${rel} (${label})`);
  }
}
if (contentProblems.length > 0) {
  for (const problem of contentProblems) bad(`possible secret in tracked file: ${problem}`);
} else {
  ok(`no API key, token, or private key patterns in tracked text files (${testFixturesSkipped} test fixtures skipped)`);
}

// ---------------------------------------------------------------------------
// 4. Workflow pins and release workflows
// ---------------------------------------------------------------------------
heading("4. CI workflow pins and release workflows");

const workflowDir = ".github/workflows";
const noVersionComment = new Set(["dtolnay/rust-toolchain"]);
const workflowFiles = has(workflowDir)
  ? readdirSync(join(root, workflowDir)).filter((name) => /\.ya?ml$/i.test(name)).sort()
  : [];
if (workflowFiles.length === 0) bad(`no workflow files found under ${workflowDir}`);

let pinned = 0;
const pinProblems = [];
for (const file of workflowFiles) {
  const rel = `${workflowDir}/${file}`;
  read(rel)
    .split(/\r?\n/)
    .forEach((line, index) => {
      const match = line.match(/^\s*(?:-\s+)?uses:\s*(.*)$/);
      if (!match) return;
      const where = `${rel}:${index + 1}`;
      const hash = match[1].search(/\s#/);
      const spec = (hash === -1 ? match[1] : match[1].slice(0, hash)).trim().replace(/^(["'])(.*)\1$/, "$2");
      const comment = hash === -1 ? "" : match[1].slice(hash).trim();
      if (spec.startsWith("./")) return; // local action from the same commit
      const at = spec.lastIndexOf("@");
      const action = at > 0 ? spec.slice(0, at) : spec;
      const ref = at > 0 ? spec.slice(at + 1) : "";
      if (!/^[0-9a-f]{40}$/.test(ref)) {
        pinProblems.push(`${where}: ${spec} is not pinned to a 40-character commit SHA`);
      } else if (!/^#\s*v\d/.test(comment) && !noVersionComment.has(action)) {
        pinProblems.push(`${where}: ${action} has no "# vX" comment naming its pinned version`);
      } else {
        pinned += 1;
      }
    });
}
for (const problem of pinProblems) bad(problem);
if (pinProblems.length === 0 && pinned > 0) {
  ok(`${pinned} action uses across ${workflowFiles.length} workflows are pinned to full commit SHAs`);
}

const requiredWorkflows = {
  "ci.yml": {
    patterns: [/pull_request/, /branches:\s*\[main\]/, /pnpm run licenses/, /pnpm run test:workflows/],
    why: "CI must run on main and pull requests, with the license and pin gates",
  },
  "build-apps.yml": {
    patterns: [
      /clopsie-v\*/,
      /upload-artifact/,
      /sha256sum/i,
      /gh release create/,
      /--prerelease/,
      /--notes-file release-notes\.md/,
      /release-provenance\.mjs verify/,
    ],
    forbidden: [
      [/--clobber/, "must never overwrite published release assets"],
      [/gh release upload/, "must never overwrite published release assets"],
    ],
    why: "release builds must verify artifacts against the tagged commit and publish checksummed releases on clopsie-v* tags as prereleases for dev tags",
  },
};
for (const [file, rule] of Object.entries(requiredWorkflows)) {
  const rel = `${workflowDir}/${file}`;
  if (!has(rel)) {
    bad(`missing workflow: ${rel} (${rule.why})`);
    continue;
  }
  const text = read(rel);
  const missing = rule.patterns.filter((pattern) => !pattern.test(text));
  const forbidden = (rule.forbidden ?? []).filter(([pattern]) => pattern.test(text));
  if (missing.length > 0) {
    bad(`${rel} is missing expected release behaviour (${rule.why})`);
  } else if (forbidden.length > 0) {
    bad(`${rel} has forbidden release behaviour: ${forbidden.map(([, reason]) => reason).join("; ")}`);
  } else {
    ok(`${rel} covers ${rule.why}`);
  }
}

// ---------------------------------------------------------------------------
// 5. Deterministic CycloneDX SBOM
// ---------------------------------------------------------------------------
heading("5. CycloneDX SBOM");

function readLockImporters() {
  if (!has("pnpm-lock.yaml")) return null;
  const importers = new Map();
  let mode = "";
  let importer = "";
  let section = "";
  let dep = "";
  for (const raw of read("pnpm-lock.yaml").split(/\r?\n/)) {
    const line = raw.replace(/\t/g, "  ");
    if (/^\S/.test(line)) {
      mode = line.startsWith("importers:") ? "importers" : "";
      importer = "";
      section = "";
      dep = "";
      continue;
    }
    if (mode !== "importers") continue;
    const indent = line.match(/^ */)[0].length;
    const trimmed = line.trim();
    if (indent === 2 && trimmed.endsWith(":")) {
      importer = unquote(trimmed.slice(0, -1));
      section = "";
      dep = "";
      importers.set(importer, new Map());
    } else if (indent === 4 && trimmed.endsWith(":")) {
      section = trimmed.slice(0, -1);
      dep = "";
    } else if (indent === 6 && section && trimmed.endsWith(":")) {
      dep = unquote(trimmed.slice(0, -1));
    } else if (indent >= 8 && dep && trimmed.startsWith("version:")) {
      const value = unquote(trimmed.slice("version:".length));
      if (!/^(link|file):/.test(value)) importers.get(importer)?.set(dep, value.replace(/\(.*$/, ""));
    }
  }
  return importers;
}

const importers = readLockImporters();
if (!importers) bad("pnpm-lock.yaml is missing; dependency versions cannot be resolved for the SBOM");

const npmLicenses = new Map([
  ["zod", "MIT"],
  ["seek-bzip", "MIT"],
  ["jpeg-js", "BSD-3-Clause"],
  ["@noble/curves", "MIT"],
  ["typescript", "Apache-2.0"],
  ["vitest", "MIT"],
  ["@types/node", "MIT"],
  ["sherpa-onnx-node", "Apache-2.0"],
]);

/** scope precedence: a package used at runtime is required, never excluded */
const scopeRank = { excluded: 0, optional: 1, required: 2 };
const components = new Map();
let unresolvedVersions = 0;

function addComponent(component) {
  const key = component.purl ?? component.name;
  const previous = components.get(key);
  if (!previous || scopeRank[component.scope] > scopeRank[previous.scope]) components.set(key, component);
}

for (const manifest of manifests) {
  const pkg = JSON.parse(read(manifest.file));
  const importer = importers?.get(manifest.dir === "" ? "." : manifest.dir);
  const optionalPeers = pkg.peerDependenciesMeta ?? {};
  const buckets = [
    ["dependencies", "required"],
    ["optionalDependencies", "optional"],
    ["peerDependencies", "peer"],
    ["devDependencies", "excluded"],
  ];
  for (const [field, kind] of buckets) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (name.startsWith("@clopsie/") || name.startsWith("@clipy/")) continue;
      const scope = kind === "peer" ? (optionalPeers[name]?.optional ? "optional" : "required") : kind;
      const version = importer?.get(name) ?? null;
      if (!version) unresolvedVersions += 1;
      const purl = version
        ? `pkg:npm/${name.replace(/^@/, "%40")}@${version}`
        : `pkg:npm/${name.replace(/^@/, "%40")}`;
      const license = npmLicenses.get(name);
      addComponent({
        type: "library",
        "bom-ref": purl,
        name,
        ...(version ? { version } : {}),
        scope,
        purl,
        ...(license ? { licenses: [{ license: { id: license } }] } : {}),
      });
    }
  }
}

function mavenLicense(group) {
  if (!group) return null;
  if (group.startsWith("androidx.") || group.startsWith("com.android.")) return "Apache-2.0";
  if (group === "dev.rikka.shizuku") return "MIT";
  if (group === "junit") return "EPL-1.0";
  if (group.startsWith("org.jetbrains.kotlin")) return "Apache-2.0";
  return null;
}

let bomManagedLibraries = 0;
for (const library of gradle.libraries) {
  if (!library.group || !library.name) continue;
  const version = resolveVersion(library);
  if (!version) {
    bomManagedLibraries += 1;
    continue;
  }
  const purl = `pkg:maven/${library.group}/${library.name}@${version}`;
  const license = mavenLicense(library.group);
  addComponent({
    type: "library",
    "bom-ref": purl,
    group: library.group,
    name: library.name,
    version,
    scope: testOnlyAlias(library.alias) ? "excluded" : "required",
    purl,
    ...(license ? { licenses: [{ license: { id: license } }] } : {}),
  });
}

if (unresolvedVersions > 0) {
  warn(`${unresolvedVersions} npm components have no locked version; the SBOM keeps their purl without a version`);
}
if (bomManagedLibraries > 0) {
  note(`${bomManagedLibraries} Compose BOM managed libraries carry no explicit version; the BOM component pins them`);
}

const sortedComponents = [...components.values()].sort((a, b) => (a.purl < b.purl ? -1 : a.purl > b.purl ? 1 : 0));

const appVersion =
  read("android/app/build.gradle.kts").match(/versionName\s*=\s*"([^"]+)"/)?.[1] ?? "0.0.0";
const bom = {
  $schema: "http://cyclonedx.org/schema/bom-1.5.schema.json",
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  version: 1,
  metadata: {
    component: {
      type: "application",
      "bom-ref": `pkg:generic/clopsie@${appVersion}`,
      name: "clopsie",
      version: appVersion,
      licenses: [{ license: { id: "Apache-2.0" } }],
      purl: `pkg:generic/clopsie@${appVersion}`,
    },
    tools: [{ vendor: "Clopsie", name: "release-readiness", version: "1.0.0" }],
  },
  components: sortedComponents,
};

const sbomText = `${JSON.stringify(bom, null, 2)}\n`;
if (`${JSON.stringify(JSON.parse(sbomText), null, 2)}\n` !== sbomText) {
  bad("SBOM serialization is not stable across a JSON round trip");
}
const purls = sortedComponents.map((component) => component.purl);
if (purls.some((purl, index) => index > 0 && purl < purls[index - 1])) {
  bad("SBOM components are not sorted by purl");
}
if (new Set(purls).size !== purls.length) bad("SBOM contains duplicate components");
if (sortedComponents.some((component) => !component.name || !component.scope)) {
  bad("SBOM components must all carry a name and scope");
}

const sbomPath = "release/sbom.cdx.json";
mkdirSync(join(root, "release"), { recursive: true });
const previousSbom = has(sbomPath) ? read(sbomPath) : null;
if (previousSbom !== sbomText) writeFileSync(join(root, sbomPath), sbomText);
const digest = createHash("sha256").update(sbomText).digest("hex");
ok(
  `${sbomPath}: ${sortedComponents.length} components, sha256 ${digest.slice(0, 16)}..., ` +
    `${previousSbom === null ? "created" : previousSbom === sbomText ? "unchanged" : "updated"}`,
);
ok(`SBOM is deterministic (no timestamps or random ids; CycloneDX ${bom.specVersion}, serialNumber omitted)`);
note(`${sbomPath} is under the gitignored release/ folder; attach it to the release, do not commit it`);

// ---------------------------------------------------------------------------
// 6. Build doc against workflow artifacts
// ---------------------------------------------------------------------------
heading("6. Build doc against workflow artifacts");

const buildAppsRel = `${workflowDir}/build-apps.yml`;
if (!has(buildAppsRel)) {
  bad(`missing ${buildAppsRel}; artifact names cannot be compared`);
} else {
  const buildApps = read(buildAppsRel);
  const doc = read(buildDoc);
  const artifactNames = new Set();
  for (const match of buildApps.matchAll(/dist\/([A-Za-z0-9._-]+\.(?:apk|zip))/g)) artifactNames.add(match[1]);
  for (const match of buildApps.matchAll(/--outfile\s+release\/([A-Za-z0-9._-]+\.exe)/g)) artifactNames.add(match[1]);

  if (artifactNames.size === 0) bad(`${buildAppsRel} does not name any uploaded artifact`);
  for (const name of [...artifactNames].sort()) {
    if (doc.includes(name)) ok(`${name} is named in ${buildDoc}`);
    else bad(`${name} is uploaded by ${buildAppsRel} but missing from ${buildDoc}`);
  }

  if (/(sha-?256|checksum)/i.test(doc)) ok(`${buildDoc} documents SHA-256 checksum verification`);
  else bad(`${buildDoc} does not document SHA-256 checksum verification`);
  if (/(sha256sum|\.sha256|SHA256SUMS)/.test(buildApps)) ok(`${buildAppsRel} produces SHA-256 checksum files`);
  else bad(`${buildAppsRel} does not produce SHA-256 checksum files`);
  if (!doc.includes("SHA256SUMS") && buildApps.includes("SHA256SUMS")) {
    warn(`${buildAppsRel} publishes SHA256SUMS; ${buildDoc} does not name it (docs/release-checklist.md covers it)`);
  }

  const appVersionName =
    read("android/app/build.gradle.kts").match(/versionName\s*=\s*"([^"]+)"/)?.[1] ?? null;
  const cliVersion = read("packages/cli-foss/src/help.ts").match(/VERSION\s*=\s*"([^"]+)"/)?.[1] ?? null;
  const apkName = [...artifactNames].find((name) => name.endsWith(".apk")) ?? null;
  if (appVersionName && apkName && apkName.includes(`-${appVersionName}-`)) {
    ok(`APK name carries the app version (${appVersionName})`);
  } else {
    bad(`APK artifact name ${apkName ?? "(none)"} does not carry android versionName ${appVersionName ?? "(unreadable)"}`);
  }
  if (appVersionName && cliVersion && appVersionName === cliVersion) {
    ok(`Android and Windows CLI versions align (${appVersionName})`);
  } else {
    bad(`Android versionName ${appVersionName ?? "(unreadable)"} and CLI VERSION ${cliVersion ?? "(unreadable)"} differ`);
  }
  if (cliVersion && buildApps.includes(`"${cliVersion}"`)) {
    ok(`CI smoke test expects the CLI version ${cliVersion}`);
  } else {
    bad(`${buildAppsRel} smoke test does not assert CLI version ${cliVersion ?? "(unreadable)"}`);
  }
  if (/clopsie-v/.test(buildApps) && /clopsie-v/.test(doc)) ok("release tag pattern clopsie-v* is documented");
  else bad(`release tag pattern clopsie-v* is not documented in ${buildDoc} or ${buildAppsRel}`);
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log("\nSummary");
if (warnings.length > 0) {
  console.log(`  WARN  ${warnings.length}`);
  for (const warning of warnings) console.log(`        - ${warning}`);
}
if (failures.length > 0) {
  console.log(`  FAIL  ${failures.length}`);
  for (const failure of failures) console.log(`        - ${failure}`);
}
console.log(`\nrelease readiness: ${failures.length === 0 ? "PASS" : "FAIL"}`);
process.exit(failures.length === 0 ? 0 : 1);