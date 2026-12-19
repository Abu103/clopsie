package org.clopsie.app.recording

/** Tracks whether a recording destination was published to MediaStore/storage. */
class RecordingPublishState {
    @Volatile
    var published: Boolean = false
        private set

    fun markPublished() {
        published = true
    }

    /** A published MP4 must never be discarded by cleanup/abort paths. */
    fun canDiscard(): Boolean = !published
}

/** What a recording destination must expose for safe finalization. */
interface RecordingPublishTarget {
    val isPublished: Boolean
    fun seal()
    fun sizeBytes(): Long
    fun sha256Hex(): String
    fun shareUriString(): String
    fun filePath(): String?
    fun publish(): Boolean

    /** Deletes only an unpublished output; returns true when discarded. */
    fun discardUnpublished(): Boolean
}

data class RecordingFinalizeResult(
    val published: Boolean,
    val mediaUri: String,
    val filePath: String?,
    val sizeBytes: Long,
    val sha256: String,
    val warnings: List<String>,
)

/**
 * Safe finalization order: seal the writer, hash and size the video, write
 * sidecars while the video is still safe, then publish. A sidecar failure adds
 * a warning and never aborts or deletes the video. A published output is never
 * discarded.
 */
object RecordingFinalization {
    fun finalize(
        target: RecordingPublishTarget,
        warnings: List<String>,
        writeSidecars: () -> Unit,
    ): RecordingFinalizeResult {
        val allWarnings = ArrayList(warnings)
        try {
            target.seal()
        } catch (error: Exception) {
            allWarnings.add("The video writer did not close cleanly: ${error.message ?: error.javaClass.simpleName}")
        }
        var sizeBytes = runCatching { target.sizeBytes() }.getOrDefault(0L)
        var sha256 = runCatching { target.sha256Hex() }.getOrDefault("")

        try {
            writeSidecars()
        } catch (error: Exception) {
            allWarnings.add(
                "The video was kept, but its sidecars could not be written: " +
                    (error.message ?: error.javaClass.simpleName),
            )
        }

        var published = target.isPublished
        if (!published) {
            published = try {
                target.publish()
            } catch (error: Exception) {
                allWarnings.add(
                    "The video was kept, but publication failed: " +
                        (error.message ?: error.javaClass.simpleName),
                )
                false
            }
            if (!published) {
                allWarnings.add("The video was kept, but MediaStore publication did not finish cleanly.")
            }
        }
        if (sizeBytes <= 0L) {
            sizeBytes = runCatching { target.sizeBytes() }.getOrDefault(0L)
        }
        if (sha256.isBlank()) {
            sha256 = try {
                target.sha256Hex()
            } catch (error: Exception) {
                allWarnings.add("Could not hash recording video: ${error.message ?: error.javaClass.simpleName}")
                ""
            }
        }
        val mediaUri = runCatching { target.shareUriString() }.getOrDefault("")
        val filePath = target.filePath()
        return RecordingFinalizeResult(
            published = published,
            mediaUri = mediaUri,
            filePath = filePath,
            sizeBytes = sizeBytes,
            sha256 = sha256,
            warnings = allWarnings,
        )
    }
}
