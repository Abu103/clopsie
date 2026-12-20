package org.clopsie.app.bridge

import java.io.File
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.clopsie.app.bridge.store.BackupMeta

class JournalAuditTest {
    private fun tempDir(prefix: String): File =
        Files.createTempDirectory(prefix).toFile().also { it.deleteOnExit() }

    @Test
    fun journalPendingBecomesUnknownAndSupportsAppliedRestoredConflict() {
        val file = File(tempDir("journal"), "journal.json")
        val store = JournalFile(file)
        val entry = JournalEntry(
            id = "j-1",
            createdAtMs = 1000L,
            sessionId = "s-1",
            backend = "shell",
            feature = "debloat",
            op = "package.setEnabled",
            target = org.clopsie.app.core.buildJson { put("package", "com.example.app") },
            before = org.clopsie.app.core.buildJson { put("enabled", 1) },
            after = org.clopsie.app.core.buildJson { put("enabled", 3) },
        )
        assertTrue(store.upsert(entry).any { it.id == entry.id })
        assertEquals(1, store.load().size)
        assertEquals(JournalState.PENDING, store.find("j-1")?.state)
        assertEquals(1, store.markPendingUnknown())
        assertEquals(JournalState.UNKNOWN, store.find("j-1")?.state)
        assertEquals(0, store.markPendingUnknown())

        store.upsert(entry)
        val applied = store.markApplied("j-1", org.clopsie.app.core.buildJson { put("enabled", 3) }, 5L)
        assertEquals(JournalState.APPLIED, applied?.state)
        assertEquals(5L, applied?.auditResultSeq)
        val conflict = store.markConflict("j-1", "changed outside")
        assertEquals(JournalState.CONFLICT, conflict?.state)
        assertEquals("changed outside", conflict?.conflictReason)
        val restored = store.markRestored("j-1", 2000L)
        assertEquals(JournalState.RESTORED, restored?.state)
        assertEquals(2000L, restored?.restoredAtMs)
        assertEquals(JournalState.RESTORED, JournalFile(file).load().first().state)
    }

    @Test
    fun journalFallsBackToBackupWhenPrimaryIsCorrupt() {
        val file = File(tempDir("journalbak"), "journal.json")
        val store = JournalFile(file)
        val entry = JournalEntry(
            id = "j-1",
            createdAtMs = 1L,
            sessionId = "s",
            backend = "shell",
            feature = "debloat",
            op = "package.setEnabled",
        )
        store.upsert(entry)
        store.markApplied("j-1", null, 1L)
        file.writeText("{corrupt")
        val recovered = JournalFile(file).load()
        assertEquals(1, recovered.size)
        assertEquals("j-1", recovered.first().id)
        assertNotNull(store.find("j-1"))
    }

    @Test
    fun auditHashChainIsVerifiedAndHeadComesFromLastLine() {
        val dir = tempDir("audit")
        val log = AuditLogFile(dir)
        val draft = AuditDraft(
            session = "s-1",
            actor = AuditActor("org.clopsie.app", 10234, 999),
            backend = "shell",
            brokerUid = 2000,
            op = "package.setEnabled",
            phase = "intent",
            planId = "p-1",
            journalId = "j-1",
            target = org.clopsie.app.core.buildJson { put("package", "com.example.app") },
            result = "pending",
        )
        val first = log.append(draft, nowMs = 1000L, monoMs = 10L)
        val second = log.append(draft.copy(phase = "result", result = "ok"), nowMs = 1001L, monoMs = 20L)
        assertEquals(1L, first.seq)
        assertEquals(2L, second.seq)
        assertEquals(first.hash, second.prev)
        assertEquals(2L to second.hash, log.readHead())
        assertTrue(log.verifyAll().ok)
        assertEquals(2L, AuditLogFile(dir).readHead().first)

        val all = log.readAll()
        assertEquals(2, all.size)
        assertEquals("ok", all.last().result)
    }

