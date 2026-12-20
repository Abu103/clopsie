package org.clopsie.app.bridge

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.nio.file.Files
import java.nio.file.LinkOption
import java.util.zip.GZIPOutputStream
import org.clopsie.app.bridge.commands.BackupIncludeList
import org.clopsie.app.bridge.commands.CommandBuilders
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Round trip: the include list built for a backup, archived the way tar runs
 * it (`--no-recursion`), must pass TarGuard at restore time.
 */
class BackupIncludeListTest {
    private val pkg = "com.example.app"

    private fun tempRoot(): File =
        Files.createTempDirectory("backup-list").toFile().also { it.deleteOnExit() }

    private fun write(file: File, text: String = "x") {
        file.parentFile?.mkdirs()
        file.writeText(text)
    }

    private data class Tree(val base: File, val pkgDir: File, val symlinkCreated: Boolean)

    private fun sampleTree(): Tree {
        val base = tempRoot()
        val pkgDir = File(base, pkg).apply { mkdirs() }
        write(File(pkgDir, "top.txt"))
        write(File(pkgDir, "files/a.txt"))
        write(File(pkgDir, "files/sub/b.txt"))
        write(File(pkgDir, "databases/db"))
        write(File(pkgDir, "cache/big.bin"))
        write(File(pkgDir, "code_cache/x"))
        write(File(pkgDir, "lib/x.so"))
        val link = File(pkgDir, "files/link")
        val symlinkCreated = try {
            Files.createSymbolicLink(link.toPath(), File(pkgDir, "files/a.txt").toPath())
            true
        } catch (_: Exception) {
            false
        }
        return Tree(base, pkgDir, symlinkCreated)
    }

    @Test
    fun collectExcludesCacheLibAndSymlinks() {
        val tree = sampleTree()
        val collected = BackupIncludeList.collect(tree.pkgDir, pkg, tree.base)
        val entries = collected.entries
        assertTrue(entries.contains("$pkg/files"))
        assertTrue(entries.contains("$pkg/files/a.txt"))
        assertTrue(entries.contains("$pkg/files/sub/b.txt"))
        assertTrue(entries.contains("$pkg/databases/db"))
        assertTrue(entries.contains("$pkg/top.txt"))
        assertFalse(entries.any { it.startsWith("$pkg/cache") || it.startsWith("$pkg/code_cache") || it.startsWith("$pkg/lib") })
        if (tree.symlinkCreated) assertFalse(entries.contains("$pkg/files/link"))
        assertEquals(4, collected.fileCount)
        assertTrue(entries.indexOf("$pkg/files") < entries.indexOf("$pkg/files/a.txt"))
    }

    @Test
    fun archiveFromIncludeListPassesTarGuard() {
        val tree = sampleTree()
        val collected = BackupIncludeList.collect(tree.pkgDir, pkg, tree.base)
        val entries = listOf(pkg) + collected.entries
        val archive = archiveOf(tree.base, entries, recursive = false)
        val scan = TarGuard.scanGzip(ByteArrayInputStream(archive), TarPolicy(pkg))
        assertEquals(4, scan.fileCount)
        assertTrue(scan.entries.any { it.path == "$pkg/files/a.txt" })
    }

    @Test
    fun recursiveTarFromTheSameListIsRejectedByTarGuard() {
        val tree = sampleTree()
        val entries = listOf(pkg) + BackupIncludeList.collect(tree.pkgDir, pkg, tree.base).entries
        val archive = archiveOf(tree.base, entries, recursive = true)
        assertThrows(TarGuardException::class.java) {
            TarGuard.scanGzip(ByteArrayInputStream(archive), TarPolicy(pkg))
        }
    }

    @Test
    fun recursingFromPackageRootWouldArchiveExcludedTrees() {
        val tree = sampleTree()
        val archive = archiveOf(tree.base, listOf(pkg), recursive = true)
        val sawExcluded = try {
            val scan = TarGuard.scanGzip(ByteArrayInputStream(archive), TarPolicy(pkg))
            scan.entries.any { it.path.startsWith("$pkg/cache") || it.path.startsWith("$pkg/lib") }
        } catch (_: TarGuardException) {
            // The lib/cache symlink is rejected outright, which is the same bug.
            true
        }
        assertTrue(sawExcluded)
    }

    @Test
    fun collectStopsAtTheEntryLimit() {
        val tree = sampleTree()
        assertThrows(BackupIncludeList.TooManyEntries::class.java) {
            BackupIncludeList.collect(tree.pkgDir, pkg, tree.base, maxEntries = 2)
        }
    }

