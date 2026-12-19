package org.clopsie.app.recording

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.DisplayMetrics
import android.view.Display
import androidx.core.app.NotificationCompat
import org.clopsie.app.AppGraph
import org.clopsie.app.MainActivity
import org.clopsie.app.R
import org.clopsie.app.core.Formats
import org.clopsie.app.interactions.InteractionCaptureResult
import org.clopsie.app.interactions.InteractionCaptureSession
import org.clopsie.app.interactions.InteractionEvent
import org.clopsie.app.privilege.EffectiveBackend
import org.clopsie.app.privilege.PrivilegeManager
import org.clopsie.app.privilege.RemoteSegmentLedger
import org.clopsie.app.privilege.ScreenrecordCommands
import org.clopsie.app.privilege.SegmentDecisions
import org.clopsie.app.privilege.ShellQuoting
import org.clopsie.app.privilege.ShizukuStatus
import java.io.File
import java.util.UUID
import kotlin.concurrent.thread

/**
 * Foreground privileged recorder: runs the system `screenrecord` command
 * through Shizuku (shell identity) or a root shell (`su`) and finalizes the
 * take like the MediaProjection flow (MediaStore part 1 + AREC sidecars,
 * library entry, shared recording state).
 *
 * Privileged `screenrecord` has no microphone track; recordings from this
 * service always state that honestly in the UI state, AREC and capture.json.
 *
 * Root writes segment files directly into the app external-files recordings
 * directory. The Shizuku shell identity cannot reliably write there, so it
 * writes under `/sdcard/Movies/Clopsie/<id>/` and each finished segment is
 * copied into the same app directory through the privileged channel.
 *
 * If a `screenrecord` invocation ends on its own after >= 60s (a
 * per-invocation cap on some Android versions) while the user is still
 * recording, the next segment (`recording-part-N.mp4`) is chained
 * automatically. Stopping sends INT via `pkill -INT screenrecord`
 * (fallback `killall -INT screenrecord`) so the current segment finalizes.
 */
class PrivilegedRecordingService : Service() {
    private val graph: AppGraph by lazy { AppGraph.get(this) }
    private val privilege: PrivilegeManager by lazy { graph.privilege }

    private var backend: EffectiveBackend? = null
    private var recordingConfig: RecordingConfig? = null
    private var recordingId: String? = null
    private var startedAtMs: Long = 0L
    private var createdAtMs: Long = 0L
    private var screenWidth: Int = 0
    private var screenHeight: Int = 0
    private var densityDpi: Int = 0
    private var videoWidth: Int = 0
    private var videoHeight: Int = 0

    @Volatile
    private var stopRequested = false

    @Volatile
    private var stopInitiated = false

    @Volatile
    private var stopReason: String = "user"

    @Volatile
    private var terminated = false

    @Volatile
    private var currentProcess: Process? = null

    private val captureEvents = ArrayList<CaptureEvent>()
    private val warnings = ArrayList<String>()
    private var captureSession: InteractionCaptureSession? = null
    private var interactions: List<InteractionEvent> = emptyList()
    private var interactionGaps: List<String> = emptyList()
    private val captureLock = Any()

