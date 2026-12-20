package org.clopsie.app.bridge.broker

import java.io.File
import org.clopsie.app.bridge.sha256Hex
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString

data class PreservedState(
    val name: String,
    val uid: Int,
    val gid: Int,
    val mode: Int,
    val context: String?,
    val symlinkTarget: String?,
)

data class RestoreState(
    val id: String,
    val packageName: String,
    val target: String,
    val staged: String,
    val oldBackup: String,
    val rollbackArchive: String?,
    val phase: String,
    val appId: Int,
    val rootContext: String,
    val preserved: List<PreservedState>,
    val startedAtMs: Long,
    /** Root of the uploaded archive's staging tree; [staged] lives under it. */
    val stagingRoot: String? = null,
) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("v", 1)
        put("id", id)
        put("package", packageName)
        put("target", target)
        put("staged", staged)
        put("oldBackup", oldBackup)
        put("stagingRoot", stagingRoot ?: File(oldBackup).parentFile?.absolutePath ?: staged)
        rollbackArchive?.let { put("rollbackArchive", it) }
        put("phase", phase)
        put("appId", appId)
        put("rootContext", rootContext)
        put("preserved", jsonArr(preserved.map { entry ->
            buildJson {
                put("name", entry.name)
                put("uid", entry.uid)
                put("gid", entry.gid)
                put("mode", entry.mode)
                entry.context?.let { put("context", it) }
                entry.symlinkTarget?.let { put("symlinkTarget", it) }
            }
        }))
        put("startedAtMs", startedAtMs)
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): RestoreState {
            val preservedArr = obj.fields["preserved"] as? JsonValue.Arr ?: JsonValue.Arr(emptyList())
            return RestoreState(
                id = obj.requireString("id"),
                packageName = obj.requireString("package"),
                target = obj.requireString("target"),
                staged = obj.requireString("staged"),
                oldBackup = obj.requireString("oldBackup"),
                rollbackArchive = obj.optString("rollbackArchive"),
                phase = obj.requireString("phase"),
                appId = obj.optLong("appId")?.toInt() ?: 0,
                rootContext = obj.requireString("rootContext"),
                preserved = preservedArr.items.mapNotNull { item ->
                    try {
                        val entry = item.obj("preserved")
                        PreservedState(
                            name = entry.requireString("name"),
                            uid = entry.optLong("uid")?.toInt() ?: 0,
                            gid = entry.optLong("gid")?.toInt() ?: 0,
                            mode = entry.optLong("mode")?.toInt() ?: 0,
                            context = entry.optString("context"),
                            symlinkTarget = entry.optString("symlinkTarget"),
                        )
                    } catch (_: Exception) {
                        null
                    }
                },
                startedAtMs = obj.optLong("startedAtMs") ?: 0L,
                stagingRoot = obj.optString("stagingRoot"),
            )
        }
    }
}

data class RecoveryResult(
    val ok: Boolean,
    val action: String,
    val message: String? = null,
)

object RestoreStateStore {
    const val PHASE_PREPARED = "prepared"
    const val PHASE_OLD_MOVED = "old_moved"
    const val PHASE_NEW_MOVED = "new_moved"
    const val PHASE_COMMITTED = "committed"

    fun write(stateFile: File, state: RestoreState) {
        AtomicFiles.writeAtomic(stateFile, Json.stringify(state.toJson(), pretty = true))
    }

    fun read(stateFile: File): RestoreState? = try {
        if (!stateFile.isFile) null else RestoreState.fromJson(Json.parse(stateFile.readText()).obj("state"))
    } catch (_: Exception) {
        null
    }

    fun clear(stateFile: File) {
        try {
            stateFile.delete()
            AtomicFiles.backupFileFor(stateFile).delete()
        } catch (_: Exception) {
            // best effort
        }
    }

