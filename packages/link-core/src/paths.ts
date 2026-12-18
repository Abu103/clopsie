/** Path sanitization, traversal protection, conflict-safe naming, and atomic commit. */

import { constants as fsConstants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PathValidationError } from "./errors.js";

const RESERVED_WINDOWS_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const MAX_FILE_NAME_LENGTH = 180;
const MAX_BUNDLE_SEGMENTS = 16;
const MAX_BUNDLE_PATH_LENGTH = 1024;

function truncateName(name: string): string {
  if (name.length <= MAX_FILE_NAME_LENGTH) return name;
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  const allowedStem = Math.max(1, MAX_FILE_NAME_LENGTH - extension.length);
  return `${stem.slice(0, allowedStem)}${extension}`;
}

/**
 * Sanitize an untrusted offer name to a single safe path component.
 * Traversal components are dropped by taking the last segment; Windows
 * reserved device names and control/reserved characters are handled.
 */
export function sanitizeFileName(raw: string): string {
  let name = String(raw ?? "");
  name = name.replace(/\\/g, "/");
  const lastSlash = name.lastIndexOf("/");
  if (lastSlash >= 0) name = name.slice(lastSlash + 1);
  // Remove NUL and control characters, replace Windows-reserved characters.
  name = name.replace(/[\u0000-\u001f\u007f]/g, "");
  name = name.replace(/[<>:"|?*]/g, "_");
  name = name.trim();
  name = name.replace(/[. ]+$/g, "");
  if (name.length === 0 || name === "." || name === "..") return "file";
  name = truncateName(name);
  const stem = name.split(".")[0] ?? name;
  if (RESERVED_WINDOWS_NAMES.has(stem.toUpperCase())) name = `_${name}`;
  name = name.replace(/[. ]+$/g, "");
  return name.length === 0 ? "file" : name;
}

/**
 * Validate and normalize a bundle member relative path. Bundle paths must be
 * relative, must not contain "." or ".." segments, and each segment is
 * sanitized as a single component. Returns a forward-slash relative path.
 */
export function validateBundleMemberName(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new PathValidationError("bundle member name must be a non-empty string");
  }
  if (raw.length > MAX_BUNDLE_PATH_LENGTH) {
    throw new PathValidationError("bundle member name is too long");
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new PathValidationError("bundle member name contains control characters");
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) {
    throw new PathValidationError("bundle member name must be relative");
  }
  const segments = raw.split(/[\\/]/);
  if (segments.length > MAX_BUNDLE_SEGMENTS) {
    throw new PathValidationError("bundle member path has too many segments");
  }
  const normalized: string[] = [];
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new PathValidationError("bundle member name contains an empty or traversal segment");
    }
    if (segment.length > 255) throw new PathValidationError("bundle member segment is too long");
    const safe = sanitizeFileName(segment);
    if (safe.length === 0 || safe === "." || safe === "..") {
      throw new PathValidationError("bundle member segment is not a valid file name");
    }
    normalized.push(safe);
  }
  const joined = normalized.join("/");
  if (joined.length === 0) throw new PathValidationError("bundle member name is empty after sanitization");
  return joined;
}

/**
 * Resolve a relative path under rootDir, rejecting escapes and any existing
 * symlink component. The returned path is absolute.
 */
export async function resolvePathWithin(rootDir: string, relativePath: string): Promise<string> {
  const root = resolve(rootDir);
  const candidate = resolve(root, relativePath);
  const rel = relative(root, candidate);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new PathValidationError("path escapes the destination directory");
  }
  let current = root;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new PathValidationError("destination path contains a symbolic link");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      if (error instanceof PathValidationError) throw error;
      throw error;
    }
  }
  return candidate;
}

/** Create a directory (and parents) inside rootDir, rejecting symlink escapes. */
export async function ensureDirectoryWithin(rootDir: string, relativePath: string): Promise<string> {
  const target = await resolvePathWithin(rootDir, relativePath);
  await mkdir(target, { recursive: true });
  return resolvePathWithin(rootDir, relativePath);
}

/** Deterministic conflict-safe name: "name.ext", "name (2).ext", ... */
export function conflictCandidateName(name: string, index: number): string {
  if (index <= 1) return name;
  const extension = extname(name);
  const stem = extension.length > 0 ? name.slice(0, name.length - extension.length) : name;
  return truncateName(`${stem} (${index})${extension}`);
}

/** Find the first non-existing conflict-safe path in directory. */
export async function findAvailablePath(directory: string, desiredName: string): Promise<string> {
  const safe = sanitizeFileName(desiredName);
  for (let index = 1; index <= 10_000; index += 1) {
    const candidate = join(directory, conflictCandidateName(safe, index));
    try {
      await lstat(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return candidate;
      throw error;
    }
  }
  throw new PathValidationError("could not find an available conflict-safe file name");
}

/**
 * Atomically commit a .part file into directory without overwriting an
 * existing file. Uses hard link + unlink (atomic no-replace) and falls back
 * to exclusive copy on filesystems that do not support hard links.
 */
export async function commitPartFile(partPath: string, directory: string, desiredName: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const safe = sanitizeFileName(desiredName);
  for (let index = 1; index <= 10_000; index += 1) {
    const candidate = join(directory, conflictCandidateName(safe, index));
    try {
      await link(partPath, candidate);
      await unlink(partPath).catch(() => {});
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "ENOTSUP" || code === "EXDEV") {
        try {
          await copyFile(partPath, candidate, fsConstants.COPYFILE_EXCL);
          await unlink(partPath).catch(() => {});
          return candidate;
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw copyError;
        }
      }
      throw error;
    }
  }
  throw new PathValidationError("could not find an available conflict-safe file name");
}

/** Write an exclusive state file (used by tests and helpers). */
export async function writeExclusiveFile(filePath: string, data: string | Uint8Array): Promise<void> {
  const directory = dirname(filePath);
  await mkdir(directory, { recursive: true });
  const handle = await open(filePath, "wx", 0o600);
  try {
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}

/** Rename helper kept for callers that want explicit atomic state renames. */
export async function renameAtomic(source: string, destination: string): Promise<void> {
  await rename(source, destination);
}

export function safeBaseName(filePath: string): string {
  return sanitizeFileName(basename(filePath));
}
