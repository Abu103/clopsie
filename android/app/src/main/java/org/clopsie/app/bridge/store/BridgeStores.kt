package org.clopsie.app.bridge.store

import android.content.Context
import android.content.SharedPreferences
import android.os.StatFs
import java.io.File
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.bridge.AuditChainVerifier
import org.clopsie.app.bridge.AuditDraft
import org.clopsie.app.bridge.AuditEntry
import org.clopsie.app.bridge.AuditLogFile
import org.clopsie.app.bridge.AuditVerification
import org.clopsie.app.bridge.JournalEntry
import org.clopsie.app.bridge.JournalFile
import org.clopsie.app.bridge.JournalState
import org.clopsie.app.bridge.redact.Redactor
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.asLong
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.obj
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString

class AuditStore(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val logFile = AuditLogFile(File(appContext.filesDir, "su-bridge"))
    private val _entries = MutableStateFlow<List<AuditEntry>>(emptyList())
    val entries: StateFlow<List<AuditEntry>> = _entries.asStateFlow()

    init {
        scope.launch { reload() }
    }

    @Synchronized
    fun reload() {
        _entries.value = try {
            logFile.readAll().sortedByDescending { it.seq }.take(MAX_UI_ENTRIES)
        } catch (_: Exception) {
            emptyList()
        }
    }

    @Synchronized
    fun append(draft: AuditDraft): AuditEntry? = try {
        val entry = logFile.append(draft)
        _entries.value = (listOf(entry) + _entries.value)
            .distinctBy { it.seq }
            .sortedByDescending { it.seq }
            .take(MAX_UI_ENTRIES)
        entry
    } catch (_: Exception) {
        null
    }

    fun verify(): AuditVerification = try {
        logFile.verifyAll()
    } catch (error: Exception) {
        AuditVerification(false, 0, null, error.message)
    }

    fun allEntriesForExport(): List<AuditEntry> = try {
        logFile.readAll()
    } catch (_: Exception) {
        emptyList()
    }

    @Synchronized
    fun export(): File? = try {
        val dir = File(appContext.filesDir, "su-bridge/exports")
        dir.mkdirs()
        val stamp = Instant.ofEpochMilli(System.currentTimeMillis()).toString()
            .replace(":", "-")
            .replace(".", "-")
        val dest = File(dir, "clopsie-audit-$stamp.jsonl")
        logFile.exportTo(dest)
        dest
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun clear(): Boolean = try {
        for (index in 0..3) {
            val file = logFile.fileFor(index)
            if (file.exists()) file.delete()
            val backup = AtomicFiles.backupFileFor(file)
            if (backup.exists()) backup.delete()
        }
        _entries.value = emptyList()
        true
    } catch (_: Exception) {
        false
    }

    fun exportsDir(): File = File(appContext.filesDir, "su-bridge/exports").apply { mkdirs() }

    companion object {
        const val MAX_UI_ENTRIES = 1000
    }
}

class JournalStore(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val file = JournalFile(File(appContext.filesDir, "su-bridge/journal.json"))
    private val _entries = MutableStateFlow<List<JournalEntry>>(emptyList())
    val entries: StateFlow<List<JournalEntry>> = _entries.asStateFlow()

    init {
        scope.launch { reload() }
    }

    @Synchronized
    fun reload() {
        _entries.value = try {
            // Bound the file before any mutation rewrites it under the intent timeout.
            file.prune().sortedByDescending { it.createdAtMs }
        } catch (_: Exception) {
            emptyList()
        }
    }

    @Synchronized
    fun beginPending(entry: JournalEntry): Boolean = try {
        file.upsert(entry)
        refresh()
        true
    } catch (_: Exception) {
        false
    }

    @Synchronized
    fun updateAuditIntentSeq(id: String, seq: Long): JournalEntry? = try {
        val updated = file.update(id) { it.copy(auditIntentSeq = seq) }
        refresh()
        updated
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun markApplied(
        id: String,
        after: JsonValue?,
        auditResultSeq: Long? = null,
        extra: JsonValue? = null,
    ): JournalEntry? = try {
        val updated = file.markApplied(id, after, auditResultSeq, extra)
        refresh()
        updated
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun markFailed(id: String, reason: String?, auditResultSeq: Long? = null): JournalEntry? = try {
        val updated = file.markFailed(id, reason, auditResultSeq)
        refresh()
        updated
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun markRestored(id: String): JournalEntry? = try {
        val updated = file.markRestored(id)
        refresh()
        updated
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun markConflict(id: String, reason: String): JournalEntry? = try {
        val updated = file.markConflict(id, reason)
        refresh()
        updated
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun markAuditGap(id: String, reason: String): JournalEntry? = try {
        val updated = file.markAuditGap(id, reason)
        refresh()
        updated
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun markPendingUnknown(): Int = try {
        val changed = file.markPendingUnknown()
        if (changed > 0) refresh()
        changed
    } catch (_: Exception) {
        0
    }

    private fun refresh() {
        _entries.value = file.all()
    }
}

data class BackupMeta(
    val id: String,
    val packageName: String,
    val versionCode: Long,
    val appId: Int,
    val userId: Int,
    val createdAtMs: Long,
    val archiveSize: Long,
    val sha256: String,
    val estimatedBytes: Long,
    val rootContext: String,
    val backendUid: Int,
    val fileName: String,
) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("id", id)
        put("package", packageName)
        put("versionCode", versionCode)
        put("appId", appId)
        put("userId", userId)
        put("createdAt", createdAtMs)
        put("archiveSize", archiveSize)
        put("sha256", sha256)
        put("estimatedBytes", estimatedBytes)
        put("rootContext", rootContext)
        put("backendUid", backendUid)
        put("fileName", fileName)
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): BackupMeta = BackupMeta(
            id = obj.requireString("id"),
            packageName = obj.requireString("package"),
            versionCode = obj.optLong("versionCode") ?: 0L,
            appId = obj.optLong("appId")?.toInt() ?: 0,
            userId = obj.optLong("userId")?.toInt() ?: 0,
            createdAtMs = obj.optLong("createdAt") ?: 0L,
            archiveSize = obj.optLong("archiveSize") ?: 0L,
            sha256 = obj.optString("sha256") ?: "",
            estimatedBytes = obj.optLong("estimatedBytes") ?: 0L,
            rootContext = obj.optString("rootContext") ?: "",
            backendUid = obj.optLong("backendUid")?.toInt() ?: 0,
            fileName = obj.requireString("fileName"),
        )
    }
}

class BackupStore(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val rootDir = File(appContext.filesDir, "su-bridge/backups")
    private val indexFile = File(rootDir, "index.json")
    private val _backups = MutableStateFlow<List<BackupMeta>>(emptyList())
    val backups: StateFlow<List<BackupMeta>> = _backups.asStateFlow()

    init {
        scope.launch { reload() }
    }

    @Synchronized
    fun reload() {
        _backups.value = try {
            readIndex().sortedByDescending { it.createdAtMs }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun newBackupId(): String =
        "b-" + Instant.ofEpochMilli(System.currentTimeMillis()).toString().replace(":", "").replace("-", "").replace(".", "")
            .take(14) + "-" + UUID.randomUUID().toString().take(6)

    fun partFile(id: String): File {
        rootDir.mkdirs()
        return File(rootDir, "$id.tar.gz.part")
    }

    fun archiveFile(meta: BackupMeta): File = File(rootDir, meta.fileName)

    fun archiveFileForId(id: String): File? = _backups.value.firstOrNull { it.id == id }?.let { archiveFile(it) }

    @Synchronized
    fun commit(meta: BackupMeta, part: File): BackupMeta? = try {
        val target = File(rootDir, meta.fileName)
        if (!part.isFile) return null
        if (target.exists()) target.delete()
        val moved = part.renameTo(target)
        if (!moved) {
            part.copyTo(target, overwrite = true)
            part.delete()
        }
        val list = readIndex().filterNot { it.id == meta.id } + meta
        writeIndex(list)
        _backups.value = list.sortedByDescending { it.createdAtMs }
        meta
    } catch (_: Exception) {
        try {
            part.delete()
        } catch (_: Exception) {
            // ignore
        }
        null
    }

    @Synchronized
    fun discardPart(part: File) {
        try {
            if (part.isFile) part.delete()
        } catch (_: Exception) {
            // ignore
        }
    }

    @Synchronized
    fun delete(id: String): Boolean = try {
        val list = readIndex()
        val meta = list.firstOrNull { it.id == id }
        if (meta != null) {
            val file = File(rootDir, meta.fileName)
            if (file.exists()) file.delete()
        }
        val kept = list.filterNot { it.id == id }
        writeIndex(kept)
        _backups.value = kept.sortedByDescending { it.createdAtMs }
        true
    } catch (_: Exception) {
        false
    }

    fun freeBytes(): Long = try {
        @Suppress("DEPRECATION")
        val stat = StatFs(appContext.filesDir.absolutePath)
        stat.availableBytes
    } catch (_: Exception) {
        0L
    }

    private fun readIndex(): List<BackupMeta> {
        if (!indexFile.isFile) return emptyList()
        return try {
            val root = Json.parse(indexFile.readText()).obj("backups")
            val arr = root.fields["entries"] as? JsonValue.Arr ?: return emptyList()
            arr.items.mapNotNull { item ->
                try {
                    BackupMeta.fromJson(item.obj("backup"))
                } catch (_: Exception) {
                    null
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun writeIndex(entries: List<BackupMeta>) {
        rootDir.mkdirs()
        val doc = buildJson {
            put("v", 1)
            put("entries", jsonArr(entries.map { it.toJson() }))
        }
        AtomicFiles.writeAtomic(indexFile, Json.stringify(doc))
    }

    companion object {
        const val FREE_SPACE_MARGIN_BYTES = 512L * 1024 * 1024
        const val MAX_ARCHIVE_BYTES = 4L * 1024 * 1024 * 1024

        fun sha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            file.inputStream().use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                }
            }
            return digest.digest().let { bytes ->
                val out = StringBuilder(bytes.size * 2)
                for (b in bytes) {
                    val v = b.toInt() and 0xFF
                    out.append("0123456789abcdef"[v ushr 4])
                    out.append("0123456789abcdef"[v and 0x0F])
                }
                out.toString()
            }
        }
    }
}

data class ReportMeta(
    val id: String,
    val source: String,
    val filter: String?,
    val createdAtMs: Long,
    val sizeBytes: Long,
    val truncated: Boolean,
    val redactionCounts: Map<String, Int>,
    val backendUid: Int,
    val fileName: String,
    val label: String,
) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("id", id)
        put("source", source)
        filter?.let { put("filter", it) }
        put("createdAt", createdAtMs)
        put("sizeBytes", sizeBytes)
        put("truncated", truncated)
        put("redactionCounts", buildJson {
            for ((key, value) in redactionCounts) put(key, value)
        })
        put("backendUid", backendUid)
        put("fileName", fileName)
        put("label", label)
    }

    companion object {
        fun fromJson(obj: JsonValue.Obj): ReportMeta {
            val counts = LinkedHashMap<String, Int>()
            obj.fields["redactionCounts"]?.let { raw ->
                if (raw is JsonValue.Obj) {
                    for ((key, value) in raw.fields) {
                        (value as? JsonValue.Num)?.asLong()?.toInt()?.let { counts[key] = it }
                    }
                }
            }
            return ReportMeta(
                id = obj.requireString("id"),
                source = obj.requireString("source"),
                filter = obj.optString("filter"),
                createdAtMs = obj.optLong("createdAt") ?: 0L,
                sizeBytes = obj.optLong("sizeBytes") ?: 0L,
                truncated = obj.optBoolean("truncated") ?: false,
                redactionCounts = counts,
                backendUid = obj.optLong("backendUid")?.toInt() ?: 0,
                fileName = obj.requireString("fileName"),
                label = obj.optString("label") ?: "",
            )
        }
    }
}

class LogReportStore(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val rootDir = File(appContext.filesDir, "su-bridge/reports")
    private val indexFile = File(rootDir, "index.json")
    private val _reports = MutableStateFlow<List<ReportMeta>>(emptyList())
    val reports: StateFlow<List<ReportMeta>> = _reports.asStateFlow()

    init {
        scope.launch { reload() }
    }

    @Synchronized
    fun reload() {
        _reports.value = try {
            readIndex().sortedByDescending { it.createdAtMs }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun fileFor(meta: ReportMeta): File = File(rootDir, meta.fileName)

    fun readReport(meta: ReportMeta): String = try {
        fileFor(meta).readText()
    } catch (_: Exception) {
        ""
    }

    @Synchronized
    fun save(
        source: String,
        label: String,
        filter: String?,
        rawText: String,
        truncatedInput: Boolean,
        backendUid: Int,
    ): ReportMeta? = try {
        rootDir.mkdirs()
        val redacted = Redactor().redactText(rawText)
        val truncated = truncatedInput || redacted.truncatedLines > 0
        val id = "r-" + UUID.randomUUID().toString().replace("-", "").take(12)
        val fileName = "$id.txt"
        val content = redacted.text
        AtomicFiles.writeAtomic(File(rootDir, fileName), content)
        val meta = ReportMeta(
            id = id,
            source = source,
            filter = filter,
            createdAtMs = System.currentTimeMillis(),
            sizeBytes = content.toByteArray(Charsets.UTF_8).size.toLong(),
            truncated = truncated,
            redactionCounts = redacted.counts,
            backendUid = backendUid,
            fileName = fileName,
            label = label,
        )
        val list = readIndex().filterNot { it.id == id } + meta
        writeIndex(list)
        _reports.value = list.sortedByDescending { it.createdAtMs }
        meta
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun delete(id: String): Boolean = try {
        val list = readIndex()
        list.firstOrNull { it.id == id }?.let { meta ->
            val file = File(rootDir, meta.fileName)
            if (file.exists()) file.delete()
        }
        val kept = list.filterNot { it.id == id }
        writeIndex(kept)
        _reports.value = kept.sortedByDescending { it.createdAtMs }
        true
    } catch (_: Exception) {
        false
    }

    private fun readIndex(): List<ReportMeta> {
        if (!indexFile.isFile) return emptyList()
        return try {
            val root = Json.parse(indexFile.readText()).obj("reports")
            val arr = root.fields["entries"] as? JsonValue.Arr ?: return emptyList()
            arr.items.mapNotNull { item ->
                try {
                    ReportMeta.fromJson(item.obj("report"))
                } catch (_: Exception) {
                    null
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun writeIndex(entries: List<ReportMeta>) {
        rootDir.mkdirs()
        val doc = buildJson {
            put("v", 1)
            put("entries", jsonArr(entries.map { it.toJson() }))
        }
        AtomicFiles.writeAtomic(indexFile, Json.stringify(doc))
    }
}

class PowerSettings(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val prefs: SharedPreferences by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }
    private val _ackVersion = MutableStateFlow(0)
    val ackVersion: StateFlow<Int> = _ackVersion.asStateFlow()

    init {
        scope.launch {
            _ackVersion.value = try {
                prefs.getInt(KEY_ACK_VERSION, 0)
            } catch (_: Exception) {
                0
            }
        }
    }

    fun currentAckVersion(): Int = try {
        prefs.getInt(KEY_ACK_VERSION, 0)
    } catch (_: Exception) {
        0
    }

    fun setAckVersion(version: Int) {
        _ackVersion.value = version
        try {
            prefs.edit().putInt(KEY_ACK_VERSION, version).apply()
        } catch (_: Exception) {
            // keep in-memory value
        }
    }

    fun resetAck() = setAckVersion(0)

    companion object {
        private const val PREFS_NAME = "clopsie_power"
        private const val KEY_ACK_VERSION = "ack_version"
        const val CURRENT_ACK_VERSION = 1
    }
}
