package org.clopsie.app.bridge

import java.io.File
import java.util.UUID
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString

enum class JournalState(val id: String) {
    PENDING("pending"),
    APPLIED("applied"),
    FAILED("failed"),
    RESTORED("restored"),
    CONFLICT("conflict"),
    UNKNOWN("unknown");

    companion object {
        fun fromId(id: String?): JournalState = entries.firstOrNull { it.id == id } ?: PENDING
    }
}

data class JournalEntry(
    val id: String,
    val createdAtMs: Long,
    val sessionId: String,
    val backend: String,
    val feature: String,
    val op: String,
    val target: JsonValue? = null,
    val before: JsonValue? = null,
    val after: JsonValue? = null,
    val state: JournalState = JournalState.PENDING,
    val restoredAtMs: Long? = null,
    val conflictReason: String? = null,
    val auditIntentSeq: Long? = null,
    val auditResultSeq: Long? = null,
    val extra: JsonValue? = null,
) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("id", id)
        put("createdAt", createdAtMs)
        put("sessionId", sessionId)
        put("backend", backend)
        put("feature", feature)
        put("op", op)
        target?.let { put("target", it) }
        before?.let { put("before", it) }
        after?.let { put("after", it) }
        put("state", state.id)
        restoredAtMs?.let { put("restoredAt", it) }
        conflictReason?.let { put("conflictReason", it) }
        auditIntentSeq?.let { put("auditIntentSeq", it) }
        auditResultSeq?.let { put("auditResultSeq", it) }
        extra?.let { put("extra", it) }
    }

    companion object {
        fun newId(): String = "j-" + UUID.randomUUID().toString().replace("-", "").take(16)

        fun fromJson(obj: JsonValue.Obj): JournalEntry = JournalEntry(
            id = obj.requireString("id"),
            createdAtMs = obj.optLong("createdAt") ?: 0L,
            sessionId = obj.optString("sessionId") ?: "",
            backend = obj.optString("backend") ?: "",
            feature = obj.optString("feature") ?: "",
            op = obj.optString("op") ?: "",
            target = obj.fields["target"],
            before = obj.fields["before"],
            after = obj.fields["after"],
            state = JournalState.fromId(obj.optString("state")),
            restoredAtMs = obj.optLong("restoredAt"),
            conflictReason = obj.optString("conflictReason"),
            auditIntentSeq = obj.optLong("auditIntentSeq"),
            auditResultSeq = obj.optLong("auditResultSeq"),
            extra = obj.fields["extra"],
        )
    }
}

/**
 * Maps a recorded package `enabled` value to the restore op state that
 * reproduces that exact value: 0 default, 1 enabled, 2 disabled,
 * 3 disabled-user, 4 disabled-until-used.
 */
object RestoreStateMapping {
    fun enabledState(enabled: Int): String = when (enabled) {
        0 -> "default"
        1 -> "enabled"
        2 -> "disabled_exact"
        3 -> "disabled"
        4 -> "disabled_until_used"
        else -> "disabled"
    }
}

/**
 * Durable restore journal. The app is the only writer (C2) and writes the file
 * atomically via AtomicFiles with a `.bak` fallback (C13). A crash between
 * pending and applied leaves a pending entry; on the next load it becomes
 * `unknown` so the UI can show "Outcome unknown, verify".
 */
class JournalFile(private val file: File) {
    private val lock = Any()

    fun load(): List<JournalEntry> = synchronized(lock) {
        val parsed = AtomicFiles.readWithBackup(file) { text -> parseDocument(text) } ?: return emptyList()
        parsed
    }

    fun save(entries: List<JournalEntry>) {
        synchronized(lock) {
            val doc = buildJson {
                put("v", 1)
                put("entries", jsonArr(entries.map { it.toJson() }))
            }
            AtomicFiles.writeAtomic(file, Json.stringify(doc))
        }
    }

    fun upsert(entry: JournalEntry): List<JournalEntry> = synchronized(lock) {
        val entries = load().toMutableList()
        val index = entries.indexOfFirst { it.id == entry.id }
        if (index >= 0) entries[index] = entry else entries.add(entry)
        val bounded = bound(entries)
        save(bounded)
        bounded
    }

    fun find(id: String): JournalEntry? = load().firstOrNull { it.id == id }

    fun update(id: String, transform: (JournalEntry) -> JournalEntry): JournalEntry? = synchronized(lock) {
        val entries = load().toMutableList()
        val index = entries.indexOfFirst { it.id == id }
        if (index < 0) return null
        val updated = transform(entries[index])
        entries[index] = updated
        save(entries)
        updated
    }

