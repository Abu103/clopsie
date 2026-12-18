/** Safe temp/atomic file helpers for state, identity, and peer stores. */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { LinkError } from "./errors.js";

export async function ensurePrivateDir(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await chmod(directory, 0o700);
  } catch {
    // Windows and some filesystems do not support POSIX directory modes.
  }
}

/**
 * Write a file by creating a same-directory temp file, fsyncing, and renaming.
 * The temp file is created with exclusive flags and mode 0600 by default.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  options: { mode?: number } = {},
): Promise<void> {
  const directory = dirname(filePath);
  await ensurePrivateDir(directory);
  const tempPath = join(
    directory,
    `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const mode = options.mode ?? 0o600;
  let handle;
  try {
    handle = await open(tempPath, "wx", mode);
  } catch (error) {
    throw new LinkError("state_write_failed", `could not create temp file in ${directory}`, { cause: error });
  }
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw new LinkError("state_write_failed", `could not write temp file for ${filePath}`, { cause: error });
  }
  await handle.close().catch(() => {});
  try {
    await chmod(tempPath, mode).catch(() => {});
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw new LinkError("state_write_failed", `could not atomically replace ${filePath}`, { cause: error });
  }
}

export async function removeFileIfExists(filePath: string): Promise<boolean> {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
