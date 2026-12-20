package org.clopsie.app.bridge

import java.io.File
import java.nio.file.Files
import org.clopsie.app.bridge.broker.PreservedState
import org.clopsie.app.bridge.broker.RestoreState
import org.clopsie.app.bridge.broker.RestoreStateStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RestoreStateTest {
    private fun tempDir(prefix: String): File =
        Files.createTempDirectory(prefix).toFile().also { it.deleteOnExit() }

    private fun moveNoClobber(source: File, target: File): Boolean {
        if (target.exists()) return false
        target.parentFile?.mkdirs()
        return source.renameTo(target)
    }

    private fun stateFor(dir: File, phase: String): Pair<RestoreState, File> {
        val target = File(dir, "target").apply { mkdirs() }
        val stagingRoot = File(dir, "clopsie-restore-test").apply { mkdirs() }
        val old = File(stagingRoot, "old")
        val staged = File(stagingRoot, "pkg")
        val state = RestoreState(
            id = "r-1",
            packageName = "com.example.app",
            target = target.absolutePath,
            staged = staged.absolutePath,
            oldBackup = old.absolutePath,
            rollbackArchive = null,
            phase = phase,
            appId = 10123,
            rootContext = "u:object_r:app_data_file:s0",
            preserved = listOf(PreservedState("cache", 10123, 10123, 0x1C0, "u:object_r:cache_file:s0", null)),
            startedAtMs = 1L,
            stagingRoot = stagingRoot.absolutePath,
        )
        val stateFile = File(dir, "STATE")
        RestoreStateStore.write(stateFile, state)
        return state to stateFile
    }

    @Test
    fun newMovedPhaseRollsBackToOldDataOnStartupRecovery() {
        val dir = tempDir("recover-new")
        val (state, stateFile) = stateFor(dir, RestoreStateStore.PHASE_NEW_MOVED)
        val target = File(state.target).apply { deleteRecursively(); mkdirs(); File(this, "new.txt").writeText("new") }
        val old = File(state.oldBackup).apply { mkdirs(); File(this, "old.txt").writeText("old") }
        val staging = File(state.staged).parentFile!!
        val result = RestoreStateStore.recover(stateFile, ::moveNoClobber)
        assertTrue(result.ok)
        assertEquals("restored_old", result.action)
        assertTrue(File(target, "old.txt").isFile)
        assertFalse(File(target, "new.txt").exists())
        assertFalse(old.exists())
        assertFalse(staging.exists())
        assertFalse(stateFile.exists())
    }

    @Test
    fun oldMovedPhaseRestoresOldAndCommittedPhaseCleansUp() {
        val dir1 = tempDir("recover-oldmoved")
        val (state1, stateFile1) = stateFor(dir1, RestoreStateStore.PHASE_OLD_MOVED)
        File(state1.target).deleteRecursively()
        File(state1.oldBackup).mkdirs()
        File(state1.oldBackup, "old.txt").writeText("old")
        val result1 = RestoreStateStore.recover(stateFile1, ::moveNoClobber)
        assertTrue(result1.ok)
        assertEquals("restored_old", result1.action)
        assertTrue(File(state1.target, "old.txt").isFile)
        assertFalse(stateFile1.exists())

        val dir2 = tempDir("recover-committed")
        val (state2, stateFile2) = stateFor(dir2, RestoreStateStore.PHASE_COMMITTED)
        File(state2.target).mkdirs()
        File(state2.oldBackup).mkdirs()
        File(state2.oldBackup, "old.txt").writeText("old")
        val result2 = RestoreStateStore.recover(stateFile2, ::moveNoClobber)
        assertTrue(result2.ok)
        assertEquals("committed", result2.action)
        assertFalse(File(state2.oldBackup).exists())
        assertFalse(stateFile2.exists())
    }

    @Test
    fun preparedPhaseLeavesUntouchedTargetAndMissingMarkerIsReported() {
        val dir = tempDir("recover-prepared")
        val (state, stateFile) = stateFor(dir, RestoreStateStore.PHASE_PREPARED)
        File(state.target).mkdirs()
        val result = RestoreStateStore.recover(stateFile, ::moveNoClobber)
        assertTrue(result.ok)
        assertEquals("no_swap", result.action)
        assertTrue(File(state.target).isDirectory)
        assertFalse(stateFile.exists())

        val missing = RestoreStateStore.recover(File(dir, "missing"), ::moveNoClobber)
        assertFalse(missing.ok)
        assertEquals("read_failed", missing.action)
    }

    @Test
    fun committedRecoveryDeletesTheRollbackArchive() {
        val dir = tempDir("recover-rollback")
        val (state, stateFile) = stateFor(dir, RestoreStateStore.PHASE_COMMITTED)
        val rollbackDir = File(dir, "clopsie-rollback-test").apply { mkdirs() }
        val archive = File(rollbackDir, "rollback.tar.gz").apply { writeText("archive") }
        RestoreStateStore.write(stateFile, state.copy(rollbackArchive = archive.absolutePath))
        File(state.target).mkdirs()
        val result = RestoreStateStore.recover(stateFile, ::moveNoClobber, verifyTarget = { true })
        assertTrue(result.ok)
        assertEquals("committed", result.action)
        assertFalse(rollbackDir.exists())
    }

    @Test
    fun stagingCleanupFailureKeepsTheStateMarkerForRetry() {
        val dir = tempDir("recover-cleanup")
        val (state, stateFile) = stateFor(dir, RestoreStateStore.PHASE_COMMITTED)
        File(state.target).mkdirs()
        val staging = File(state.staged).parentFile!!
        assertTrue(staging.exists())

        val blocked = RestoreStateStore.recover(
            stateFile,
            ::moveNoClobber,
            verifyTarget = { true },
            deleteTree = { _ -> false },
        )
        assertFalse(blocked.ok)
        assertEquals("cleanup_failed", blocked.action)
        assertTrue(staging.exists())
        assertTrue(stateFile.exists())

        val retry = RestoreStateStore.recover(stateFile, ::moveNoClobber, verifyTarget = { true })
        assertTrue(retry.ok)
        assertFalse(staging.exists())
        assertFalse(stateFile.exists())
    }

    @Test
    fun resolvedSwapWithUnfinishedCleanupRetriesInsteadOfSticking() {
        val dir = tempDir("recover-resolved")
        val (state, stateFile) = stateFor(dir, RestoreStateStore.PHASE_NEW_MOVED)
        // A previous rollback already moved the old data back and left no old backup.
        File(state.target).mkdirs()
        val result = RestoreStateStore.recover(stateFile, ::moveNoClobber)
        assertTrue(result.ok)
        assertEquals("swap_resolved", result.action)
        assertFalse(stateFile.exists())
    }
}