    /** Remote Shizuku segments stay on the device until each local copy is verified. */
    private val remoteSegments = RemoteSegmentLedger()

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        return when (intent.action) {
            ACTION_STOP -> {
                if (terminated || backend == null) {
                    stopSelf()
                } else {
                    requestStop("user")
                }
                START_NOT_STICKY
            }
            ACTION_START -> {
                if (terminated || recordingId != null || stopInitiated) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                // Must enter the foreground promptly after startForegroundService().
                startForegroundCompat(buildNotification("Preparing privileged screen capture…"))
                val requested = EffectiveBackend.fromId(intent.getStringExtra(EXTRA_BACKEND))
                val profile = RecordingProfile.fromId(intent.getStringExtra(EXTRA_PROFILE))
                if (!requested.isPrivileged) {
                    terminated = true
                    graph.recordingState.update(
                        RecordingUiState.Error("Privileged recording needs the Shizuku or root backend."),
                    )
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                    return START_NOT_STICKY
                }
                backend = requested
                recordingConfig = RecordingConfig(profile, microphone = false, backend = requested)
                graph.recordingState.update(RecordingUiState.Starting(recordingConfig!!))
                thread(name = "clopsie-priv-recording", isDaemon = true) {
                    runRecording()
                }
                START_NOT_STICKY
            }
            else -> {
                stopSelf()
                START_NOT_STICKY
            }
        }
    }

    override fun onDestroy() {
        if (!terminated && recordingId != null) {
            requestStop("service_destroyed")
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun requestStop(reason: String) {
        if (stopInitiated || terminated) return
        stopInitiated = true
        stopRequested = true
        stopReason = reason
        val activeId = recordingId
        if (activeId != null) {
            graph.recordingState.update(RecordingUiState.Stopping(activeId, startedAtMs))
        }
        val activeBackend = backend ?: return
        thread(name = "clopsie-priv-stop", isDaemon = true) {
            stopInteractionCapture()
            try {
                privilege.stopScreenrecord(activeBackend)
            } catch (_: Exception) {
                // Best effort: the recording loop also ends if the process dies.
            }
        }
    }

    private fun runRecording() {
        val activeBackend = backend
        if (activeBackend == null) {
            failWith("No privileged backend was selected.")
            return
        }
        val config = recordingConfig
        if (config == null) {
            failWith("No recording configuration was supplied.")
            return
        }
        try {
            // Re-verify readiness so a stale UI state cannot start a dead backend.
            val readinessFailure: String? = when (activeBackend) {
                EffectiveBackend.SHIZUKU -> {
                    privilege.refreshShizuku()
                    val status = privilege.shizukuStatus.value
                    if (status != ShizukuStatus.READY) {
                        "Shizuku is not ready (${status.label}). " +
                            "Start Shizuku/Sui or a compatible fork and grant permission, then try again."
                    } else {
                        null
                    }
                }
                EffectiveBackend.ROOT -> {
                    val root = privilege.refreshRootBlocking()
                    if (!root.isReady) {
                        "Root is not ready. ${root.detail ?: "No usable su binary was found."}"
                    } else {
                        null
                    }
                }
                EffectiveBackend.MEDIA_PROJECTION ->
                    "Privileged recording needs the Shizuku or root backend."
            }
            if (readinessFailure != null) {
                failWith(readinessFailure)
                return
            }

            val metrics = readDisplayMetrics()
            screenWidth = metrics.first
            screenHeight = metrics.second
            densityDpi = metrics.third
            val scaled = RecordingProfile.scaledSize(config.profile, screenWidth, screenHeight)
            videoWidth = scaled.first
            videoHeight = scaled.second

            val now = System.currentTimeMillis()
            createdAtMs = now
            startedAtMs = now
            val suffix = UUID.randomUUID().toString().take(4)
            val id = "clopsie-${Formats.compactTimestamp(now)}-$suffix"
            recordingId = id
            remoteSegments.reset()
            captureEvents.clear()
            warnings.clear()
            warnings.add("Privileged ${activeBackend.label} screenrecord capture has no microphone track.")

            val localDir = File(recordingsBase(), id).apply { mkdirs() }
            val remoteDir = if (activeBackend == EffectiveBackend.SHIZUKU) {
                "/sdcard/Movies/Clopsie/$id"
            } else {
                null
            }
            if (remoteDir != null) {
                val mkdir = privilege.runShell(
                    activeBackend,
                    ScreenrecordCommands.buildMkdirShell(remoteDir),
                )
                if (!mkdir.isSuccess) {
                    warnings.add(
                        "Could not create $remoteDir through Shizuku " +
                            "(exit ${mkdir.exitCode}); screenrecord may fail.",
                    )
                }
            }

            val segments = ArrayList<File>()
            var lastStderr = ""
            var index = 1
            while (!stopRequested && index <= MAX_SEGMENTS) {
                val localFile = File(localDir, SegmentDecisions.segmentFileName(index))
                val outputPath = if (remoteDir != null) {
                    "$remoteDir/${SegmentDecisions.segmentFileName(index)}"
                } else {
                    localFile.absolutePath
                }
                val spec = ScreenrecordCommands.Spec(
                    width = videoWidth,
                    height = videoHeight,
                    bitRateBps = config.profile.videoBitrateBps,
                    outputPath = outputPath,
                )
                val segmentStartedAt = System.currentTimeMillis()
                val process = try {
                    privilege.startPrivilegedProcess(
                        activeBackend,
                        ScreenrecordCommands.buildArgs(spec),
                    )
                } catch (error: Exception) {
                    if (index == 1) throw error
                    warnings.add(
                        "Could not start screenrecord segment $index: " +
                            (error.message ?: error.javaClass.simpleName),
                    )
                    break
                }
                currentProcess = process
                if (stopRequested) {
                    // The stop request raced with this segment's launch (pkill
                    // may have run before screenrecord appeared). Signal again.
                    thread(name = "clopsie-priv-stop", isDaemon = true) {
                        try {
                            privilege.stopScreenrecord(activeBackend)
                        } catch (_: Exception) {
                            // Best effort; the process will also end if killed.
                        }
                    }
                }
                val stderrBuf = StringBuilder()
                val drain = thread(name = "clopsie-priv-stderr", isDaemon = true) {
                    try {
                        process.errorStream.bufferedReader().useLines { lines ->
                            for (line in lines) {
                                if (stderrBuf.length < 8192) stderrBuf.appendLine(line)
                            }
                        }
                    } catch (_: Exception) {
                        // stream closed when the process ended
                    }
                }
                // screenrecord may write progress to stdout; drain it so the
                // pipe can never fill and block the recording process.
                val drainOut = thread(name = "clopsie-priv-stdout", isDaemon = true) {
                    try {
                        process.inputStream.use { stream ->
                            val sink = ByteArray(4096)
                            while (stream.read(sink) >= 0) {
                                // discard
                            }
                        }
                    } catch (_: Exception) {
                        // stream closed when the process ended
                    }
                }
                if (index == 1) {
                    graph.recordingState.update(
                        RecordingUiState.Recording(
                            recordingId = id,
                            startedAtMs = startedAtMs,
                            config = config,
                            hasAudio = false,
                        ),
                    )
                    updateRecordingNotification(
                        "Recording · ${config.profile.label} · ${activeBackend.label} (no mic)",
                    )
                    if (!stopRequested) {
                        startInteractionCapture(activeBackend)
                    }
                }
                val exitCode = process.waitFor()
                currentProcess = null
                try {
                    drain.join(500)
                } catch (_: InterruptedException) {
                    // ignore
                }
                try {
                    drainOut.join(500)
                } catch (_: InterruptedException) {
                    // ignore
                }
                lastStderr = stderrBuf.toString().trim()
                val segmentElapsedMs = (System.currentTimeMillis() - segmentStartedAt).coerceAtLeast(0L)
                val produced = if (remoteDir != null) {
                    try {
                        privilege.runShell(
                            activeBackend,
                            "test -s ${ShellQuoting.quote(outputPath)}",
                        ).isSuccess
                    } catch (_: Exception) {
                        false
                    }
                } else {
                    localFile.isFile && localFile.length() > 0L
                }
                if (!produced) {
                    warnings.add(
                        "screenrecord segment $index produced no file (exit $exitCode" +
                            (if (lastStderr.isNotBlank()) ": ${lastStderr.take(200)}" else "") + ")",
                    )
                    break
                }
                segments.add(localFile)
                if (remoteDir != null) remoteSegments.onSegmentProduced()
                if (exitCode != 0 && !stopRequested) {
                    warnings.add(
                        "screenrecord segment $index exited with code $exitCode" +
                            (if (lastStderr.isNotBlank()) ": ${lastStderr.take(200)}" else ""),
                    )
                }
                if (stopRequested) break
                if (SegmentDecisions.shouldChain(segmentElapsedMs, stopRequested)) {
                    captureEvents.add(
                        CaptureEvent(
                            kind = "segment_chained",
                            atMs = elapsedNow(),
                            detail = "screenrecord segment $index ended on its own after " +
                                "${Formats.preciseDuration(segmentElapsedMs)}; continuing with segment ${index + 1}.",
                        ),
                    )
                    index++
                    continue
                }
                break
            }
            stopInteractionCapture()
            if (!stopRequested && index > MAX_SEGMENTS) {
                warnings.add("Stopped chaining screenrecord segments after $MAX_SEGMENTS parts.")
            }

            finalizeRecording(
                activeBackend = activeBackend,
                config = config,
                segmentFiles = segments,
                remoteDir = remoteDir,
                lastStderr = lastStderr,
            )
        } catch (error: Exception) {
            failWith(
                "Could not record with the privileged backend: " +
                    "${error.message ?: error.javaClass.simpleName}",
            )
        }
    }

    private fun finalizeRecording(
        activeBackend: EffectiveBackend,
        config: RecordingConfig,
        segmentFiles: List<File>,
        remoteDir: String?,
        lastStderr: String,
    ) {
        val id = recordingId
        if (id == null) {
            failWith("Recording ended before it could be saved.")
            return
        }
        val interactionResult = stopInteractionCapture()
        var segments = segmentFiles
        try {
            if (activeBackend == EffectiveBackend.SHIZUKU && remoteDir != null) {
                val copied = ArrayList<File>()
                segments.forEachIndexed { position, localFile ->
                    val remotePath = "$remoteDir/${SegmentDecisions.segmentFileName(position + 1)}"
                    val copy = try {
                        privilege.runShell(
                            activeBackend,
                            ScreenrecordCommands.buildCopyShell(remotePath, localFile.absolutePath),
                        )
                    } catch (error: Exception) {
                        org.clopsie.app.privilege.CommandResult(
                            exitCode = null,
                            stderr = error.message ?: error.javaClass.simpleName,
                        )
                    }
                    if (copy.isSuccess && localFile.isFile && localFile.length() > 0L) {
                        copied.add(localFile)
                        remoteSegments.onCopyVerified()
                    } else {
                        warnings.add(
                            "Segment ${position + 1} could not be copied from $remotePath " +
                                "(exit ${copy.exitCode}); the original stays on the device.",
                        )
                    }
                }
                segments = copied
                // Remove the remote originals only when every produced segment
                // has a verified local copy. A failed copy keeps them.
                if (remoteSegments.canRemoveRemote()) {
                    try {
                        privilege.runShell(
                            activeBackend,
                            ScreenrecordCommands.buildRemoveShell(remoteDir),
                        )
                    } catch (_: Exception) {
                        // Remote cleanup is best effort.
                    }
                } else {
                    warnings.add(
                        "The remote screenrecord segments were kept at $remoteDir because " +
                            "${remoteSegments.unverifiedSegments()} copy step(s) failed.",
                    )
                }
            }

            // Drop any trailing zero-length segment left by a failed chain attempt.
            segments = segments.filter { it.isFile && it.length() > 0L }

            if (segments.isEmpty()) {
                val message = when {
                    stopRequested && stopReason == "user" ->
                        "Recording was too short to save."
                    lastStderr.isNotBlank() ->
                        "Privileged screenrecord failed: ${lastStderr.take(200)}"
                    else ->
                        "Privileged screenrecord did not produce a video file."
                }
                failWith(message)
                return
            }

            if (stopRequested) {
                captureEvents.add(
                    CaptureEvent(
                        kind = "recording_stopped",
                        atMs = elapsedNow(),
                        detail = "Stop requested ($stopReason); screenrecord was sent INT.",
                    ),
                )
            }

            val stoppedAt = System.currentTimeMillis()
            val durationMs = (stoppedAt - startedAtMs).coerceAtLeast(0L)
            val part1 = segments.first()
            val segmentInfos = segments.mapIndexed { position, file ->
                RecordingSegmentInfo(
                    // Part 1 is always the bundle's canonical recording.mp4;
                    // later parts keep their on-disk recording-part-N.mp4 name
                    // even if an earlier copy failed and compressed positions.
                    fileName = if (position == 0) {
                        SegmentDecisions.bundleMemberName(1)
                    } else {
                        file.name
                    },
                    index = position + 1,
                    sizeBytes = file.length(),
                )
            }

            val sidecarDir = File(filesDir, "recordings/$id")
            var mediaUri = ""
            var sizeBytes = part1.length()
            var sha256 = ""
            var storedPart1Path = part1.absolutePath
            var finalWarnings: List<String> = warnings.toList()

            var output: RecordingOutput? = null
            try {
                val created = RecordingOutput.create(this, id, "$id.mp4")
                output = created
                created.copyIn(part1)
            } catch (error: Exception) {
                warnings.add(
                    "MediaStore publication failed: ${error.message ?: error.javaClass.simpleName}",
                )
                try {
                    output?.abort()
                } catch (_: Exception) {
                    // ignore
                }
                output = null
            }

            val sidecarInput = RecordingSidecarInput(
                recordingId = id,
                createdAtMs = createdAtMs,
                durationMs = durationMs,
                profile = config.profile,
                microphoneRequested = false,
                hasAudio = false,
                screenWidth = screenWidth,
                screenHeight = screenHeight,
                densityDpi = densityDpi,
                videoWidth = videoWidth,
                videoHeight = videoHeight,
                events = captureEvents.toList(),
                interactions = interactionResult.events,
                interactionGaps = interactionResult.gaps,
                warnings = warnings.toList(),
                backendId = activeBackend.id,
                segments = segmentInfos,
            )

            val destination = output
            if (destination != null) {
                val result = RecordingFinalization.finalize(destination, warnings) {
                    writeSidecars(sidecarDir, sidecarInput)
                }
                finalWarnings = result.warnings
                if (result.published) {
                    mediaUri = result.mediaUri
                    sizeBytes = result.sizeBytes.takeIf { it > 0L } ?: part1.length()
                    sha256 = result.sha256.ifBlank { sha256Hex(part1) }
                    // Android 8-9 writes the published video to app storage
                    // (Movies/Clopsie) instead of MediaStore. Point the library
                    // entry at that published file and remove the intermediate
                    // part 1 copy so the take is not stored twice.
                    val publishedFile = destination.file
                    if (publishedFile != null && publishedFile.isFile && publishedFile.length() > 0L) {
                        storedPart1Path = publishedFile.absolutePath
                    }
                } else {
                    sizeBytes = part1.length()
                    sha256 = sha256Hex(part1)
                }
            } else {
                val localWarnings = ArrayList(warnings)
                try {
                    writeSidecars(sidecarDir, sidecarInput)
                } catch (error: Exception) {
                    localWarnings.add(
                        "The video was kept, but its sidecars could not be written: " +
                            (error.message ?: error.javaClass.simpleName),
                    )
                }
                finalWarnings = localWarnings
                sizeBytes = part1.length()
                sha256 = sha256Hex(part1)
            }
            if (sha256.isBlank()) {
                sha256 = sha256Hex(part1)
            }
            if (storedPart1Path != part1.absolutePath) {
                try {
                    part1.delete()
                    part1.parentFile?.delete()
                } catch (_: Exception) {
                    // The library still points at the published copy.
                }
            }

            val entry = RecordingEntry(
                id = id,
                displayName = "$id.mp4",
                createdAtMs = createdAtMs,
                durationMs = durationMs,
                sizeBytes = sizeBytes,
                width = videoWidth,
                height = videoHeight,
                profile = config.profile.id,
                hasAudio = false,
                mediaUri = mediaUri,
                filePath = storedPart1Path,
                sidecarDir = sidecarDir.absolutePath,
                sha256 = sha256,
                warnings = finalWarnings,
                backendId = activeBackend.id,
                segmentFiles = segments.drop(1).map { it.absolutePath },
            )
            graph.recordingStore.add(entry)
            graph.recordingState.update(RecordingUiState.Saved(entry))
        } catch (error: Exception) {
            failWith(
                "Could not save recording: ${error.message ?: error.javaClass.simpleName}",
            )
            return
        }
        finishService()
    }

    private fun startInteractionCapture(backend: EffectiveBackend) {
        synchronized(captureLock) {
            if (captureSession != null) return
            try {
                val settings = graph.settings.settings.value
                captureSession = graph.interactions.start(
                    startWallMs = startedAtMs,
                    recordingBackend = backend,
                    interactionCaptureSetting = settings.interactionCapture,
                    textCaptureSetting = settings.interactionTextCapture,
                )
            } catch (error: Exception) {
                captureSession = null
                interactions = emptyList()
                interactionGaps = listOf(
                    "Interaction capture could not start: " +
                        (error.message ?: error.javaClass.simpleName),
                )
            }
        }
    }

    private fun stopInteractionCapture(): InteractionCaptureResult {
        synchronized(captureLock) {
            val session = captureSession
            captureSession = null
            if (session == null) {
                return InteractionCaptureResult(interactions, interactionGaps)
            }
            val result = try {
                graph.interactions.stop(session)
            } catch (error: Exception) {
                InteractionCaptureResult(
                    emptyList(),
                    listOf(
                        "Interaction capture could not stop cleanly: " +
                            (error.message ?: error.javaClass.simpleName),
                    ),
                )
            }
            interactions = result.events
            interactionGaps = result.gaps
            return result
        }
    }

    private fun failWith(message: String) {
        if (!terminated) {
            terminated = true
            graph.recordingState.update(RecordingUiState.Error(message))
        }
        try {
            stopInteractionCapture()
        } catch (_: Exception) {
            // Best effort cleanup.
        }
        // Best-effort remote cleanup if a Shizuku take failed before finalize,
        // but never while a produced segment still lacks a verified copy.
        val activeBackend = backend
        val activeId = recordingId
        if (activeBackend == EffectiveBackend.SHIZUKU && activeId != null && remoteSegments.canRemoveRemote()) {
            try {
                privilege.runShell(
                    activeBackend,
                    ScreenrecordCommands.buildRemoveShell("/sdcard/Movies/Clopsie/$activeId"),
                )
            } catch (_: Exception) {
                // ignore
            }
        }
        finishService()
    }

    private fun finishService() {
        Handler(Looper.getMainLooper()).post {
            recordingConfig = null
            recordingId = null
            backend = null
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
                // service may already be detached
            }
            stopSelf()
        }
    }

    private fun recordingsBase(): File {
        val external = getExternalFilesDir(null)
        return if (external != null) {
            File(external, "recordings")
        } else {
            File(filesDir, "external-recordings")
        }
    }

    private fun writeSidecars(sidecarDir: File, input: RecordingSidecarInput) {
        if (!sidecarDir.exists() && !sidecarDir.mkdirs()) {
            throw java.io.IOException("Could not create sidecar directory ${sidecarDir.path}")
        }
        File(sidecarDir, "recording.arec").writeText(ArecWriter.arec(input))
        File(sidecarDir, "interactions.json").writeText(ArecWriter.interactionsJson(input))
        File(sidecarDir, "capture.json").writeText(ArecWriter.captureJson(input))
    }

    private fun sha256Hex(file: File): String = try {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        file.inputStream().use { stream ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        digest.digest().joinToString("") { "%02x".format(it) }
    } catch (_: Exception) {
        ""
    }

    @Suppress("DEPRECATION")
    private fun readDisplayMetrics(): Triple<Int, Int, Int> {
        val metrics = DisplayMetrics()
        val fallback = resources.displayMetrics
        val display = getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)
        display?.getRealMetrics(metrics)
        val width = if (metrics.widthPixels > 0) metrics.widthPixels else fallback.widthPixels
        val height = if (metrics.heightPixels > 0) metrics.heightPixels else fallback.heightPixels
        val dpi = if (metrics.densityDpi > 0) metrics.densityDpi else fallback.densityDpi
        return Triple(width, height, dpi)
    }

    private fun elapsedNow(): Long =
        if (startedAtMs > 0L) (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0L) else 0L

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Screen recording",
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.description = "Shows while Clopsie is recording the screen, with a Stop action."
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(text: String): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(
                Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP,
            ),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            3,
            Intent(this, PrivilegedRecordingService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_clopsie)
            .setContentTitle("Recording screen")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentIntent)
            .addAction(0, "Stop", stopIntent)
            .build()
    }

    @SuppressLint("NotificationPermission")
    private fun updateRecordingNotification(text: String) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        try {
            manager.notify(NOTIFICATION_ID, buildNotification(text))
        } catch (_: Exception) {
            // notification permission may be denied; recording still runs
        }
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    companion object {
        const val ACTION_START = "org.clopsie.app.action.PRIV_RECORD_START"
        const val ACTION_STOP = "org.clopsie.app.action.PRIV_RECORD_STOP"
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_BACKEND = "backend"
        private const val CHANNEL_ID = "clopsie_recording"
        private const val NOTIFICATION_ID = 1002
        private const val MAX_SEGMENTS = 64

        fun start(context: Context, config: RecordingConfig) {
            val intent = Intent(context, PrivilegedRecordingService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_PROFILE, config.profile.id)
                putExtra(EXTRA_BACKEND, config.backend.id)
            }
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, PrivilegedRecordingService::class.java).setAction(ACTION_STOP)
            try {
                context.startService(intent)
            } catch (_: Exception) {
                context.stopService(Intent(context, PrivilegedRecordingService::class.java))
            }
        }
    }
}
