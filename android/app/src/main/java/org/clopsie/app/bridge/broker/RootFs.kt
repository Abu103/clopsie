package org.clopsie.app.bridge.broker

import android.system.Os
import android.system.OsConstants
import android.system.StructStat
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import org.clopsie.app.bridge.commands.CommandBuilders

data class RootEntry(
    val path: String,
    val isDirectory: Boolean,
    val isRegular: Boolean,
    val isSymlink: Boolean,
    val uid: Int,
    val gid: Int,
    val mode: Int,
    val size: Long,
)

data class PreservedEntry(
    val name: String,
    val uid: Int,
    val gid: Int,
    val mode: Int,
    val context: String?,
    val symlinkTarget: String?,
)

/**
 * Root-side filesystem primitives. Used only inside the broker process.
 */
class RootFs(private val executor: CommandExecutor) {
    fun lstat(path: String): RootEntry? = try {
        val stat: StructStat = Os.lstat(path)
        val type = stat.st_mode and OsConstants.S_IFMT
        RootEntry(
            path = path,
            isDirectory = type == OsConstants.S_IFDIR,
            isRegular = type == OsConstants.S_IFREG,
            isSymlink = type == OsConstants.S_IFLNK,
            uid = stat.st_uid,
            gid = stat.st_gid,
            mode = stat.st_mode and 0xFFF,
            size = stat.st_size,
        )
    } catch (_: Exception) {
        null
    }

    fun exists(path: String): Boolean = lstat(path) != null

    fun readlink(path: String): String? = try {
        Os.readlink(path)
    } catch (_: Exception) {
        null
    }

    fun list(path: String): List<String> {
        val file = File(path)
        return try {
            file.list()?.toList() ?: emptyList()
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun mkdirs700(path: String): Boolean {
        val ok = try {
            Files.createDirectories(File(path).toPath())
            true
        } catch (_: Exception) {
            File(path).isDirectory
        }
        if (!ok) return false
        return run(CommandBuilders.chmodRecursive("700", path)).isSuccess
    }

    fun writeFileSynced(file: File, bytes: ByteArray, mode700: Boolean = true): Boolean = try {
        file.parentFile?.mkdirs()
        FileOutputStream(file).use { out ->
            out.write(bytes)
            out.flush()
            out.fd.sync()
        }
        if (mode700) run(CommandBuilders.chmodRecursive("600", file.absolutePath)).isSuccess else true
    } catch (_: Exception) {
        false
    }

    fun moveNoClobber(source: File, target: File): Boolean {
        if (!source.exists()) return false
        if (target.exists()) return false
        target.parentFile?.mkdirs()
        return try {
            Files.move(source.toPath(), target.toPath())
            true
        } catch (_: Exception) {
            false
        }
    }

    fun deleteRecursively(path: String) {
        try {
            val root = File(path)
            deleteFileTree(root)
        } catch (_: Exception) {
            run(CommandBuilders.rmRecursiveTemp(path))
        }
    }

    private fun deleteFileTree(file: File) {
        try {
            if (java.nio.file.Files.isSymbolicLink(file.toPath())) {
                file.delete()
                return
            }
            if (file.isDirectory) {
                file.listFiles()?.forEach { child -> deleteFileTree(child) }
            }
            file.delete()
        } catch (_: Exception) {
            // best effort
        }
    }

    fun context(path: String): String? {
        val result = run(CommandBuilders.lsContext(path))
        if (!result.isSuccess) return null
        return org.clopsie.app.bridge.commands.ContextParser.parse(result.stdoutText())
    }

    fun run(argv: List<String>, timeoutMs: Long = 20_000): ExecResult =
        executor.execute(argv, timeoutMs, outputCapBytes = 64 * 1024)

    fun chownRecursive(path: String, uid: Int, gid: Int): Boolean =
        run(CommandBuilders.chownRecursive(uid, gid, path), 60_000).isSuccess

    fun chown(path: String, uid: Int, gid: Int): Boolean =
        run(CommandBuilders.chown(uid, gid, path)).isSuccess

    fun chmod(path: String, mode: String, recursive: Boolean = false): Boolean {
        CommandBuilders.requireSafePath(path)
        return if (recursive) {
            run(CommandBuilders.chmodRecursive(mode, path)).isSuccess
        } else {
            require(Regex("^[0-7]{3,4}$").matches(mode))
            run(listOf(CommandBuilders.BIN_CHMOD, mode, path)).isSuccess
        }
    }

    fun chcon(context: String, path: String, recursive: Boolean = false, timeoutMs: Long = 20_000): Boolean =
        run(CommandBuilders.chcon(context, path, recursive), timeoutMs).isSuccess

    /**
     * Clamps every entry under [path] to owner-only modes after extraction:
     * directories 0700, files 0600 (0700 when the archive marked them
     * executable). Archive-chosen modes can never loosen the staging tree.
     * Fails closed on links, special files, or any chmod error.
     */
    fun normalizeStagingModes(path: String): Boolean {
        val root = lstat(path) ?: return false
        return normalizeStagingEntry(path, root, depth = 0)
    }

    private fun normalizeStagingEntry(path: String, entry: RootEntry, depth: Int): Boolean {
        if (depth > 128) return false
        if (!entry.isDirectory && !entry.isRegular) return false
        val mode = StagingVerifier.normalizedMode(entry.isDirectory, entry.mode)
        try {
            Os.chmod(path, mode)
        } catch (_: Exception) {
            return false
        }
        if (!entry.isDirectory) return true
        for (child in list(path)) {
            val childPath = "$path/$child"
            val childEntry = lstat(childPath) ?: return false
            if (!normalizeStagingEntry(childPath, childEntry, depth + 1)) return false
        }
        return true
    }

    fun freeBytes(path: String): Long? {
        val result = run(CommandBuilders.dfDataKilobytes())
        if (!result.isSuccess) return null
        val lines = result.stdoutText().lines().map { it.trim() }.filter { it.isNotEmpty() }
        if (lines.size < 2) return null
        val header = lines[0]
        val cols = header.split(Regex("\\s+"))
        val availIndex = cols.indexOfFirst { it.equals("Available", ignoreCase = true) || it == "Avail" }
            .takeIf { it >= 0 } ?: 3
        for (line in lines.drop(1)) {
            val parts = line.split(Regex("\\s+"))
            if (parts.size <= availIndex) continue
            val kb = parts[availIndex].toLongOrNull() ?: continue
            return kb * 1024L
        }
        return null
    }

    /** Reads all lines of CapEff and raw settings from /proc. */
    fun readProcFile(path: String, maxBytes: Int = 64 * 1024): String? = try {
        val file = File(path)
        if (!file.isFile) null else {
            val bytes = file.readBytes()
            if (bytes.size > maxBytes) String(bytes, 0, maxBytes, Charsets.UTF_8)
            else String(bytes, Charsets.UTF_8)
        }
    } catch (_: Exception) {
        null
    }
}
