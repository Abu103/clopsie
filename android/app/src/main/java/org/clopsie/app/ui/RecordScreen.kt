@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import org.clopsie.app.AppGraph
import org.clopsie.app.core.Formats
import org.clopsie.app.recording.RecordingConfig
import org.clopsie.app.recording.RecordingProfile
import org.clopsie.app.recording.RecordingShare
import org.clopsie.app.recording.RecordingUiState
import org.clopsie.app.recording.ScreenRecordingService

@Composable
fun RecordScreen(graph: AppGraph) {
    val context = LocalContext.current
    val state by graph.recordingState.state.collectAsStateWithLifecycle()
    val settings by graph.settings.settings.collectAsStateWithLifecycle()

    var microphone by rememberSaveable { mutableStateOf(true) }
    var profileId by rememberSaveable { mutableStateOf(settings.defaultProfile.id) }
    val profile = RecordingProfile.fromId(profileId)
    var statusMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingPermissionsStart by remember { mutableStateOf(false) }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    val projectionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            try {
                ScreenRecordingService.start(
                    context = context,
                    resultCode = result.resultCode,
                    data = data,
                    config = RecordingConfig(profile, microphone),
                )
                statusMessage = null
            } catch (error: Exception) {
                statusMessage = "Could not start recorder: ${error.message ?: error.javaClass.simpleName}"
            }
        } else {
            statusMessage = "Screen capture permission was declined."
        }
    }

    val launchProjection: () -> Unit = {
        val manager = context.getSystemService(MediaProjectionManager::class.java)
        if (manager == null) {
            statusMessage = "Screen capture is unavailable on this device."
        } else {
            try {
                projectionLauncher.launch(manager.createScreenCaptureIntent())
            } catch (error: Exception) {
                statusMessage = "Could not request screen capture: ${error.message ?: error.javaClass.simpleName}"
            }
        }
    }

    val permissionsLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { result ->
        if (!pendingPermissionsStart) return@rememberLauncherForActivityResult
        pendingPermissionsStart = false
        val audioOk = !microphone ||
            result[Manifest.permission.RECORD_AUDIO] == true ||
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!audioOk) {
            statusMessage = "Microphone permission was not granted. Turn Microphone off or allow it in system settings."
        } else {
            launchProjection()
        }
    }

    val isActive = state is RecordingUiState.Starting ||
        state is RecordingUiState.Recording ||
        state is RecordingUiState.Stopping
    val controlsEnabled = !isActive
    val elapsedMs = when (val current = state) {
        is RecordingUiState.Recording -> (nowMs - current.startedAtMs).coerceAtLeast(0L)
        is RecordingUiState.Stopping -> (nowMs - current.startedAtMs).coerceAtLeast(0L)
        else -> 0L
    }

    LaunchedEffect(state) {
        if (state is RecordingUiState.Recording || state is RecordingUiState.Stopping) {
            while (true) {
                nowMs = System.currentTimeMillis()
                delay(250)
            }
        } else {
            nowMs = System.currentTimeMillis()
        }
    }

    ScreenColumn {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BrandWordmark()
            Spacer(Modifier.weight(1f))
            val (pillLabel, pillTone) = when (state) {
                is RecordingUiState.Recording -> "RECORDING" to PillTone.ERROR
                is RecordingUiState.Starting -> "STARTING" to PillTone.TERTIARY
                is RecordingUiState.Stopping -> "SAVING" to PillTone.TERTIARY
                is RecordingUiState.Saved -> "SAVED" to PillTone.PRIMARY
                is RecordingUiState.Error -> "ATTENTION" to PillTone.ERROR
                RecordingUiState.Idle -> "OFFLINE · LOCAL" to PillTone.NEUTRAL
            }
            StatusPill(pillLabel, pillTone)
        }

        ScreenTitle(
            title = "Record it. Keep it local.",
            subtitle = "H.264 MP4 capture with optional AAC microphone, saved to Movies/Clopsie with an AREC bundle sidecar.",
        )

        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = MaterialTheme.shapes.extraLarge,
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            ),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                RecordPulse(
                    recording = state is RecordingUiState.Recording,
                    isError = state is RecordingUiState.Error,
                    reducedMotion = settings.reducedMotion,
                )
                Text(
                    text = if (isActive) Formats.duration(elapsedMs) else "00:00",
                    style = MaterialTheme.typography.displayMedium,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace,
                    letterSpacing = 2.sp,
                )
                Text(
                    text = when (val current = state) {
                        is RecordingUiState.Recording -> {
                            val audio = if (current.hasAudio) "microphone on" else "silent"
                            "Recording · ${current.config.profile.label} · $audio"
                        }
                        is RecordingUiState.Starting -> "Preparing MediaProjection and MediaRecorder…"
                        is RecordingUiState.Stopping -> "Finalizing MP4, checksum, and AREC sidecars…"
                        is RecordingUiState.Saved -> "Saved to Library and Movies/Clopsie"
                        is RecordingUiState.Error -> current.message
                        RecordingUiState.Idle -> "Ready to record. Nothing leaves the device."
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    color = if (state is RecordingUiState.Error) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )

                if (state is RecordingUiState.Recording) {
                    Button(
                        onClick = {
                            try {
                                ScreenRecordingService.stop(context)
                            } catch (error: Exception) {
                                statusMessage = "Could not stop recording: ${error.message ?: error.javaClass.simpleName}"
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(58.dp),
                        shape = MaterialTheme.shapes.large,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.error,
                            contentColor = MaterialTheme.colorScheme.onError,
                        ),
                    ) {
                        Text("Stop recording", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
                    }
                } else {
                    Button(
                        onClick = {
                            statusMessage = null
                            graph.recordingState.clearFinished()
                            val missing = ArrayList<String>()
                            if (microphone && context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
                                PackageManager.PERMISSION_GRANTED
                            ) {
                                missing.add(Manifest.permission.RECORD_AUDIO)
                            }
                            if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(
                                    Manifest.permission.POST_NOTIFICATIONS,
                                ) != PackageManager.PERMISSION_GRANTED
                            ) {
                                missing.add(Manifest.permission.POST_NOTIFICATIONS)
                            }
                            if (missing.isNotEmpty()) {
                                pendingPermissionsStart = true
                                permissionsLauncher.launch(missing.toTypedArray())
                            } else {
                                launchProjection()
                            }
                        },
                        enabled = !isActive,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(58.dp),
                        shape = MaterialTheme.shapes.large,
                    ) {
                        Text(
                            text = when (state) {
                                is RecordingUiState.Starting -> "Starting…"
                                is RecordingUiState.Stopping -> "Finishing…"
                                else -> "Start recording"
                            },
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
            }
        }

        (state as? RecordingUiState.Saved)?.let { saved ->
            SectionCard(
                title = "Latest take",
                subtitle = "Saved ${Formats.localDateTime(saved.entry.createdAtMs)} · ${Formats.duration(saved.entry.durationMs)} · ${Formats.bytes(saved.entry.sizeBytes)}",
            ) {
                Text(
                    text = "${saved.entry.width}×${saved.entry.height} · ${RecordingProfile.fromId(saved.entry.profile).label}" +
                        if (saved.entry.hasAudio) " · AAC mic" else " · silent",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                for (warning in saved.entry.warnings) {
                    Text(
                        text = warning,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilledTonalButton(
                        onClick = {
                            if (!RecordingShare.share(context, saved.entry)) {
                                statusMessage = "No app could receive the share intent."
                            }
                        },
                    ) {
                        Text("Share video")
                    }
                    TextButton(onClick = { graph.recordingState.clearFinished() }) {
                        Text("Dismiss")
                    }
                }
            }
        }

        SectionCard(
            title = "Capture quality",
            subtitle = "Scaling preserves aspect ratio and rounds to even H.264 dimensions.",
        ) {
            ChoiceChips(
                options = RecordingProfile.entries.toList(),
                selected = profile,
                label = { it.label },
                onSelect = {
                    profileId = it.id
                    graph.settings.setDefaultProfile(it)
                },
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                text = "${profile.description} · up to ${profile.maxLongEdge}px long edge · ${profile.fps} fps · " +
                    "${profile.videoBitrateBps / 1_000_000} Mbps",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(
            title = "Microphone",
            subtitle = "Optional AAC audio at ${RecordingProfile.AUDIO_SAMPLE_RATE} Hz mono, ${RecordingProfile.AUDIO_BITRATE_BPS / 1000} kbps.",
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("Record microphone", style = MaterialTheme.typography.bodyLarge)
                    Text(
                        text = "Requests RECORD_AUDIO when you start with this on.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Switch(
                    checked = microphone,
                    onCheckedChange = { microphone = it },
                    enabled = controlsEnabled,
                )
            }
            Text(
                text = "Android 13+ also asks for notification permission so the recording notification and Stop action are visible.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        MessageText(statusMessage, isError = true)

        SectionCard(
            title = "What gets saved",
            subtitle = "The video stays local until you share it or send it with Link.",
        ) {
            Text(
                text = "• recording.mp4 in Movies/Clopsie (MediaStore on Android 10+, app storage on Android 8–9)\n" +
                    "• recording.arec — AREC 1.4 document with honest capture gaps\n" +
                    "• interactions.json — empty with a gap note (Android has no global pointer stream)\n" +
                    "• capture.json — profile, dimensions, codec, rotation/interruption events, warnings",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun RecordPulse(
    recording: Boolean,
    isError: Boolean,
    reducedMotion: Boolean,
) {
    val transition = rememberInfiniteTransition(label = "recordPulse")
    val pulse by transition.animateFloat(
        initialValue = if (recording && !reducedMotion) 0.45f else 1f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 900),
            repeatMode = RepeatMode.Reverse,
        ),
        label = "recordPulseAlpha",
    )
    val color = when {
        isError -> MaterialTheme.colorScheme.error
        recording -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.secondary
    }
    Canvas(modifier = Modifier.size(104.dp)) {
        val center = Offset(size.width / 2f, size.height / 2f)
        val outerRadius = size.minDimension / 2f - 6.dp.toPx()
        drawCircle(
            color = color.copy(alpha = 0.22f * pulse),
            radius = outerRadius,
            center = center,
        )
        drawCircle(
            color = color.copy(alpha = 0.75f * pulse),
            radius = outerRadius,
            center = center,
            style = Stroke(width = 3.dp.toPx()),
        )
        drawCircle(
            color = color,
            radius = size.minDimension * 0.17f * pulse,
            center = center,
        )
    }
}
