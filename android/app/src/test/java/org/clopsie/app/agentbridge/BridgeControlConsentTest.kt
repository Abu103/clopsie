package org.clopsie.app.agentbridge

import java.io.File
import java.io.IOException
import java.nio.file.Files
import org.clopsie.app.core.AtomicFiles
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Issue #60: per-peer remote-control consent is default off, persisted per
 * normalized fingerprint, and fails closed on corrupt storage.
 */
class BridgeControlConsentTest {
    private val dir: File = Files.createTempDirectory("clopsie-consent-test").toFile()
    private val fpA = "a".repeat(64)
    private val fpB = "b".repeat(64)

    @After
    fun cleanup() {
        dir.deleteRecursively()
    }

    private fun store(file: File = File(dir, "consent.json")): BridgeConsentStore =
        BridgeConsentStore(file).also { it.ensureLoadedBlocking() }

    @Test
    fun defaultIsOffForUnknownFingerprint() {
        val consent = store()
        assertFalse(consent.isAllowed(fpA))
        assertFalse(consent.isAllowed(fpB))
        assertTrue(consent.allowedFingerprints.value.isEmpty())
    }

    @Test
    fun grantIsPersistedPerFingerprintAcrossReload() {
        val file = File(dir, "consent.json")
        val first = store(file)
        first.setAllowed(fpA, true)
        assertTrue(first.isAllowed(fpA))
        assertFalse("consent must be per fingerprint", first.isAllowed(fpB))
        assertEquals(setOf(fpA), first.allowedFingerprints.value)

        val reloaded = store(file)
        assertTrue("grant must survive a restart", reloaded.isAllowed(fpA))
        assertFalse(reloaded.isAllowed(fpB))
    }

    @Test
    fun fingerprintNormalizationMatchesLink() {
        val file = File(dir, "consent.json")
        val spaced = fpA.uppercase().chunked(2).joinToString(":")
        val first = store(file)
        first.setAllowed(spaced, true)
        assertTrue(first.isAllowed(fpA))
        assertEquals(setOf(fpA), first.allowedFingerprints.value)

        val reloaded = store(file)
        assertTrue(reloaded.isAllowed(spaced))
        assertTrue(reloaded.isAllowed(fpA))
    }

    @Test
    fun revocationIsPersisted() {
        val file = File(dir, "consent.json")
        val first = store(file)
        first.setAllowed(fpA, true)
        first.setAllowed(fpA, false)
        assertFalse(first.isAllowed(fpA))

        val reloaded = store(file)
        assertFalse("revocation must survive a restart", reloaded.isAllowed(fpA))
        assertTrue(reloaded.allowedFingerprints.value.isEmpty())
    }

    @Test
    fun corruptConsentFileFailsClosed() {
        val file = File(dir, "consent.json")
        file.parentFile?.mkdirs()
        file.writeText("not json at all")
        val consent = store(file)
        assertFalse(consent.isAllowed(fpA))
        assertTrue(consent.allowedFingerprints.value.isEmpty())
    }

    @Test
    fun backupWithRevokedGrantIsNotRestoredWhenPrimaryIsMissing() {
        val file = File(dir, "consent.json")
        val first = store(file)
        first.setAllowed(fpA, true)
        first.setAllowed(fpA, false)
        val backup = AtomicFiles.backupFileFor(file)
        backup.writeText("""["$fpA"]""")
        assertTrue(file.delete())

        val reloaded = store(file)
        assertFalse("stale backup must not restore a revoked grant", reloaded.isAllowed(fpA))
        assertTrue(reloaded.allowedFingerprints.value.isEmpty())
        assertFalse("stale backup with grants must be discarded", backup.exists())
    }

    @Test
    fun backupWithRevokedGrantIsNotRestoredWhenPrimaryIsCorrupt() {
        val file = File(dir, "consent.json")
        file.writeText("not json at all")
        val backup = AtomicFiles.backupFileFor(file)
        backup.writeText("""["$fpA"]""")

        val reloaded = store(file)
        assertFalse("corrupt primary must fail closed, not restore the backup grant", reloaded.isAllowed(fpA))
        assertTrue(reloaded.allowedFingerprints.value.isEmpty())
        assertFalse("stale backup with grants must be discarded", backup.exists())
    }

    @Test
    fun revokeDoesNotLeaveBackupWithGrant() {
        val file = File(dir, "consent.json")
        val consent = store(file)
        consent.setAllowed(fpA, true)
        consent.setAllowed(fpA, false)
        assertFalse(
            "consent must not keep a backup that lists a revoked grant",
            AtomicFiles.backupFileFor(file).exists(),
        )
        val reloaded = store(file)
        assertFalse(reloaded.isAllowed(fpA))
        assertTrue(reloaded.allowedFingerprints.value.isEmpty())
    }

    @Test
    fun failedRevokePersistFailsClosedAcrossRestart() {
        val file = File(dir, "consent.json")
        store(file).setAllowed(fpA, true)
        assertTrue(store(file).isAllowed(fpA))

        val failing = BridgeConsentStore(file) { _, _ -> throw IOException("simulated write failure") }
        failing.setAllowed(fpA, false)
        assertFalse("revoke must still apply in memory", failing.isAllowed(fpA))

        val reloaded = store(file)
        assertFalse("failed revoke must not allow the peer after a restart", reloaded.isAllowed(fpA))
        assertTrue(reloaded.allowedFingerprints.value.isEmpty())
    }

    @Test
    fun inMemoryStoreStartsDeniedAndUpdates() {
        val consent = InMemoryBridgeControlConsent()
        assertFalse(consent.isAllowed(fpA))
        consent.setAllowed(fpA, true)
        assertTrue(consent.isAllowed(fpA))
        consent.setAllowed(fpA, false)
        assertFalse(consent.isAllowed(fpA))
    }
}
