package org.clopsie.app.bridge

import org.clopsie.app.core.buildJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class BackupVerifyTest {
    @Test
    fun missingJournalExtraFailsVerification() {
        val error = assertThrows(BridgeException::class.java) { parseBackupArchiveExpectation(null) }
        assertEquals("BACKUP_VERIFY_FAILED", error.code)
    }

    @Test
    fun missingSizeFailsVerification() {
        val error = assertThrows(BridgeException::class.java) {
            parseBackupArchiveExpectation(buildJson { put("sha256", "ab") })
        }
        assertEquals("BACKUP_VERIFY_FAILED", error.code)
    }

    @Test
    fun missingOrEmptyChecksumFailsVerification() {
        val missing = assertThrows(BridgeException::class.java) {
            parseBackupArchiveExpectation(buildJson { put("size", 1) })
        }
        assertEquals("BACKUP_VERIFY_FAILED", missing.code)
        val empty = assertThrows(BridgeException::class.java) {
            parseBackupArchiveExpectation(
                buildJson {
                    put("size", 1)
                    put("sha256", "")
                },
            )
        }
        assertEquals("BACKUP_VERIFY_FAILED", empty.code)
    }

    @Test
    fun completeJournalExtraIsAccepted() {
        val parsed = parseBackupArchiveExpectation(
            buildJson {
                put("size", 123)
                put("sha256", "abc")
                put("versionCode", 7)
                put("appId", 10123)
                put("estimatedBytes", 9)
                put("rootContext", "ctx")
            },
        )
        assertEquals(123L, parsed.size)
        assertEquals("abc", parsed.sha256)
        assertEquals(7L, parsed.versionCode)
        assertEquals(10123, parsed.appId)
        assertEquals(9L, parsed.estimatedBytes)
        assertEquals("ctx", parsed.rootContext)
    }
}