    /**
     * Startup recovery for an interrupted restore swap. Any unresolved phase
     * moves the previous data directory back into place rather than guessing.
     */
    fun recover(
        stateFile: File,
        moveNoClobber: (File, File) -> Boolean,
        verifyTarget: (RestoreState) -> Boolean = { true },
        deleteTree: (File) -> Boolean = { dir ->
            try {
                dir.deleteRecursively()
            } catch (_: Exception) {
                false
            }
        },
    ): RecoveryResult {
        val state = read(stateFile)
            ?: return RecoveryResult(false, "read_failed", "STATE marker is unreadable.")
        val target = File(state.target)
        val old = File(state.oldBackup)
        val staged = File(state.staged)
        val failedNew = File(staged.parentFile ?: staged, "${staged.name}.failed-new")
        fun rollbackOld(): Boolean {
            if (!old.exists()) return false
            if (target.exists()) {
                if (failedNew.exists()) deleteTree(failedNew)
                if (!moveNoClobber(target, failedNew)) return false
            }
            return moveNoClobber(old, target)
        }
        val result: RecoveryResult = when (state.phase) {
            PHASE_PREPARED -> {
                // Nothing has moved yet (or the first rename had not happened).
                if (old.exists() && !target.exists()) {
                    if (moveNoClobber(old, target)) RecoveryResult(true, "restored_old", "Moved old data back.")
                    else RecoveryResult(false, "rollback_failed", "Could not move old data back.")
                } else if (target.exists()) {
                    RecoveryResult(true, "no_swap", "No swap was in progress.")
                } else {
                    RecoveryResult(false, "missing_data", "Both target and old backup are missing.")
                }
            }
            PHASE_OLD_MOVED -> {
                if (target.exists() && !old.exists()) {
                    RecoveryResult(true, "completed_swap", "Swap completed before state update.")
                } else if (rollbackOld()) {
                    RecoveryResult(true, "restored_old", "Restored previous app data after interrupted swap.")
                } else {
                    RecoveryResult(false, "rollback_failed", "Could not restore previous app data.")
                }
            }
            PHASE_NEW_MOVED -> {
                if (target.exists() && !old.exists()) {
                    // A previous recovery or rollback already resolved the swap
                    // but its artifact cleanup did not finish.
                    RecoveryResult(true, "swap_resolved", "Restore swap was already resolved; cleaning up.")
                } else if (rollbackOld()) {
                    RecoveryResult(true, "restored_old", "Rolled back an uncommitted restore swap.")
                } else {
                    RecoveryResult(false, "rollback_failed", "Could not roll back the uncommitted swap.")
                }
            }
            PHASE_COMMITTED -> {
                if (target.exists() && verifyTarget(state)) {
                    if (old.exists()) deleteTree(old)
                    RecoveryResult(true, "committed", "Restore had committed before the crash; cleaned up.")
                } else {
                    RecoveryResult(false, "verify_failed", "Committed restore target failed verification.")
                }
            }
            else -> RecoveryResult(false, "unknown_phase", "Unknown restore state phase.")
        }
        if (result.ok) {
            // Staging and rollback artifacts are deleted before the STATE marker
            // is cleared. If a deletion does not finish, keep the marker so the
            // next start retries instead of orphaning the files forever.
            val cleaned = cleanupArtifactsThenClearState(
                stateFile = stateFile,
                stagingRoot = state.stagingRoot?.let { File(it) } ?: File(state.oldBackup).parentFile,
                rollbackArchive = state.rollbackArchive?.let { File(it) },
                deleteTree = deleteTree,
            )
            if (!cleaned) {
                return RecoveryResult(
                    false,
                    "cleanup_failed",
                    "Restore artifacts could not be deleted; the STATE marker was kept for a retry.",
                )
            }
        }
        return result
    }

    /**
     * Deletes the restore staging tree and the rollback archive, then clears the
     * STATE marker. The marker is only cleared when both artifacts are gone, so
     * a failed deletion is retried at the next startup instead of leaking the
     * uploaded archive forever.
     */
    fun cleanupArtifactsThenClearState(
        stateFile: File,
        stagingRoot: File?,
        rollbackArchive: File?,
        deleteTree: (File) -> Boolean,
    ): Boolean {
        var ok = true
        if (stagingRoot != null && stagingRoot.exists() && stagingRoot.absolutePath != "/") {
            try {
                deleteTree(stagingRoot)
            } catch (_: Exception) {
                // verified below
            }
            if (stagingRoot.exists()) ok = false
        }
        val rollbackDir = rollbackArchive?.parentFile
        if (rollbackDir != null && rollbackDir.exists() && rollbackDir.absolutePath != "/") {
            try {
                deleteTree(rollbackDir)
            } catch (_: Exception) {
                // verified below
            }
            if (rollbackDir.exists()) ok = false
        }
        if (!ok) return false
        clear(stateFile)
        return true
    }
}