    fun markApplied(
        id: String,
        after: JsonValue?,
        auditResultSeq: Long? = null,
        extra: JsonValue? = null,
    ): JournalEntry? = update(id) { entry ->
        entry.copy(
            state = JournalState.APPLIED,
            after = after ?: entry.after,
            auditResultSeq = auditResultSeq ?: entry.auditResultSeq,
            extra = extra ?: entry.extra,
        )
    }

    fun markFailed(id: String, reason: String?, auditResultSeq: Long? = null): JournalEntry? =
        update(id) { entry ->
            entry.copy(
                state = JournalState.FAILED,
                conflictReason = reason ?: entry.conflictReason,
                auditResultSeq = auditResultSeq ?: entry.auditResultSeq,
            )
        }

    fun markRestored(id: String, nowMs: Long = System.currentTimeMillis()): JournalEntry? =
        update(id) { entry ->
            entry.copy(state = JournalState.RESTORED, restoredAtMs = nowMs)
        }

    fun markConflict(id: String, reason: String): JournalEntry? =
        update(id) { entry -> entry.copy(state = JournalState.CONFLICT, conflictReason = reason) }

    /** Record that the result audit entry is missing without changing the outcome state. */
    fun markAuditGap(id: String, reason: String): JournalEntry? =
        update(id) { entry ->
            entry.copy(conflictReason = listOfNotNull(entry.conflictReason, reason).joinToString(" "))
        }

    /** Reconcile on app start: any pending entry from a previous broker was interrupted. */
    fun markPendingUnknown(): Int = synchronized(lock) {
        val entries = load()
        var changed = 0
        val updated = entries.map { entry ->
            if (entry.state == JournalState.PENDING) {
                changed++
                entry.copy(
                    state = JournalState.UNKNOWN,
                    conflictReason = entry.conflictReason ?: "Outcome unknown, verify live state.",
                )
            } else {
                entry
            }
        }
        if (changed > 0) save(updated)
        changed
    }

    fun all(): List<JournalEntry> = load().sortedByDescending { it.createdAtMs }

    /**
     * Bound the journal so a mutation's full-file rewrite stays far inside the
     * broker's 5 s intent-ack timeout. Keeps the newest [maxRestored] restored
     * entries and the newest [maxApplied] applied entries. Above [maxEntries],
     * drops the oldest finished entries (restored, failed, unknown, conflict)
     * first, then the oldest applied entries. Pending entries are never
     * dropped: they are in flight or waiting for reconciliation.
     */
    fun prune(
        maxRestored: Int = DEFAULT_MAX_RESTORED,
        maxEntries: Int = DEFAULT_MAX_ENTRIES,
        maxApplied: Int = DEFAULT_MAX_APPLIED,
    ): List<JournalEntry> = synchronized(lock) {
        val entries = load()
        val kept = bound(entries, maxRestored, maxEntries, maxApplied)
        if (kept.size != entries.size) save(kept)
        kept
    }

    private fun bound(
        entries: List<JournalEntry>,
        maxRestored: Int = DEFAULT_MAX_RESTORED,
        maxEntries: Int = DEFAULT_MAX_ENTRIES,
        maxApplied: Int = DEFAULT_MAX_APPLIED,
    ): List<JournalEntry> {
        var kept = entries
        val restored = kept.filter { it.state == JournalState.RESTORED }
        if (restored.size > maxRestored) {
            kept = kept.dropOldest(restored, restored.size - maxRestored) { it.restoredAtMs ?: 0L }
        }
        val applied = kept.filter { it.state == JournalState.APPLIED }
        if (applied.size > maxApplied) {
            kept = kept.dropOldest(applied, applied.size - maxApplied)
        }
        if (kept.size > maxEntries) {
            val finished = kept.filter { it.state in FINISHED_STATES }
            if (finished.isNotEmpty()) {
                kept = kept.dropOldest(finished, minOf(finished.size, kept.size - maxEntries))
            }
        }
        if (kept.size > maxEntries) {
            val remainingApplied = kept.filter { it.state == JournalState.APPLIED }
            kept = kept.dropOldest(remainingApplied, kept.size - maxEntries)
        }
        return kept
    }

    private fun List<JournalEntry>.dropOldest(
        candidates: List<JournalEntry>,
        count: Int,
        oldestFirst: (JournalEntry) -> Long = { it.createdAtMs },
    ): List<JournalEntry> {
        if (count <= 0) return this
        val drop = candidates.sortedBy(oldestFirst).take(count).map { it.id }.toSet()
        return filterNot { it.id in drop }
    }

    companion object {
        const val DEFAULT_MAX_RESTORED = 500
        const val DEFAULT_MAX_ENTRIES = 1500
        const val DEFAULT_MAX_APPLIED = 1000
        private val FINISHED_STATES = setOf(
            JournalState.RESTORED,
            JournalState.FAILED,
            JournalState.UNKNOWN,
            JournalState.CONFLICT,
        )
    }

