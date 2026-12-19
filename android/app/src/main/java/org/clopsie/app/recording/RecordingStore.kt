package org.clopsie.app.recording

import android.content.Context
import android.net.Uri
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.arr
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonLong
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings
import org.clopsie.app.link.PayloadSource
import org.clopsie.app.privilege.EffectiveBackend
import java.io.File
import java.io.IOException

class RecordingStore private constructor(
    private val appContext: Context?,
    private val indexFile: File,
) {
    constructor(context: Context) : this(
        context.applicationContext,
        File(context.applicationContext.filesDir, "recordings/library.json"),
    )

    constructor(indexFile: File) : this(null, indexFile)

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val loadLock = Any()

    @Volatile
    private var loadedOnce = false

    private val _recordings = MutableStateFlow<List<RecordingEntry>>(emptyList())
    val recordings: StateFlow<List<RecordingEntry>> = _recordings.asStateFlow()

    private val _loaded = MutableStateFlow(false)
    val loaded: StateFlow<Boolean> = _loaded.asStateFlow()

    init {
        scope.launch { ensureLoadedBlocking() }
    }

    /** Load the persisted index once, off the main thread. */
    internal fun ensureLoadedBlocking() {
        if (loadedOnce) return
        synchronized(loadLock) {
            if (loadedOnce) return
            _recordings.value = readIndex()
            loadedOnce = true
            _loaded.value = true
        }
    }

    /** Blocking; called from recording finalizers and Link operations off the main thread. */
    @Synchronized
    fun add(entry: RecordingEntry) {
        ensureLoadedBlocking()
        val next = (_recordings.value.filterNot { it.id == entry.id } + entry)
            .sortedByDescending { it.createdAtMs }
        _recordings.value = next
        persist(next)
    }

    /** Blocking disk work; call on Dispatchers.IO. */
    @Synchronized
    fun delete(entry: RecordingEntry) {
        ensureLoadedBlocking()
        try {
            val path = entry.filePath
            if (!path.isNullOrBlank()) {
                File(path).delete()
            }
            // Privileged recordings keep a local part-1 copy for Link bundles
            // AND publish it to MediaStore, so remove both. Pre-Android 10
            // MediaProjection entries use a FileProvider URI, which is not a
            // MediaStore item and must not be sent to a resolver delete.
            if (entry.mediaUri.startsWith("content://media/")) {
                appContext?.contentResolver?.delete(Uri.parse(entry.mediaUri), null, null)
            }
        } catch (_: Exception) {
            // The library entry still gets removed even if provider deletion fails.
        }
        // Privileged recordings keep chained segments next to part 1; remove them too.
        for (segmentPath in entry.segmentFiles) {
            try {
                val segment = File(segmentPath)
                segment.delete()
                segment.parentFile?.delete()
            } catch (_: Exception) {
                // ignore
            }
        }
        try {
            // Only remove a per-recording storage directory, never the shared
            // public Movies/Clopsie directory.
            entry.filePath?.let { path ->
                val parent = File(path).parentFile
                if (parent?.name == entry.id) parent.delete()
            }
        } catch (_: Exception) {
            // Non-empty directories are left alone by File.delete().
        }
        try {
            File(entry.sidecarDir).deleteRecursively()
        } catch (_: Exception) {
            // ignore
        }
        val next = _recordings.value.filterNot { it.id == entry.id }
        _recordings.value = next
        persist(next)
    }

    fun latest(): RecordingEntry? {
        ensureLoadedBlocking()
        return _recordings.value.firstOrNull()
    }

    fun findById(id: String): RecordingEntry? {
        ensureLoadedBlocking()
        return _recordings.value.firstOrNull { it.id == id }
    }

    fun sidecarFile(entry: RecordingEntry, name: String): File = File(entry.sidecarDir, name)

    /** Blocking disk read; call on Dispatchers.IO. */
    fun readArec(entry: RecordingEntry): String? = try {
        val file = sidecarFile(entry, "recording.arec")
        if (file.isFile) file.readText() else null
    } catch (_: Exception) {
        null
    }

    private fun persist(entries: List<RecordingEntry>) {
        try {
            val array = jsonArr(entries.map { entry ->
                buildJson {
                    put("id", entry.id)
                    put("display_name", entry.displayName)
                    put("created_at_ms", jsonLong(entry.createdAtMs))
                    put("duration_ms", jsonLong(entry.durationMs))
                    put("size_bytes", jsonLong(entry.sizeBytes))
                    put("width", entry.width)
                    put("height", entry.height)
                    put("profile", entry.profile)
                    put("has_audio", entry.hasAudio)
                    put("media_uri", entry.mediaUri)
                    entry.filePath?.let { put("file_path", it) }
                    put("sidecar_dir", entry.sidecarDir)
                    put("sha256", entry.sha256)
                    put("backend", entry.backendId)
                    put("segment_files", jsonArr(entry.segmentFiles.map { jsonString(it) }))
                    put("warnings", jsonArr(entry.warnings.map { jsonString(it) }))
                }
            })
            AtomicFiles.writeAtomic(indexFile, Json.stringify(array, pretty = true))
        } catch (_: Exception) {
            // Keep the in-memory library usable.
        }
    }

    private fun readIndex(): List<RecordingEntry> = try {
        AtomicFiles.readWithBackup(indexFile) { text -> parseIndex(text) } ?: emptyList()
    } catch (_: Exception) {
        emptyList()
    }

    private fun parseIndex(text: String): List<RecordingEntry> {
        return Json.parse(text).arr("recordings").items.map { item ->
            val obj = item.obj("recording")
            RecordingEntry(
                id = obj.requireString("id"),
                displayName = obj.requireString("display_name"),
                createdAtMs = obj.requireLong("created_at_ms"),
                durationMs = obj.requireLong("duration_ms"),
                sizeBytes = obj.requireLong("size_bytes"),
                width = (obj.optLong("width") ?: 0L).toInt(),
                height = (obj.optLong("height") ?: 0L).toInt(),
                profile = obj.optString("profile") ?: RecordingProfile.BALANCED.id,
                hasAudio = obj.optBoolean("has_audio") ?: false,
                mediaUri = obj.requireString("media_uri"),
                filePath = obj.optString("file_path"),
                sidecarDir = obj.requireString("sidecar_dir"),
                sha256 = obj.optString("sha256").orEmpty(),
                warnings = obj.fields["warnings"]?.let { value ->
                    (value as? org.clopsie.app.core.JsonValue.Arr)?.strings("warnings") ?: emptyList()
                } ?: emptyList(),
                backendId = obj.optString("backend")
                    ?: EffectiveBackend.MEDIA_PROJECTION.id,
                segmentFiles = obj.fields["segment_files"]?.let { value ->
                    (value as? org.clopsie.app.core.JsonValue.Arr)?.strings("segment_files")
                        ?: emptyList()
                } ?: emptyList(),
            )
        }.sortedByDescending { it.createdAtMs }
    }

    companion object {
        @Volatile
        private var instance: RecordingStore? = null

        fun get(context: Context): RecordingStore =
            instance ?: synchronized(this) {
                instance ?: RecordingStore(context.applicationContext).also { instance = it }
            }
    }
}

/**
 * Random-access payload for a recording's video: MediaStore content URI on
 * Android 10+, app-owned file on older releases.
 */
fun recordingVideoPayload(context: Context, entry: RecordingEntry): PayloadSource {
    val path = entry.filePath
    if (!path.isNullOrBlank()) {
        val file = File(path)
        if (!file.isFile) throw IOException("Recording video file is missing.")
        return PayloadSource(file.length()) { file.inputStream() }
    }
    val uri = Uri.parse(entry.mediaUri)
    val resolver = context.applicationContext.contentResolver
    return PayloadSource(entry.sizeBytes) {
        resolver.openInputStream(uri) ?: throw IOException("Recording video is no longer available in MediaStore.")
    }
}
