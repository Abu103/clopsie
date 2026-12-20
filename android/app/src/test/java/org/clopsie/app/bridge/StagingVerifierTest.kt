package org.clopsie.app.bridge

import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFileAttributeView
import java.nio.file.attribute.PosixFilePermissions
import org.clopsie.app.bridge.broker.StagingVerifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class StagingVerifierTest {
    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun normalizedModesAreOwnerOnly() {
        assertEquals(0x1C0, StagingVerifier.normalizedMode(isDirectory = true, archiveMode = 0x1FF))
        assertEquals(0x180, StagingVerifier.normalizedMode(isDirectory = false, archiveMode = 0x1B6))
        assertEquals(0x1C0, StagingVerifier.normalizedMode(isDirectory = false, archiveMode = 0x1ED))

        assertTrue(StagingVerifier.isOwnerOnly(0x1C0, isDirectory = true))
        assertTrue(StagingVerifier.isOwnerOnly(0x180, isDirectory = false))
        assertFalse(StagingVerifier.isOwnerOnly(0x1A4, isDirectory = false))
        assertFalse(StagingVerifier.isOwnerOnly(0x1C1, isDirectory = false))
        assertFalse(StagingVerifier.isOwnerOnly(0x180, isDirectory = true))
    }

    @Test
    fun verifyOwnerOnlyRejectsLooseArchiveModesAndAcceptsNormalizedOnes() {
        val extract = temp.newFolder("extract")
        assumeTrue(posixSupported(extract))
        val pkg = File(extract, "com.example.app")
        val sub = File(pkg, "sub")
        assertTrue(sub.mkdirs())
        val file = File(sub, "data.bin")
        file.writeText("x")
        setPermissions(pkg, "rwxrwxrwx")
        setPermissions(sub, "rwxrwxrwx")
        setPermissions(file, "rw-rw-rw-")

        val loose = StagingVerifier.verifyOwnerOnly(extract.toPath(), "com.example.app")
        assertFalse(loose.ok)
        assertTrue(loose.reason?.contains("owner-only") == true)

        setPermissions(pkg, "rwx------")
        setPermissions(sub, "rwx------")
        setPermissions(file, "rw-------")
        val normalized = StagingVerifier.verifyOwnerOnly(extract.toPath(), "com.example.app")
        assertTrue(normalized.ok)
        assertTrue(normalized.entries.isNotEmpty())
        assertTrue(normalized.entries.all { StagingVerifier.isOwnerOnly(it.mode, it.isDirectory) })
    }

    @Test
    fun verifyOwnerOnlyRejectsAGroupReadableFileEvenWhenOthersAreClosed() {
        val extract = temp.newFolder("extract-group")
        assumeTrue(posixSupported(extract))
        val pkg = File(extract, "com.example.app")
        assertTrue(pkg.mkdirs())
        val file = File(pkg, "prefs.xml")
        file.writeText("x")
        setPermissions(pkg, "rwx------")
        setPermissions(file, "rw-r-----")

        val result = StagingVerifier.verifyOwnerOnly(extract.toPath(), "com.example.app")
        assertFalse(result.ok)
        assertTrue(result.reason?.contains("owner-only") == true)
    }

    private fun posixSupported(dir: File): Boolean = try {
        Files.getFileAttributeView(dir.toPath(), PosixFileAttributeView::class.java) != null
    } catch (_: Exception) {
        false
    }

    private fun setPermissions(file: File, permissions: String) {
        Files.setPosixFilePermissions(file.toPath(), PosixFilePermissions.fromString(permissions))
    }
}
