package org.clopsie.app.agentbridge

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.security.MessageDigest
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.buildJson
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * In-app Agent Bridge misuse disclaimer acknowledgement: default not
 * acknowledged, persisted with an explicit version (and text hash), fails
 * closed on missing/corrupt/failed-save storage, and never restores a backup.
 */
class BridgeDisclaimerTest {
    private val dir: File = Files.createTempDirectory("clopsie-disclaimer-test").toFile()

    @After
    fun cleanup() {
        dir.deleteRecursively()
    }

    private fun store(file: File = File(dir, "misuse-disclaimer.json")): BridgeDisclaimerStore =
        BridgeDisclaimerStore(file).also { it.ensureLoadedBlocking() }

    private fun sha256(text: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun storedJson(version: Long, text: String): String = Json.stringify(
        buildJson {
            put("version", version)
            put("textSha256", sha256(text))
        },
        pretty = true,
    )

    @Test
    fun defaultIsNotAcknowledged() {
        val disclaimer = store()
        assertFalse(disclaimer.isAcknowledged())
        assertFalse(disclaimer.acknowledged.value)
    }

    @Test
    fun acknowledgeIsPersistedAcrossReload() {
        val file = File(dir, "misuse-disclaimer.json")
        val first = store(file)
        assertTrue("acknowledge must succeed", first.acknowledge())
        assertTrue(first.isAcknowledged())
        assertTrue(first.acknowledged.value)

        val reloaded = store(file)
        assertTrue("acknowledgement must survive a restart", reloaded.isAcknowledged())
        assertTrue(reloaded.acknowledged.value)
    }

    @Test
    fun versionChangeNeedsANewAcknowledgement() {
        val file = File(dir, "misuse-disclaimer.json")
        file.writeText(storedJson(BridgeDisclaimer.VERSION.toLong() - 1, BridgeDisclaimer.TEXT))
        val disclaimer = store(file)
        assertFalse("an older disclaimer version must not count", disclaimer.isAcknowledged())
    }

    @Test
    fun changedTextNeedsANewAcknowledgement() {
        val file = File(dir, "misuse-disclaimer.json")
        file.writeText(storedJson(BridgeDisclaimer.VERSION.toLong(), "an older disclaimer wording"))
        val disclaimer = store(file)
        assertFalse("changed wording must require a new acknowledgement", disclaimer.isAcknowledged())
    }

    @Test
    fun corruptFileFailsClosed() {
        val file = File(dir, "misuse-disclaimer.json")
        file.writeText("not json at all")
        val disclaimer = store(file)
        assertFalse(disclaimer.isAcknowledged())
        assertFalse(disclaimer.acknowledged.value)
    }

    @Test
    fun backupWithAcknowledgementIsNotRestoredWhenPrimaryIsMissing() {
        val file = File(dir, "misuse-disclaimer.json")
        val backup = AtomicFiles.backupFileFor(file)
        backup.writeText(storedJson(BridgeDisclaimer.VERSION.toLong(), BridgeDisclaimer.TEXT))

        val disclaimer = store(file)
        assertFalse("a backup must not restore an acknowledgement", disclaimer.isAcknowledged())
        assertFalse("a stale backup must be discarded", backup.exists())
    }

    @Test
    fun backupWithAcknowledgementIsNotRestoredWhenPrimaryIsCorrupt() {
        val file = File(dir, "misuse-disclaimer.json")
        file.writeText("not json at all")
        val backup = AtomicFiles.backupFileFor(file)
        backup.writeText(storedJson(BridgeDisclaimer.VERSION.toLong(), BridgeDisclaimer.TEXT))

        val disclaimer = store(file)
        assertFalse("a corrupt primary must fail closed, not restore the backup", disclaimer.isAcknowledged())
        assertFalse("a stale backup must be discarded", backup.exists())
    }

    @Test
    fun failedSaveLeavesNotAcknowledged() {
        val file = File(dir, "misuse-disclaimer.json")
        val failing = BridgeDisclaimerStore(file) { _, _ -> throw IOException("simulated write failure") }
            .also { it.ensureLoadedBlocking() }
        assertFalse("a failed save must not report success", failing.acknowledge())
        assertFalse("a failed save must leave it not acknowledged", failing.isAcknowledged())
        assertFalse("a failed save must not leave an acknowledged file", file.exists())

        val reloaded = store(file)
        assertFalse("a restart after a failed save must stay not acknowledged", reloaded.isAcknowledged())
    }

    @Test
    fun withdrawClearsTheAcknowledgementAcrossReload() {
        val file = File(dir, "misuse-disclaimer.json")
        val disclaimer = store(file)
        assertTrue(disclaimer.acknowledge())
        disclaimer.withdraw()
        assertFalse("withdraw must clear in memory", disclaimer.isAcknowledged())
        assertFalse(disclaimer.acknowledged.value)

        val reloaded = store(file)
        assertFalse("withdrawal must survive a restart", reloaded.isAcknowledged())
    }

    @Test
    fun inMemoryAcknowledgementStartsNotAcknowledgedAndUpdates() {
        val disclaimer = InMemoryBridgeDisclaimerAcknowledgement()
        assertFalse(disclaimer.isAcknowledged())
        assertTrue(disclaimer.acknowledge())
        assertTrue(disclaimer.isAcknowledged())
        disclaimer.withdraw()
        assertFalse(disclaimer.isAcknowledged())
    }
}