    private fun parseDocument(text: String): List<JournalEntry> {
        val root = try {
            Json.parse(text).obj("journal")
        } catch (error: JsonException) {
            throw error
        }
        val arr = root.fields["entries"] as? JsonValue.Arr ?: return emptyList()
        return arr.items.map { item ->
            JournalEntry.fromJson(item.obj("entry"))
        }
    }
}

data class BridgeCapabilities(
    val rootUid: Boolean,
    val capEff: Long,
    val mountNamespaceShared: Boolean,
    val tarSelinux: Boolean,
    val stagingProbeOk: Boolean,
    val defaultStateSupported: Boolean,
    val backupRestoreAvailable: Boolean,
    val backupBlockReason: String? = null,
) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("rootUid", rootUid)
        put("capEff", capEff)
        put("mountNamespaceShared", mountNamespaceShared)
        put("tarSelinux", tarSelinux)
        put("stagingProbeOk", stagingProbeOk)
        put("defaultStateSupported", defaultStateSupported)
        put("backupRestoreAvailable", backupRestoreAvailable)
        backupBlockReason?.let { put("backupBlockReason", it) }
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): BridgeCapabilities = BridgeCapabilities(
            rootUid = obj.fields["rootUid"] == JsonValue.Bool(true),
            capEff = obj.optLong("capEff") ?: 0L,
            mountNamespaceShared = obj.fields["mountNamespaceShared"] == JsonValue.Bool(true),
            tarSelinux = obj.fields["tarSelinux"] == JsonValue.Bool(true),
            stagingProbeOk = obj.fields["stagingProbeOk"] == JsonValue.Bool(true),
            defaultStateSupported = obj.fields["defaultStateSupported"] == JsonValue.Bool(true),
            backupRestoreAvailable = obj.fields["backupRestoreAvailable"] == JsonValue.Bool(true),
            backupBlockReason = obj.optString("backupBlockReason"),
        )
    }
}

data class BackendInfo(
    val uid: Int,
    val gid: Int,
    val backend: String,
    val transport: String,
) {
    val label: String
        get() = when (backend) {
            "root" -> "Root (UID 0)"
            "shell" -> "Shell (UID 2000)"
            else -> "UID $uid"
        }
}

object CapabilityProbe {
    const val CAP_CHOWN = 0
    const val CAP_DAC_OVERRIDE = 1
    const val CAP_FOWNER = 3
    const val CAP_SETUID = 7
    const val CAP_SETGID = 6
    const val CAP_SYS_ADMIN = 21

    fun parseCapEff(procStatus: String): Long {
        val line = procStatus.lineSequence().firstOrNull { it.startsWith("CapEff:") } ?: return 0L
        val hex = line.substringAfter(':').trim().removePrefix("0x").removePrefix("0X")
        if (hex.isEmpty() || hex.length > 16 || !hex.all { it in "0123456789abcdefABCDEF" }) return 0L
        return hex.toLongOrNull(16) ?: 0L
    }

    fun has(capEff: Long, cap: Int): Boolean = (capEff shr cap) and 1L == 1L

    fun evaluate(
        uid: Int,
        capEff: Long,
        mountNamespaceShared: Boolean,
        tarSelinux: Boolean,
        stagingProbeOk: Boolean,
        defaultStateSupported: Boolean,
        mountNsDetail: String? = null,
    ): BridgeCapabilities {
        val rootUid = uid == 0
        val hasDacOverride = has(capEff, CAP_DAC_OVERRIDE)
        val hasChown = has(capEff, CAP_CHOWN)
        val hasFowner = has(capEff, CAP_FOWNER)
        val canWriteOthers = hasDacOverride && hasChown && hasFowner
        val reason = when {
            !rootUid -> "App data backup needs root (UID 0). The shell bridge cannot read other apps' private data."
            !canWriteOthers -> "The broker lacks the capabilities needed to change app data ownership (CAP_CHOWN/CAP_DAC_OVERRIDE/CAP_FOWNER)."
            !mountNamespaceShared -> "MOUNT_NS_ISOLATED: the broker mount namespace differs from init; backup and restore are disabled." +
                (mountNsDetail?.let { " ($it)" } ?: "")
            !tarSelinux -> "This device's tar does not support --selinux/--numeric-owner; backup and restore are disabled."
            !stagingProbeOk -> "The broker staging capability probe failed (could not set ownership/labels in temporary storage)."
            else -> null
        }
        return BridgeCapabilities(
            rootUid = rootUid,
            capEff = capEff,
            mountNamespaceShared = mountNamespaceShared,
            tarSelinux = tarSelinux,
            stagingProbeOk = stagingProbeOk,
            defaultStateSupported = defaultStateSupported,
            backupRestoreAvailable = reason == null,
            backupBlockReason = reason,
        )
    }
}
