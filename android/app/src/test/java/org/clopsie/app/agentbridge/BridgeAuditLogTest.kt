package org.clopsie.app.agentbridge

import java.io.File
import java.nio.file.Files
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Issue #60: the action audit is bounded, append-only, persisted, and records
 * only timestamps, action, peer, result and code.
 */
class BridgeAuditLogTest {
    private val dir: File = Files.createTempDirectory("clopsie-audit-test").toFile()

    @After
    fun cleanup() {
        dir.deleteRecursively()
    }

    private fun entry(
        index: Int,
        action: String = "tap",
        peer: String = "Test PC",
        result: String = "ok",
        code: String? = null,
    ): BridgeAuditEntry = BridgeAuditEntry(
        timestampMs = 1_000L + index,
        action = action,
        peer = peer,
        result = result,
        code = code,
    )

    @Test
    fun inMemoryStoresFieldsInOrder() {
        val audit = InMemoryBridgeAudit()
        audit.append(entry(1, action = "tap"))
        audit.append(entry(2, action = "type", result = "failed", code = "password_refused"))
        val entries = audit.entries.value
        assertEquals(2, entries.size)
        assertEquals(1_001L, entries[0].timestampMs)
        assertEquals("tap", entries[0].action)
        assertEquals("Test PC", entries[0].peer)
        assertEquals("ok", entries[0].result)
        assertEquals(null, entries[0].code)
        assertEquals("type", entries[1].action)
        assertEquals("failed", entries[1].result)
        assertEquals("password_refused", entries[1].code)
    }

    @Test
    fun inMemoryBoundDropsOldest() {
        val audit = InMemoryBridgeAudit(maxEntries = 3)
        for (index in 1..5) audit.append(entry(index))
        val entries = audit.entries.value
        assertEquals(3, entries.size)
        assertEquals(listOf(1_003L, 1_004L, 1_005L), entries.map { it.timestampMs })
    }

    @Test
    fun fileLogPersistsAcrossReloadAndClear() {
        val file = File(dir, "audit.jsonl")
        val audit = BridgeAuditLog(file, maxEntries = 3).also { it.ensureLoadedBlocking() }
        for (index in 1..5) audit.append(entry(index))
        assertEquals(listOf(1_003L, 1_004L, 1_005L), audit.entries.value.map { it.timestampMs })

        val reloaded = BridgeAuditLog(file, maxEntries = 3).also { it.ensureLoadedBlocking() }
        assertEquals(listOf(1_003L, 1_004L, 1_005L), reloaded.entries.value.map { it.timestampMs })
        assertEquals("tap", reloaded.entries.value.last().action)

        reloaded.clear()
        assertTrue(reloaded.entries.value.isEmpty())
        val afterClear = BridgeAuditLog(file, maxEntries = 3).also { it.ensureLoadedBlocking() }
        assertTrue("clear must persist and not resurrect from backup", afterClear.entries.value.isEmpty())
    }

    @Test
    fun fileLogStaysBoundedOnDisk() {
        val file = File(dir, "audit.jsonl")
        val audit = BridgeAuditLog(file, maxEntries = 4).also { it.ensureLoadedBlocking() }
        for (index in 1..20) audit.append(entry(index))
        val lines = file.readLines().filter { it.isNotBlank() }
        assertTrue("audit file must stay bounded, saw ${lines.size} lines", lines.size <= 8)
        val reloaded = BridgeAuditLog(file, maxEntries = 4).also { it.ensureLoadedBlocking() }
        assertEquals(listOf(1_017L, 1_018L, 1_019L, 1_020L), reloaded.entries.value.map { it.timestampMs })
    }

    @Test
    fun fileLogSkipsCorruptLines() {
        val file = File(dir, "audit.jsonl")
        file.parentFile?.mkdirs()
        val valid = """{"ts":1001,"action":"tap","peer":"Test PC","result":"ok"}"""
        file.writeText("$valid\nnot json at all\n{\"ts\":1002,\"action\":\"back\",\"peer\":\"Test PC\",\"result\":\"ok\",\"code\":\"failed\"}\n")
        val audit = BridgeAuditLog(file, maxEntries = 10).also { it.ensureLoadedBlocking() }
        val entries = audit.entries.value
        assertEquals(2, entries.size)
        assertEquals("tap", entries[0].action)
        assertEquals("back", entries[1].action)
        assertEquals("failed", entries[1].code)
    }

    @Test
    fun entriesSanitizePeerNamesAndCapLengths() {
        val audit = InMemoryBridgeAudit()
        audit.append(
            BridgeAuditEntry(
                timestampMs = -5L,
                action = "x".repeat(100),
                peer = "Evil\nPC\u0000",
                result = "r".repeat(100),
                code = "c".repeat(100),
            ),
        )
        val stored = audit.entries.value.single()
        assertEquals(0L, stored.timestampMs)
        assertEquals("Evil PC", stored.peer)
        assertFalse(stored.peer.contains("\n"))
        assertFalse(stored.peer.contains("\u0000"))
        assertTrue(stored.action.length <= 40)
        assertTrue(stored.result.length <= 32)
        assertTrue((stored.code?.length ?: 0) <= 64)
    }
}