    @Test
    fun auditRotationContinuesChainAndDetectsTampering() {
        val dir = tempDir("auditrot")
        val log = AuditLogFile(dir, maxBytes = 700, rotations = 2)
        var seq = 0L
        repeat(8) {
            val entry = log.append(
                AuditDraft(
                    session = "s-rot",
                    actor = AuditActor("org.clopsie.app", 10234, 1),
                    backend = "root",
                    brokerUid = 0,
                    op = "appops.set",
                    phase = "result",
                    result = "ok",
                    extra = org.clopsie.app.core.buildJson { put("pad", "x".repeat(120)) },
                ),
                nowMs = 1000L + it,
                monoMs = it.toLong(),
            )
            seq = entry.seq
        }
        assertEquals(8L, seq)
        assertTrue(File(dir, "audit.jsonl").isFile)
        assertTrue(File(dir, "audit.1.jsonl").isFile)
        val verification = log.verifyAll()
        assertTrue(verification.ok)
        assertTrue(verification.entries in 1..8)
        val reopened = AuditLogFile(dir, maxBytes = 700, rotations = 2)
        assertEquals(seq to log.readHead().second, reopened.readHead())

        val current = File(dir, "audit.jsonl")
        val lines = current.readLines()
        val tampered = lines.mapIndexed { index, line ->
            if (index == lines.lastIndex) line.replace("\"ok\"", "\"stale\"") else line
        }
        current.writeText(tampered.joinToString("\n") + "\n")
        assertFalse(reopened.verifyAll().ok)
    }

    @Test
    fun auditRedactsSecretsBeforeWritingAndSealMatchesVerification() {
        val dir = tempDir("auditredact")
        val log = AuditLogFile(dir)
        val entry = log.append(
            AuditDraft(
                session = "s-1",
                actor = AuditActor("org.clopsie.app", 1, 1),
                backend = "root",
                brokerUid = 0,
                op = "bridge.test",
                phase = "result",
                result = "error",
                message = "token=supersecretvalue for alice@example.com",
                extra = org.clopsie.app.core.buildJson { put("detail", "Authorization: Bearer abcdefghijklmnop") },
            ),
        )
        val raw = File(dir, "audit.jsonl").readText()
        assertFalse(raw.contains("supersecretvalue"))
        assertFalse(raw.contains("alice@example.com"))
        assertFalse(raw.contains("abcdefghijklmnop"))
        assertEquals(entry.hash, AuditEntry.hashWithout(entry.withoutHash()))
        assertTrue(AuditChainVerifier.verify(log.readAll()).ok)
    }

    @Test
    fun backupMetaRoundTripsJson() {        val meta = BackupMeta(
            id = "b-1",
            packageName = "com.example.app",
            versionCode = 42,
            appId = 10123,
            userId = 0,
            createdAtMs = 1234L,
            archiveSize = 4096,
            sha256 = "a".repeat(64),
            estimatedBytes = 8192,
            rootContext = "u:object_r:app_data_file:s0",
            backendUid = 0,
            fileName = "b-1.tar.gz",
        )
        val parsed = BackupMeta.fromJson(meta.toJson())
        assertEquals(meta, parsed)
    }

    @Test
    fun capabilityProbeParsesCapEffAndGatesRootFeatures() {
        val status = "Name: app_process\nCapEff:\t000000000000000b\n"
        val capEff = CapabilityProbe.parseCapEff(status)
        assertTrue(CapabilityProbe.has(capEff, CapabilityProbe.CAP_CHOWN))
        assertTrue(CapabilityProbe.has(capEff, CapabilityProbe.CAP_DAC_OVERRIDE))
        assertTrue(CapabilityProbe.has(capEff, CapabilityProbe.CAP_FOWNER))
        val ok = CapabilityProbe.evaluate(
            uid = 0,
            capEff = capEff,
            mountNamespaceShared = true,
            tarSelinux = true,
            stagingProbeOk = true,
            defaultStateSupported = true,
        )
        assertTrue(ok.backupRestoreAvailable)
        val nonRoot = CapabilityProbe.evaluate(2000, 0x3000, true, true, true, false)
        assertFalse(nonRoot.backupRestoreAvailable)
        assertTrue(nonRoot.backupBlockReason!!.contains("root"))
        val isolated = CapabilityProbe.evaluate(0, capEff, false, true, true, true, "self!=init")
        assertFalse(isolated.backupRestoreAvailable)
        assertTrue(isolated.backupBlockReason!!.contains("MOUNT_NS_ISOLATED"))
        val noCaps = CapabilityProbe.evaluate(0, 0L, true, true, true, true)
        assertFalse(noCaps.backupRestoreAvailable)
        val noTar = CapabilityProbe.evaluate(0, capEff, true, false, true, true)
        assertFalse(noTar.backupRestoreAvailable)
        val noStaging = CapabilityProbe.evaluate(0, capEff, true, true, false, true)
        assertFalse(noStaging.backupRestoreAvailable)
    }