    @Test
    fun collectHandlesDeepTreesWithoutRecursion() {
        val base = File("/virtual")
        val root = File(base, pkg)
        val depth = 2000
        val listChildren: (File) -> List<File> = { dir ->
            val level = dir.path.count { it == '/' || it == '\\' }
            when {
                dir.name == "leaf" -> emptyList()
                level > depth -> listOf(File(dir, "leaf"))
                else -> listOf(File(dir, "d"))
            }
        }
        val kindOf: (File) -> BackupIncludeList.WalkEntryKind = { file ->
            if (file.name == "leaf") {
                BackupIncludeList.WalkEntryKind.REGULAR_FILE
            } else {
                BackupIncludeList.WalkEntryKind.DIRECTORY
            }
        }
        val collected = BackupIncludeList.walkEntries(root, pkg, base, 10_000, listChildren, kindOf)
        assertEquals(1, collected.fileCount)
        assertTrue(collected.entries.size >= depth)
        assertTrue(collected.entries.last().endsWith("/leaf"))
    }

    @Test
    fun tarCreateCommandPreventsDirectoryRecursion() {
        val list = "/data/local/tmp/clopsie-test/include.list"
        val argv = CommandBuilders.tarCreateGzip("/data/user/0", list)
        assertTrue(argv.contains("--no-recursion"))
        assertTrue(argv.contains("--null"))
        val toFile = CommandBuilders.tarCreateGzipToFile(
            "/data/user/0",
            list,
            "/data/local/tmp/clopsie-test/rollback.tar.gz",
        )
        assertTrue(toFile.contains("--no-recursion"))
    }

    // ------------------------------------------------------------------
    // Minimal tar writer with the same rules as tar: a listed directory is
    // archived itself, and its children only when recursion is enabled.
    // ------------------------------------------------------------------

    private fun archiveOf(base: File, entries: List<String>, recursive: Boolean): ByteArray {
        val raw = ByteArrayOutputStream()
        GZIPOutputStream(raw).use { gz ->
            fun writePath(relative: String) {
                val file = File(base, relative)
                val path = file.toPath()
                if (!Files.exists(path, LinkOption.NOFOLLOW_LINKS)) return
                when {
                    Files.isSymbolicLink(path) -> {
                        val target = Files.readSymbolicLink(path).toString()
                        writeEntry(gz, tarHeader(relative, 0L, '2', target), ByteArray(0))
                    }
                    file.isDirectory -> {
                        writeEntry(gz, tarHeader(relative, 0L, '5', ""), ByteArray(0))
                        if (recursive) {
                            file.listFiles()?.sortedBy { it.name }?.forEach { child ->
                                writePath(child.relativeTo(base).path.replace('\\', '/'))
                            }
                        }
                    }
                    else -> {
                        val bytes = file.readBytes()
                        writeEntry(gz, tarHeader(relative, bytes.size.toLong(), '0', ""), bytes)
                    }
                }
            }
            for (entry in entries) writePath(entry)
            gz.write(ByteArray(1024))
        }
        return raw.toByteArray()
    }

    private fun writeEntry(out: OutputStream, header: ByteArray, content: ByteArray) {
        out.write(header)
        if (content.isNotEmpty()) {
            out.write(content)
            val pad = (512 - content.size % 512) % 512
            if (pad > 0) out.write(ByteArray(pad))
        }
    }

    private fun tarHeader(name: String, size: Long, type: Char, linkTarget: String): ByteArray {
        val header = ByteArray(512)
        fun put(offset: Int, length: Int, text: String) {
            val bytes = text.toByteArray(Charsets.UTF_8)
            require(bytes.size <= length) { "tar field too long: $text" }
            System.arraycopy(bytes, 0, header, offset, bytes.size)
        }
        fun octal(offset: Int, length: Int, value: Long) {
            put(offset, length, java.lang.Long.toOctalString(value).padStart(length - 1, '0') + "\u0000")
        }
        put(0, 100, name)
        octal(100, 8, 0x1ED)
        octal(108, 8, 0)
        octal(116, 8, 0)
        octal(124, 12, size)
        octal(136, 12, 0)
        header[156] = type.code.toByte()
        if (linkTarget.isNotEmpty()) put(157, 100, linkTarget)
        put(257, 6, "ustar")
        header[263] = '0'.code.toByte()
        header[264] = '0'.code.toByte()
        for (i in 148 until 156) header[i] = 0x20
        var sum = 0L
        for (b in header) sum += (b.toInt() and 0xFF)
        put(148, 8, java.lang.Long.toOctalString(sum).padStart(6, '0') + "\u0000 ")
        return header
    }
}
