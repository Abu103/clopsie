package org.clopsie.app.recording

import androidx.compose.runtime.Immutable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.clopsie.app.privilege.EffectiveBackend

/** Configuration chosen on the Record screen for one take. */
@Immutable
data class RecordingConfig(
    val profile: RecordingProfile,
    val microphone: Boolean,
    val backend: EffectiveBackend = EffectiveBackend.MEDIA_PROJECTION,
)

/** A finished recording in the local library index. */
@Immutable
data class RecordingEntry(
    val id: String,
    val displayName: String,
    val createdAtMs: Long,
    val durationMs: Long,
    val sizeBytes: Long,
    val width: Int,
    val height: Int,
    val profile: String,
    val hasAudio: Boolean,
    val mediaUri: String,
    val filePath: String?,
    val sidecarDir: String,
    val sha256: String,
    val warnings: List<String> = emptyList(),
    /** Effective backend id ("media_projection", "shizuku" or "root"). */
    val backendId: String = EffectiveBackend.MEDIA_PROJECTION.id,
    /**
     * Absolute paths of chained segment files beyond part 1, in bundle order.
     * Part 1 is [filePath] (or the MediaStore item when [filePath] is null).
     */
    val segmentFiles: List<String> = emptyList(),
)

sealed interface RecordingUiState {
    data object Idle : RecordingUiState
    data class Starting(val config: RecordingConfig) : RecordingUiState
    data class Recording(
        val recordingId: String,
        val startedAtMs: Long,
        val config: RecordingConfig,
        val hasAudio: Boolean,
    ) : RecordingUiState
    data class Stopping(
        val recordingId: String,
        val startedAtMs: Long,
    ) : RecordingUiState
    data class Saved(val entry: RecordingEntry) : RecordingUiState
    data class Error(val message: String) : RecordingUiState
}

/** Shared between the record screen and the recording foreground service. */
class RecordingStateStore {
    private val _state = MutableStateFlow<RecordingUiState>(RecordingUiState.Idle)
    val state: StateFlow<RecordingUiState> = _state.asStateFlow()

    fun update(value: RecordingUiState) {
        _state.value = value
    }

    fun clearFinished() {
        val current = _state.value
        if (current is RecordingUiState.Saved || current is RecordingUiState.Error) {
            _state.value = RecordingUiState.Idle
        }
    }
}
