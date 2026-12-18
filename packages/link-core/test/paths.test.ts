import { readFileSync } from "node:fs";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  commitPartFile,
  conflictCandidateName,
  ensureDirectoryWithin,
  resolvePathWithin,
  sanitizeFileName,
  validateBundleMemberName,
  writeFileAtomic,
  PathValidationError,
} from "../src/index.js";
import { makeTempDir, removeDir } from "./helpers.js";

const fixture = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "fixtures", "conformance", "paths.json"),
    "utf8",
  ),
) as {
  sanitizeFileName: { input: string; expected: string }[];
  bundleMemberValid: { input: string; expected: string }[];
  bundleMemberInvalid: string[];
  conflictCandidateNames: { input: string; index: number; expected: string }[];
};

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeDir(dir);
});

describe("path safety", () => {
  it("sanitizes untrusted offer names to one safe component", () => {
    for (const entry of fixture.sanitizeFileName) {
      expect(sanitizeFileName(entry.input)).toBe(entry.expected);
    }
  });

  it("validates bundle member relative paths and rejects traversal", () => {
    for (const entry of fixture.bundleMemberValid) {
      expect(validateBundleMemberName(entry.input)).toBe(entry.expected);
    }
    for (const input of fixture.bundleMemberInvalid) {
      expect(() => validateBundleMemberName(input)).toThrow(PathValidationError);
    }
  });

  it("computes deterministic conflict-safe names", () => {
    for (const entry of fixture.conflictCandidateNames) {
      expect(conflictCandidateName(entry.input, entry.index)).toBe(entry.expected);
    }
  });

  it("resolves paths inside the destination and rejects escapes", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const nested = await ensureDirectoryWithin(dir, "bundle/sub");
    expect(await resolvePathWithin(nested, "file.txt")).toBe(join(nested, "file.txt"));
    await expect(resolvePathWithin(dir, "../outside.txt")).rejects.toThrow(PathValidationError);
    await expect(resolvePathWithin(dir, "/etc/passwd")).rejects.toThrow(PathValidationError);
    await expect(ensureDirectoryWithin(dir, "../escape")).rejects.toThrow(PathValidationError);
  });

  it("commits .part files atomically without overwriting existing files", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    await writeFile(join(dir, "report.txt"), "existing", "utf8");
    const partOne = join(dir, ".clopsie-one.part");
    await writeFile(partOne, "first new", "utf8");
    const committedOne = await commitPartFile(partOne, dir, "report.txt");
    expect(committedOne).toBe(join(dir, "report (2).txt"));
    expect(await readFile(join(dir, "report.txt"), "utf8")).toBe("existing");
    expect(await readFile(committedOne, "utf8")).toBe("first new");
    await expect(lstat(partOne)).rejects.toMatchObject({ code: "ENOENT" });

    const partTwo = join(dir, ".clopsie-two.part");
    await writeFile(partTwo, "second new", "utf8");
    const committedTwo = await commitPartFile(partTwo, dir, "report.txt");
    expect(committedTwo).toBe(join(dir, "report (3).txt"));
    expect(await readFile(join(dir, "report.txt"), "utf8")).toBe("existing");
  });

  it("writes state atomically and leaves no temp files behind", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const target = join(dir, "state", "peers.json");
    await writeFileAtomic(target, "one");
    await writeFileAtomic(target, "two");
    expect(await readFile(target, "utf8")).toBe("two");
    const entries = await readdir(join(dir, "state"));
    expect(entries).toEqual(["peers.json"]);
  });
});
