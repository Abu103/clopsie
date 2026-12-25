package org.clopsie.app.core

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

/**
 * Atomic UTF-8 file writes with a last-good `.bak` copy and recovery.
 *
 * Writes go to a same-directory temp file, sync to disk, then rename over the
 * target. The previous target is rotated to `<name>.bak` only after the new
 * temp file is complete. A torn or corrupt primary falls back to the backup
 * and is repaired from it, so a crash never turns a store into an empty list.
 */
object AtomicFiles {
    private const val BACKUP_SUFFIX = ".bak"

    fun backupFileFor(file: File): File {
        val absolute = file.absoluteFile
        val parent = absolute.parentFile ?: File(".")
        return File(parent, absolute.name + BACKUP_SUFFIX)
    }

    fun writeAtomic(file: File, content: String, keepBackup: Boolean = true) {
        val target = file.absoluteFile
        val parent = target.parentFile ?: throw IOException("No parent directory for ${target.path}")
        if (!parent.exists() && !parent.mkdirs() && !parent.isDirectory) {
            throw IOException("Could not create directory ${parent.path}")
        }
        val temp = File(parent, ".${target.name}.${UUID.randomUUID()}.tmp")
        val backupTemp = File(parent, ".${target.name}.${UUID.randomUUID()}.bak.tmp")
        try {
            writeSynced(temp, content)
            if (keepBackup && target.isFile) {
                Files.copy(target.toPath(), backupTemp.toPath(), StandardCopyOption.REPLACE_EXISTING)
                moveReplacing(backupTemp, backupFileFor(target))
            }
            moveReplacing(temp, target)
        } finally {
            try {
                temp.delete()
            } catch (_: Exception) {
                // best effort cleanup
            }
            try {
                backupTemp.delete()
            } catch (_: Exception) {
                // best effort cleanup
            }
        }
    }

    /**
     * Parse the primary file; when it is missing or corrupt, parse the `.bak`
     * copy and repair the primary from it. Returns null when both are unusable.
     */
    fun <T> readWithBackup(file: File, parse: (String) -> T): T? {
        val target = file.absoluteFile
        val backup = backupFileFor(target)
        parseText(readTextOrNull(target), parse)?.let { return it }
        val recoveredText = readTextOrNull(backup) ?: return null
        val recovered = parseText(recoveredText, parse) ?: return null
        try {
            replaceWithText(target, recoveredText)
        } catch (_: Exception) {
            // Recovery of the primary is best effort; the parsed value is still valid.
        }
        return recovered
    }

    private fun <T> parseText(text: String?, parse: (String) -> T): T? {
        if (text == null) return null
        return try {
            parse(text)
        } catch (_: Exception) {
            null
        }
    }

    private fun readTextOrNull(file: File): String? = try {
        if (file.isFile) file.readText(Charsets.UTF_8) else null
    } catch (_: Exception) {
        null
    }

    private fun writeSynced(file: File, content: String) {
        FileOutputStream(file).use { out ->
            out.write(content.toByteArray(Charsets.UTF_8))
            out.flush()
            out.fd.sync()
        }
    }

    private fun replaceWithText(target: File, content: String) {
        val parent = target.parentFile ?: throw IOException("No parent directory for ${target.path}")
        if (!parent.exists() && !parent.mkdirs() && !parent.isDirectory) {
            throw IOException("Could not create directory ${parent.path}")
        }
        val temp = File(parent, ".${target.name}.${UUID.randomUUID()}.restore")
        try {
            writeSynced(temp, content)
            moveReplacing(temp, target)
        } finally {
            try {
                temp.delete()
            } catch (_: Exception) {
                // best effort cleanup
            }
        }
    }

    private fun moveReplacing(source: File, target: File) {
        try {
            Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(source.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    }
}