    private fun entry(
        id: String,
        state: JournalState,
        created: Long,
        restoredAt: Long? = null,
    ): JournalEntry = JournalEntry(
        id = id,
        createdAtMs = created,
        sessionId = "s",
        backend = "shell",
        feature = "debloat",
        op = "package.setEnabled",
        state = state,
        restoredAtMs = restoredAt,
    )

    @Test
    fun journalPruneBoundsRestoredAndFinishedEntries() {
        val file = File(tempDir("journalprune"), "journal.json")
        val store = JournalFile(file)
        for (i in 1..3) store.upsert(entry("r-$i", JournalState.RESTORED, i.toLong(), restoredAt = i.toLong()))
        store.upsert(entry("a-1", JournalState.APPLIED, 10))
        store.upsert(entry("p-1", JournalState.PENDING, 11))

        val pruned = store.prune(maxRestored = 1, maxEntries = 100)
        val ids = pruned.map { it.id }.toSet()
        assertTrue("r-3" in ids)
        assertFalse("r-1" in ids)
        assertFalse("r-2" in ids)
        assertTrue("a-1" in ids)
        assertTrue("p-1" in ids)

        for (i in 1..6) store.upsert(entry("f-$i", JournalState.FAILED, 100L + i))
        val capped = store.prune(maxRestored = 100, maxEntries = 5)
        assertEquals(5, capped.size)
        assertTrue(capped.any { it.id == "a-1" })
        assertTrue(capped.any { it.id == "p-1" })
        assertTrue(capped.any { it.id == "f-6" })
        assertFalse(capped.any { it.id == "f-1" })
    }

    @Test
    fun journalPruneBoundsAppliedEntries() {
        val file = File(tempDir("journalapplied"), "journal.json")
        val store = JournalFile(file)
        for (i in 1..10) store.upsert(entry("a-$i", JournalState.APPLIED, i.toLong()))

        val pruned = store.prune(maxRestored = 100, maxEntries = 4)
        assertEquals(4, pruned.size)
        assertEquals(setOf("a-7", "a-8", "a-9", "a-10"), pruned.map { it.id }.toSet())

        val appliedBound = store.prune(maxRestored = 100, maxEntries = 100, maxApplied = 2)
        assertEquals(2, appliedBound.size)
        assertEquals(setOf("a-9", "a-10"), appliedBound.map { it.id }.toSet())
    }

    @Test
    fun journalAuditGapKeepsTheOutcomeState() {
        val file = File(tempDir("journalgap"), "journal.json")
        val store = JournalFile(file)
        store.upsert(entry("j-1", JournalState.PENDING, 1))
        store.markApplied("j-1", null, 2L)
        val annotated = store.markAuditGap("j-1", "Result audit was not written.")
        assertEquals(JournalState.APPLIED, annotated?.state)
        assertEquals("Result audit was not written.", annotated?.conflictReason)
    }

    @Test
    fun restoreStateMappingIsExactForAllDisabledValues() {
        assertEquals("default", RestoreStateMapping.enabledState(0))
        assertEquals("enabled", RestoreStateMapping.enabledState(1))
        assertEquals("disabled_exact", RestoreStateMapping.enabledState(2))
        assertEquals("disabled", RestoreStateMapping.enabledState(3))
        assertEquals("disabled_until_used", RestoreStateMapping.enabledState(4))
    }
}
