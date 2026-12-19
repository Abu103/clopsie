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
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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
import kotlinx.coroutines.launch
import org.clopsie.app.AppGraph
import org.clopsie.app.core.Formats
import org.clopsie.app.privilege.BackendResolver
import org.clopsie.app.privilege.EffectiveBackend
import org.clopsie.app.privilege.RecordingBackendPreference
import org.clopsie.app.privilege.ShizukuStatus
import org.clopsie.app.recording.PrivilegedRecordingService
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
    val shizukuStatus by graph.privilege.shizukuStatus.collectAsStateWithLifecycle()
    val rootStatus by graph.privilege.rootStatus.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val preference = settings.recordingBackend
    val effectiveBackend = remember(preference, shizukuStatus, rootStatus) {
        BackendResolver.resolve(preference, shizukuStatus, rootStatus)
    }
    val privilegedSelected = effectiveBackend?.isPrivileged == true || preference.isPrivileged

    var microphone by rememberSaveable { mutableStateOf(true) }
    val profile = settings.defaultProfile
    var statusMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingPermissionsStart by remember { mutableStateOf(false) }
    var pendingPrivilegedBackend by remember { mutableStateOf<EffectiveBackend?>(null) }

    LaunchedEffect(preference) {
        graph.privilege.refreshShizukuAsync()
        // AUTO includes root after Shizuku, and an explicit ROOT preference
        // needs a probe; cached so this runs at most once per app process
        // unless the user forces a refresh.
        if (preference == RecordingBackendPreference.AUTO ||
            preference == RecordingBackendPreference.ROOT
        ) {
            graph.privilege.refreshRoot()
        }
    }

    val startPrivileged: (EffectiveBackend) -> Unit = { backend ->
        try {
            PrivilegedRecordingService.start(
                context,
                RecordingConfig(profile, microphone = false, backend = backend),
            )
            statusMessage = null
        } catch (error: Exception) {
            statusMessage = "Could not start privileged recorder: " +
                (error.message ?: error.javaClass.simpleName)
        }
    }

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
        val privilegedBackend = pendingPrivilegedBackend
        pendingPrivilegedBackend = null
        if (privilegedBackend != null) {
            startPrivileged(privilegedBackend)
            return@rememberLauncherForActivityResult
        }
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

    val startRecording: () -> Unit = startButton@{
        statusMessage = null
        graph.recordingState.clearFinished()
        val backend = effectiveBackend
        if (backend == null) {
            statusMessage = when (preference) {
                RecordingBackendPreference.SHIZUKU ->
                    "Shizuku is not ready (${shizukuStatus.label}). Use the fix actions above."
                RecordingBackendPreference.ROOT ->
                    "Root is not ready (${rootStatus.kind.label}). Use the fix actions above."
                else -> "No recording backend is ready."
            }
            return@startButton
        }
        val missing = ArrayList<String>()
        if (backend == EffectiveBackend.MEDIA_PROJECTION && microphone &&
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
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
            if (backend.isPrivileged) {
                pendingPrivilegedBackend = backend
                permissionsLauncher.launch(arrayOf(Manifest.permission.POST_NOTIFICATIONS))
            } else {
                pendingPermissionsStart = true
                permissionsLauncher.launch(missing.toTypedArray())
            }
        } else if (backend.isPrivileged) {
            startPrivileged(backend)
        } else {
            launchProjection()
        }
    }

    val stopRecording: () -> Unit = stopButton@{
        val recordingBackend = (state as? RecordingUiState.Recording)?.config?.backend ?: return@stopButton
        try {
            if (recordingBackend.isPrivileged) {
                PrivilegedRecordingService.stop(context)
            } else {
                ScreenRecordingService.stop(context)
            }
        } catch (error: Exception) {
            statusMessage = "Could not stop recording: ${error.message ?: error.javaClass.simpleName}"
        }
    }

    ScreenList {
        item {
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
        }

        item {
            ScreenTitle(
                title = "Record it. Keep it local.",
                subtitle = "MediaProjection with optional AAC microphone, or privileged screenrecord via " +
                    "Shizuku/root (silent). Saved to Movies/Clopsie with AREC sidecars.",
            )
        }

        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = "Effective backend",
                    style = MaterialTheme.typography.labelLarge,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                StatusPill(
                    label = (effectiveBackend?.label ?: "Needs attention").uppercase(),
                    tone = when {
                        effectiveBackend == null -> PillTone.ERROR
                        effectiveBackend.isPrivileged -> PillTone.PRIMARY
                        else -> PillTone.NEUTRAL
                    },
                )
                if (preference != RecordingBackendPreference.AUTO) {
                    StatusPill("PREFERENCE · ${preference.label.uppercase()}", PillTone.TERTIARY)
                }
            }
        }

        if (effectiveBackend == null) {
            item {
                SectionCard(
                    title = "Privileged backend is not ready",
                    subtitle = "Your saved backend is ${preference.label}. Clopsie will not silently fall back to MediaProjection.",
                ) {
                    if (preference == RecordingBackendPreference.SHIZUKU) {
                        Text(
                            text = when (shizukuStatus) {
                                ShizukuStatus.NOT_DETECTED ->
                                    "No Shizuku-compatible service was detected. Install and start Shizuku-Next " +
                                        "(recommended) or Shizuku+ (alternative), or use Sui/Rikka Shizuku which remain compatible."
                                ShizukuStatus.NOT_RUNNING ->
                                    "The Shizuku service is not running. Start it, then refresh."
                                ShizukuStatus.PERMISSION_NEEDED ->
                                    "The Shizuku service is running; grant Clopsie permission to use it."
                                ShizukuStatus.READY -> "Shizuku is ready; refresh the status."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        if (shizukuStatus == ShizukuStatus.PERMISSION_NEEDED) {
                            Button(onClick = { graph.privilege.requestShizukuPermission() }) {
                                Text("Grant Shizuku permission")
                            }
                        }
                        OutlinedButton(
                            onClick = {
                                if (!graph.privilege.openShizukuApp()) {
                                    statusMessage = "No Shizuku/Sui manager app could be opened. Start it manually, then refresh."
                                }
                            },
                        ) {
                            Text("Open Shizuku / Sui")
                        }
                        TextButton(onClick = { graph.privilege.refreshShizukuAsync() }) {
                            Text("Refresh Shizuku status")
                        }
                    } else {
                        Text(
                            text = "Root status: ${rootStatus.kind.label}. " +
                                (rootStatus.detail ?: "Check that su grants root to Clopsie."),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Button(onClick = { scope.launch { graph.privilege.refreshRoot(force = true) } }) {
                            Text("Check root again")
                        }
                    }
                    Text(
                        text = "To record with MediaProjection instead, change the recording backend in Settings.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        item {
            RecordControlCard(
                state = state,
                isActive = isActive,
                reducedMotion = settings.reducedMotion,
                onStart = startRecording,
                onStop = stopRecording,
            )
        }

        (state as? RecordingUiState.Saved)?.let { saved ->
            item {
                LatestTakeCard(
                    saved = saved,
                    onShare = {
                        if (!RecordingShare.share(context, saved.entry)) {
                            statusMessage = "No app could receive the share intent."
                        }
                    },
                    onDismiss = { graph.recordingState.clearFinished() },
                )
            }
        }

        item {
            SectionCard(
                title = "Capture quality",
                subtitle = "Scaling preserves aspect ratio and rounds to even H.264 dimensions.",
            ) {
                ChoiceChips(
                    options = RecordingProfile.entries.toList(),
                    selected = profile,
                    label = { it.label },
                    onSelect = {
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
        }

        item {
            SectionCard(
                title = "Microphone",
                subtitle = if (privilegedSelected) {
                    "Privileged screenrecord has no microphone track; this take is silent by design."
                } else {
                    "Optional AAC audio at ${RecordingProfile.AUDIO_SAMPLE_RATE} Hz mono, " +
                        "${RecordingProfile.AUDIO_BITRATE_BPS / 1000} kbps."
                },
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Record microphone", style = MaterialTheme.typography.bodyLarge)
                        Text(
                            text = if (privilegedSelected) {
                                "Unavailable with Shizuku or root screenrecord."
                            } else {
                                "Requests RECORD_AUDIO when you start with this on."
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(
                        checked = microphone && !privilegedSelected,
                        onCheckedChange = { microphone = it },
                        enabled = controlsEnabled && !privilegedSelected,
                    )
                }
                Text(
                    text = "Android 13+ also asks for notification permission so the recording notification and Stop action are visible.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        item { MessageText(statusMessage, isError = true) }

        item {
            SectionCard(
                title = "What gets saved",
                subtitle = "The video stays local until you share it or send it with Link.",
            ) {
                Text(
                    text = "• recording.mp4 in Movies/Clopsie (MediaStore on Android 10+, app storage on Android 8–9)\n" +
                        "• recording.arec — AREC 1.4 document with honest capture gaps\n" +
                        "• interactions.json — taps, long presses, swipes, scrolls, focus, and window events when " +
                        "Interaction capture or privileged raw input is active; 0 events with an honest gap note otherwise\n" +
                        "• capture.json — backend, segments, profile, dimensions, codec, events, warnings\n" +
                        "• privileged takes may chain recording-part-N.mp4 segments when a screenrecord " +
                        "invocation hits an Android per-invocation time cap; Link sends them with part 1",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun RecordControlCard(
    state: RecordingUiState,
    isActive: Boolean,
    reducedMotion: Boolean,
    onStart: () -> Unit,
    onStop: () -> Unit,
) {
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
                reducedMotion = reducedMotion,
            )
            RecordingDuration(state = state, isActive = isActive)
            Text(
                text = when (val current = state) {
                    is RecordingUiState.Recording -> {
                        val audio = when {
                            current.hasAudio -> "microphone on"
                            current.config.backend.isPrivileged -> "no mic"
                            else -> "silent"
                        }
                        "Recording · ${current.config.profile.label} · $audio · ${current.config.backend.label}"
                    }
                    is RecordingUiState.Starting ->
                        "Preparing ${current.config.backend.label}…"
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
                    onClick = onStop,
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
                    onClick = onStart,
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
}

@Composable
private fun LatestTakeCard(
    saved: RecordingUiState.Saved,
    onShare: () -> Unit,
    onDismiss: () -> Unit,
) {
    SectionCard(
        title = "Latest take",
        subtitle = "Saved ${Formats.localDateTime(saved.entry.createdAtMs)} · ${Formats.duration(saved.entry.durationMs)} · ${Formats.bytes(saved.entry.sizeBytes)}",
    ) {
        Text(
            text = "${saved.entry.width}×${saved.entry.height} · " +
                "${RecordingProfile.fromId(saved.entry.profile).label} · " +
                "${EffectiveBackend.fromId(saved.entry.backendId).label}" +
                (if (saved.entry.hasAudio) " · AAC mic" else " · silent") +
                if (saved.entry.segmentFiles.isNotEmpty()) {
                    " · ${saved.entry.segmentFiles.size + 1} segments"
                } else {
                    ""
                },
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
            FilledTonalButton(onClick = onShare) {
                Text("Share video")
            }
            TextButton(onClick = onDismiss) {
                Text("Dismiss")
            }
        }
    }
}

/** Only this text recomposes while recording; the rest of the screen stays put. */
@Composable
private fun RecordingDuration(state: RecordingUiState, isActive: Boolean) {
    val startedAtMs = when (state) {
        is RecordingUiState.Recording -> state.startedAtMs
        is RecordingUiState.Stopping -> state.startedAtMs
        else -> null
    }
    val elapsedMs by produceState(initialValue = 0L, startedAtMs) {
        if (startedAtMs == null) {
            value = 0L
            return@produceState
        }
        while (true) {
            value = (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0L)
            delay(250)
        }
    }
    Text(
        text = if (isActive) Formats.duration(elapsedMs) else "00:00",
        style = MaterialTheme.typography.displayMedium,
        fontWeight = FontWeight.Black,
        fontFamily = FontFamily.Monospace,
        letterSpacing = 2.sp,
    )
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
