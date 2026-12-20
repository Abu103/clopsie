package org.clopsie.app.bridge.broker

import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.attribute.BasicFileAttributes
import org.clopsie.app.bridge.TarScanResult

data class WalkEntry(
    val relativePath: String,
    val isDirectory: Boolean,
    val size: Long,
    val uid: Int? = null,
    val gid: Int? = null,
    val mode: Int = 0,
)

data class StagingVerifyResult(
    val ok: Boolean,
    val reason: String? = null,
    val entries: List<WalkEntry> = emptyList(),
    val fileBytes: Long = 0L,
)

/**
 * Authoritative post-extraction lstat walk (C10). Rejects links, devices,
 * FIFOs and paths outside <package>/ and compares the extracted tree against
 * the TarGuard scan result byte-for-byte and entry-for-entry.
 */
object StagingVerifier {
    fun verifyTree(
        extractDir: Path,
        packageName: String,
        expected: TarScanResult? = null,
    ): StagingVerifyResult {
        val pkgDir = extractDir.resolve(packageName)
        if (!Files.exists(pkgDir, LinkOption.NOFOLLOW_LINKS)) {
            return StagingVerifyResult(false, "Staged package directory is missing.")
        }
        val collected = ArrayList<WalkEntry>()
        var totalBytes = 0L
        val rootReal = try {
            extractDir.toAbsolutePath().normalize()
        } catch (_: Exception) {
            return StagingVerifyResult(false, "Invalid staging path.")
        }
        fun walk(dir: Path, depth: Int): StagingVerifyResult? {
            if (depth > 128) return StagingVerifyResult(false, "Staging tree is too deep.")
            val attrs = try {
                Files.readAttributes(dir, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            } catch (error: IOException) {
                return StagingVerifyResult(false, "Could not stat staged path: ${error.message}")
            }
            if (attrs.isSymbolicLink) return StagingVerifyResult(false, "Staging contains a symlink.")
            if (!attrs.isDirectory && !attrs.isRegularFile) {
                return StagingVerifyResult(false, "Staging contains a special file.")
            }
            val normalized = dir.toAbsolutePath().normalize()
            if (!normalized.startsWith(rootReal)) {
                return StagingVerifyResult(false, "Staged path escapes the staging directory.")
            }
            val relative = rootReal.relativize(normalized).toString().replace('\\', '/')
            if (relative.isEmpty() || relative.split('/').any { it.isEmpty() || it == "." || it == ".." }) {
                return StagingVerifyResult(false, "Invalid staged path.")
            }
            if (relative != packageName && !relative.startsWith("$packageName/")) {
                return StagingVerifyResult(false, "Staged path is outside $packageName/.")
            }
            val uid = unixAttribute(dir, "unix:uid")
            val gid = unixAttribute(dir, "unix:gid")
            val mode = unixAttribute(dir, "unix:mode") ?: 0
            if (attrs.isDirectory) {
                collected.add(WalkEntry(relative, true, 0L, uid, gid, mode))
                val children = try {
                    Files.newDirectoryStream(dir).use { stream -> stream.toList() }
                } catch (error: IOException) {
                    return StagingVerifyResult(false, "Could not list staged directory: ${error.message}")
                }
                for (child in children) {
                    walk(child, depth + 1)?.let { return it }
                }
            } else {
                val size = attrs.size()
                if (size < 0) return StagingVerifyResult(false, "Negative staged file size.")
                totalBytes += size
                collected.add(WalkEntry(relative, false, size, uid, gid, mode))
            }
            return null
        }
        walk(pkgDir, 0)?.let { return it }
        if (expected != null) {
            val expectedPaths = expected.entries.associateBy { it.path }
            if (collected.size != expectedPaths.size) {
                return StagingVerifyResult(
                    false,
                    "Staging entry count ${collected.size} does not match archive scan ${expectedPaths.size}.",
                    collected,
                    totalBytes,
                )
            }
            for (entry in collected) {
                val scanned = expectedPaths[entry.relativePath]
                    ?: return StagingVerifyResult(
                        false,
                        "Unexpected staged entry ${entry.relativePath}.",
                        collected,
                        totalBytes,
                    )
                if (scanned.isDirectory != entry.isDirectory) {
                    return StagingVerifyResult(
                        false,
                        "Staged entry type mismatch for ${entry.relativePath}.",
                        collected,
                        totalBytes,
                    )
                }
                if (!entry.isDirectory && scanned.size != entry.size) {
                    return StagingVerifyResult(
                        false,
                        "Staged file size mismatch for ${entry.relativePath}.",
                        collected,
                        totalBytes,
                    )
                }
            }
            if (totalBytes != expected.fileBytes) {
                return StagingVerifyResult(
                    false,
                    "Staged bytes $totalBytes do not match scanned bytes ${expected.fileBytes}.",
                    collected,
                    totalBytes,
                )
            }
        }
        return StagingVerifyResult(true, null, collected, totalBytes)
    }

    /**
     * Owner-only mode for a staged entry: directories stay traversable, files
     * keep at most an owner execute bit. Archive modes can never loosen this.
     */
    fun normalizedMode(isDirectory: Boolean, archiveMode: Int): Int = when {
        isDirectory -> 0x1C0 // 0700
        archiveMode and 0x40 != 0 -> 0x1C0 // owner execute preserved
        else -> 0x180 // 0600
    }

    /** True when [mode] grants owner rw (and x for directories) and nothing to group/other. */
    fun isOwnerOnly(mode: Int, isDirectory: Boolean): Boolean {
        val permissions = mode and 0x1FF
        if (permissions and 0x3F != 0) return false
        if (permissions and 0x180 != 0x180) return false
        return !isDirectory || permissions and 0x40 != 0
    }

    /** Re-walks the staged tree and fails if any entry is not owner-only. */
    fun verifyOwnerOnly(extractDir: Path, packageName: String): StagingVerifyResult {
        val tree = verifyTree(extractDir, packageName, expected = null)
        if (!tree.ok) return tree
        for (entry in tree.entries) {
            if (!isOwnerOnly(entry.mode, entry.isDirectory)) {
                return StagingVerifyResult(
                    false,
                    "Staged entry ${entry.relativePath} is not owner-only.",
                    tree.entries,
                    tree.fileBytes,
                )
            }
        }
        return tree
    }

    private fun unixAttribute(path: Path, name: String): Int? = try {
        (Files.getAttribute(path, name, LinkOption.NOFOLLOW_LINKS) as? Number)?.toInt()
    } catch (_: Exception) {
        null
    }
}
