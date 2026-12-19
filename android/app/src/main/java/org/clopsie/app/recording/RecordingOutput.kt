package org.clopsie.app.recording

import android.content.ContentValues
import android.content.Context
import android.media.MediaRecorder
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException

/**
 * Where one recording's MP4 is written. Android 10+ records directly into a
 * pending MediaStore Movies/Clopsie item; older releases write to app-owned
 * external storage and are indexed by MediaScanner, shared through FileProvider.
 */
class RecordingOutput private constructor(
    private val context: Context,
    val recordingId: String,
    val mediaStoreUri: Uri?,
    val file: File?,
    private val descriptor: ParcelFileDescriptor?,
) : RecordingPublishTarget {
    private var descriptorClosed = false
    private val publishState = RecordingPublishState()

    override val isPublished: Boolean
        get() = publishState.published

    fun configureRecorder(recorder: MediaRecorder) {
        val pfd = descriptor
        if (pfd != null) {
            recorder.setOutputFile(pfd.fileDescriptor)
        } else {
            val target = file ?: throw IOException("Recording output has no destination")
            recorder.setOutputFile(target.absolutePath)
        }
    }

    /**
     * Copy an already-written video file (privileged `screenrecord` part 1)
     * into this output. Call [finish] afterwards to publish it.
     */
    fun copyIn(source: File) {
        val pfd = descriptor
        if (pfd != null) {
            try {
                ParcelFileDescriptor.AutoCloseOutputStream(pfd).use { target ->
                    source.inputStream().use { input -> input.copyTo(target) }
                    try {
                        target.fd.sync()
                    } catch (_: Exception) {
                        // sync is best effort
                    }
                }
            } finally {
                // AutoCloseOutputStream already closed the descriptor.
                descriptorClosed = true
            }
        } else {
            val target = file ?: throw IOException("Recording output has no destination")
            source.copyTo(target, overwrite = true)
        }
    }

    /** Close the writer without publishing; safe to call repeatedly. */
    override fun seal() {
        try {
            if (!descriptorClosed) descriptor?.close()
        } catch (_: Exception) {
            // ignore close failure; hashing/publishing can still be attempted
        } finally {
            descriptorClosed = true
        }
    }

    /** Close the writer and publish the MediaStore item. Returns true if published. */
    override fun publish(): Boolean {
        if (publishState.published) return true
        seal()
        val uri = mediaStoreUri
        if (uri != null) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
            val values = ContentValues().apply {
                put(MediaStore.Video.Media.IS_PENDING, 0)
            }
            return try {
                val published = context.contentResolver.update(uri, values, null, null) > 0
                if (published) publishState.markPublished()
                published
            } catch (_: Exception) {
                false
            }
        }
        val target = file
        if (target != null && target.isFile) {
            try {
                MediaScannerConnection.scanFile(
                    context,
                    arrayOf(target.absolutePath),
                    arrayOf("video/mp4"),
                    null,
                )
            } catch (_: Exception) {
                // Media scan is best effort on Android 8-9.
            }
            publishState.markPublished()
            return true
        }
        return false
    }

    /** Close writer and publish; kept for callers that do not use RecordingFinalization. */
    fun finish(): Boolean = publish()

    /**
     * Delete only an unpublished output. A published MP4 is never deleted: a
     * late sidecar or library failure must keep the user's video.
     */
    fun abort(): Boolean = discardUnpublished()

    override fun discardUnpublished(): Boolean {
        if (!publishState.canDiscard()) return false
        seal()
        val uri = mediaStoreUri
        if (uri != null) {
            try {
                context.contentResolver.delete(uri, null, null)
            } catch (_: Exception) {
                // ignore
            }
        }
        try {
            file?.delete()
        } catch (_: Exception) {
            // ignore
        }
        return true
    }

    override fun shareUriString(): String {
        val uri = mediaStoreUri
        if (uri != null) return uri.toString()
        val target = file ?: return ""
        return try {
            FileProvider.getUriForFile(context, "${context.packageName}.files", target).toString()
        } catch (_: Exception) {
            ""
        }
    }

    override fun filePath(): String? = file?.absolutePath

    override fun sizeBytes(): Long {
        val target = file
        if (target != null) return target.length()
        val uri = mediaStoreUri ?: return 0L
        try {
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                if (afd.length >= 0) return afd.length
            }
        } catch (_: Exception) {
            // fall through to counting bytes
        }
        var total = 0L
        try {
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = stream.read(buffer)
                    if (read < 0) break
                    total += read
                }
            }
        } catch (_: Exception) {
            return 0L
        }
        return total
    }

    override fun sha256Hex(): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        val target = file
        if (target != null) {
            target.inputStream().use { stream ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = stream.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                }
            }
        } else {
            val uri = mediaStoreUri ?: return ""
            context.contentResolver.openInputStream(uri)?.use { stream ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = stream.read(buffer)
                    if (read < 0) break
                    digest.update(buffer, 0, read)
                }
            } ?: return ""
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    companion object {
        fun create(context: Context, recordingId: String, displayName: String): RecordingOutput {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val resolver = context.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.Video.Media.DISPLAY_NAME, displayName)
                    put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
                    put(
                        MediaStore.Video.Media.RELATIVE_PATH,
                        Environment.DIRECTORY_MOVIES + "/Clopsie",
                    )
                    put(MediaStore.Video.Media.IS_PENDING, 1)
                }
                val uri = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values)
                    ?: throw IOException("Could not create a MediaStore entry for the recording")
                val descriptor = try {
                    resolver.openFileDescriptor(uri, "w")
                        ?: throw IOException("Could not open MediaStore output")
                } catch (error: Exception) {
                    try {
                        resolver.delete(uri, null, null)
                    } catch (_: Exception) {
                        // ignore
                    }
                    throw error
                }
                return RecordingOutput(context, recordingId, uri, null, descriptor)
            }
            val base = context.getExternalFilesDir(Environment.DIRECTORY_MOVIES) ?: context.filesDir
            val directory = File(base, "Clopsie").apply { mkdirs() }
            val file = File(directory, displayName)
            return RecordingOutput(context, recordingId, null, file, null)
        }
    }
}
