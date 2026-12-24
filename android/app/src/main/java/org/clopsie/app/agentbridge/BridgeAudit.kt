package org.clopsie.app.agentbridge

import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonLong
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.link.sanitizeDisplayText

/**
 * One action-audit record: when, which action, which peer, and how it ended.
 * Typed text, password values, node labels and error messages are deliberately
 * absent: [action] is the closed wire action name (or a control event) and
 * [code] is a closed code.
 */
data class BridgeAuditEntry(
    val timestampMs: Long,
    val action: String,
    val peer: String,
    val result: String,
    val code: String? = null,
)

/** Bounded append-only action audit with a UI path to view and clear it. */
interface BridgeAudit {
    val entries: StateFlow<List<BridgeAuditEntry>>
    fun append(entry: BridgeAuditEntry)
    fun clear()
}

private fun sanitizeAuditEntry(entry: BridgeAuditEntry): BridgeAuditEntry = BridgeAuditEntry(
    timestampMs = entry.timestampMs.coerceAtLeast(0L),
    action = sanitizeDisplayText(entry.action, maxCodePoints = 40),
    peer = sanitizeDisplayText(entry.peer, maxCodePoints = 80),
    result = sanitizeDisplayText(entry.result, maxCodePoints = 32),
    code = entry.code?.let { sanitizeDisplayText(it, maxCodePoints = 64) }?.takeIf { it.isNotEmpty() },
)

/** Pure-JVM bounded audit used by tests and as the runtime default. */
class InMemoryBridgeAudit(private val maxEntries: Int = DEFAULT_MAX_ENTRIES) : BridgeAudit {
    init {
        require(maxEntries > 0) { "maxEntries must be positive" }
    }

    private val _entries = MutableStateFlow<List<BridgeAuditEntry>>(emptyList())
    override val entries: StateFlow<List<BridgeAuditEntry>> = _entries.asStateFlow()

    @Synchronized
    override fun append(entry: BridgeAuditEntry) {
        val sanitized = sanitizeAuditEntry(entry)
        _entries.value = (_entries.value + sanitized).takeLast(maxEntries)
    }

    @Synchronized
    override fun clear() {
        _entries.value = emptyList()
    }

    companion object {
        const val DEFAULT_MAX_ENTRIES = 200
    }
}

/**
 * Bounded append-only audit persisted as JSON lines in app-private storage.
 * Appends are appended to the file; once the file reaches twice the entry
 * bound it is rewritten atomically with only the newest entries, so neither
 * memory nor disk grows without bound. Corrupt or partial lines are skipped.
 */
class BridgeAuditLog(
    private val file: File? = null,
    private val maxEntries: Int = InMemoryBridgeAudit.DEFAULT_MAX_ENTRIES,
) : BridgeAudit {
    init {
        require(maxEntries > 0) { "maxEntries must be positive" }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()

    @Volatile
    private var loaded = false

    private var fileLineCount = 0

    private val _entries = MutableStateFlow<List<BridgeAuditEntry>>(emptyList())
    override val entries: StateFlow<List<BridgeAuditEntry>> = _entries.asStateFlow()

    init {
        if (file != null) {
            scope.launch { ensureLoadedBlocking() }
        } else {
            loaded = true
        }
    }

    internal fun ensureLoadedBlocking() {
        if (loaded) return
        synchronized(lock) {
            if (loaded) return
            loadFromDisk()
        }
    }

    override fun append(entry: BridgeAuditEntry) {
        val sanitized = sanitizeAuditEntry(entry)
        synchronized(lock) {
            ensureLoadedBlocking()
            val next = (_entries.value + sanitized).takeLast(maxEntries)
            _entries.value = next
            persistAppendOrRewrite(sanitized, next)
        }
    }

    override fun clear() {
        synchronized(lock) {
            ensureLoadedBlocking()
            _entries.value = emptyList()
            fileLineCount = 0
            val target = file ?: return
            try {
                if (target.exists()) target.delete()
                val backup = AtomicFiles.backupFileFor(target)
                if (backup.exists()) backup.delete()
            } catch (_: Exception) {
                // Best effort: the in-memory audit is already empty.
            }
        }
    }

    private fun loadFromDisk() {
        val target = file
        if (target == null) {
            loaded = true
            return
        }
        val lines = try {
            if (target.isFile) target.readLines(Charsets.UTF_8) else emptyList()
        } catch (_: Exception) {
            emptyList()
        }
        fileLineCount = lines.count { it.isNotBlank() }
        _entries.value = lines.mapNotNull { parseLine(it) }.takeLast(maxEntries)
        loaded = true
    }

    private fun persistAppendOrRewrite(entry: BridgeAuditEntry, all: List<BridgeAuditEntry>) {
        val target = file ?: return
        try {
            if (fileLineCount >= maxEntries * 2) {
                AtomicFiles.writeAtomic(target, all.joinToString("") { encodeLine(it) + "\n" })
                fileLineCount = all.size
            } else {
                val parent = target.absoluteFile.parentFile
                if (parent != null && !parent.exists()) parent.mkdirs()
                target.appendText(encodeLine(entry) + "\n", Charsets.UTF_8)
                fileLineCount++
            }
        } catch (_: Exception) {
            // Keeping the in-memory audit is still useful for this session.
        }
    }

    private fun encodeLine(entry: BridgeAuditEntry): String = Json.stringify(
        buildJson {
            put("ts", jsonLong(entry.timestampMs))
            put("action", entry.action)
            put("peer", entry.peer)
            put("result", entry.result)
            entry.code?.let { put("code", it) }
        },
    )

    private fun parseLine(line: String): BridgeAuditEntry? {
        if (line.isBlank()) return null
        return try {
            val obj = Json.parse(line).obj("audit entry")
            val timestamp = obj.optLong("ts") ?: return null
            val action = obj.optString("action") ?: return null
            val peer = obj.optString("peer") ?: return null
            val result = obj.optString("result") ?: return null
            sanitizeAuditEntry(
                BridgeAuditEntry(
                    timestampMs = timestamp,
                    action = action,
                    peer = peer,
                    result = result,
                    code = obj.optString("code"),
                ),
            )
        } catch (_: Exception) {
            null
        }
    }
}
