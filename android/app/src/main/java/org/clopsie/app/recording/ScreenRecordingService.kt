package org.clopsie.app.recording

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import androidx.core.app.NotificationCompat
import org.clopsie.app.AppGraph
import org.clopsie.app.MainActivity
import org.clopsie.app.R
import org.clopsie.app.core.Formats
import org.clopsie.app.interactions.InteractionCaptureResult
import org.clopsie.app.interactions.InteractionCaptureSession
import org.clopsie.app.interactions.InteractionEvent
import java.io.File
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/**
 * Foreground MediaProjection recorder: H.264 MP4 (optional AAC microphone) into
 * MediaStore, plus the AREC bundle sidecars. The service owns the projection,
 * MediaRecorder, stop notification, rotation/interruption events, and finalizes
 * the bundle off the main thread.
 */
class ScreenRecordingService : Service() {
    private val graph: AppGraph by lazy { AppGraph.get(this) }

    private var projection: MediaProjection? = null
    private var projectionCallback: MediaProjection.Callback? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var recorder: MediaRecorder? = null
    private var output: RecordingOutput? = null
    private var recordingId: String? = null
    private var recordingConfig: RecordingConfig? = null
    private var startedAtMs: Long = 0L
    private var createdAtMs: Long = 0L
    private var hasAudio: Boolean = false
    private var screenWidth: Int = 0
    private var screenHeight: Int = 0
    private var densityDpi: Int = 0
    private var videoWidth: Int = 0
    private var videoHeight: Int = 0
    private var displayListener: DisplayManager.DisplayListener? = null
    private var lastRotation: Int = Surface.ROTATION_0
    private var captureSession: InteractionCaptureSession? = null
    private var interactions: List<InteractionEvent> = emptyList()
    private var interactionGaps: List<String> = emptyList()
    private val captureLock = Any()
    // Written on main (display listener, projection callback) and read by the
    // teardown worker: copy-on-write keeps the snapshot race-free.
    private val captureEvents = CopyOnWriteArrayList<CaptureEvent>()
    private val warnings = CopyOnWriteArrayList<String>()

    @Volatile
    private var finishing = false

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        when (intent.action) {
            ACTION_STOP -> {
                if (!finishing) stopRecording("user")
                return START_NOT_STICKY
            }
            ACTION_START -> {
                if (finishing || recordingId != null) return START_NOT_STICKY
                val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
                val data = intent.projectionIntent()
                val profile = RecordingProfile.fromId(intent.getStringExtra(EXTRA_PROFILE))
                val microphone = intent.getBooleanExtra(EXTRA_MICROPHONE, true)
                val config = RecordingConfig(profile, microphone)
                startForegroundCompat(buildNotification("Preparing screen capture…"))
                if (data == null || resultCode != Activity.RESULT_OK) {
                    failStart("Screen capture permission was not granted.")
                    return START_NOT_STICKY
                }
                graph.recordingState.update(RecordingUiState.Starting(config))
                startRecording(resultCode, data, config)
                return START_NOT_STICKY
            }
            else -> {
                stopSelf()
                return START_NOT_STICKY
            }
        }
    }

    override fun onDestroy() {
        if (!finishing && recordingId != null) {
            stopRecording("service_destroyed")
        } else if (!finishing) {
            // Nothing to finalize: release the capture session off main too,
            // since stopping it can join its source threads.
            unregisterDisplayListener()
            thread(name = "clopsie-recording-stop", isDaemon = true) {
                stopInteractionCapture()
            }
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun startRecording(resultCode: Int, data: Intent, config: RecordingConfig) {
        val projectionManager = getSystemService(MediaProjectionManager::class.java)
        if (projectionManager == null) {
            failStart("Screen capture is unavailable on this device.")
            return
        }
        val activeProjection = try {
            projectionManager.getMediaProjection(resultCode, data)
        } catch (error: Exception) {
            failStart("Could not start screen capture: ${error.message ?: error.javaClass.simpleName}")
            return
        }
        if (activeProjection == null) {
            failStart("Screen capture permission was not granted.")
            return
        }
        projection = activeProjection
        val callback = object : MediaProjection.Callback() {
            override fun onStop() {
                if (!finishing && recordingId != null) {
                    captureEvents.add(
                        CaptureEvent(
                            kind = "projection_stopped",
                            atMs = elapsedNow(),
                            detail = "Android or the user stopped screen projection.",
                        ),
                    )
                    warnings.add("Screen projection was stopped by the system or the user.")
                    stopRecording("projection_stopped")
                }
            }
        }
        activeProjection.registerCallback(callback, Handler(Looper.getMainLooper()))
        projectionCallback = callback

        try {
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
            recordingConfig = config
            captureEvents.clear()
            warnings.clear()

            val recordingOutput = RecordingOutput.create(this, id, "$id.mp4")
            output = recordingOutput

            val micGranted = checkSelfPermission(Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
            val mic = config.microphone && micGranted
            hasAudio = mic
            if (config.microphone && !micGranted) {
                warnings.add("Microphone permission was not granted; recording started without audio.")
            }

            val newRecorder = createRecorder()
            recorder = newRecorder
            if (mic) {
                newRecorder.setAudioSource(MediaRecorder.AudioSource.MIC)
            }
            newRecorder.setVideoSource(MediaRecorder.VideoSource.SURFACE)
            newRecorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            if (mic) {
                newRecorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                newRecorder.setAudioEncodingBitRate(RecordingProfile.AUDIO_BITRATE_BPS)
                newRecorder.setAudioSamplingRate(RecordingProfile.AUDIO_SAMPLE_RATE)
                newRecorder.setAudioChannels(RecordingProfile.AUDIO_CHANNELS)
            }
            newRecorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            newRecorder.setVideoSize(videoWidth, videoHeight)
            newRecorder.setVideoFrameRate(config.profile.fps)
            newRecorder.setVideoEncodingBitRate(config.profile.videoBitrateBps)

            val displayManager = getSystemService(DisplayManager::class.java)
            lastRotation = displayManager?.getDisplay(Display.DEFAULT_DISPLAY)?.rotation ?: Surface.ROTATION_0
            newRecorder.setOrientationHint(rotationDegrees(lastRotation))
            recordingOutput.configureRecorder(newRecorder)
            newRecorder.prepare()
            val surface = newRecorder.surface
            virtualDisplay = activeProjection.createVirtualDisplay(
                "Clopsie capture",
                videoWidth,
                videoHeight,
                densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                surface,
                null,
                null,
            )
            newRecorder.start()
            registerDisplayListener()
            startInteractionCapture(config)

            graph.recordingState.update(
                RecordingUiState.Recording(
                    recordingId = id,
                    startedAtMs = startedAtMs,
                    config = config,
                    hasAudio = mic,
                ),
            )
            updateRecordingNotification(
                "Recording · ${config.profile.label}${if (mic) " + mic" else " (no audio)"}",
            )
        } catch (error: Exception) {
            cleanupAfterFailure()
            graph.recordingState.update(
                RecordingUiState.Error("Could not start recording: ${error.message ?: error.javaClass.simpleName}"),
            )
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
        }
    }

    private fun stopRecording(reason: String) {
        if (finishing) return
        finishing = true
        // Teardown calls MediaRecorder.stop() and joins interaction capture (up
        // to ~1.5 s), and the callers are the main thread (ACTION_STOP,
        // onDestroy, the MediaProjection callback). Keep the finishing guard on
        // the caller and run the teardown on a daemon worker, the same
        // request-on-main, work-on-daemon split as PrivilegedRecordingService.
        thread(name = "clopsie-recording-stop", isDaemon = true) {
            teardownRecording(reason)
        }
    }

    private fun teardownRecording(reason: String) {
        val interactionResult = stopInteractionCapture()

        val currentRecorder = recorder
        val currentOutput = output
        val activeId = recordingId
        val config = recordingConfig
        val started = startedAtMs
        val created = createdAtMs
        val activeProjection = projection
        val callback = projectionCallback
        val audio = hasAudio
        val sw = screenWidth
        val sh = screenHeight
        val dpi = densityDpi
        val vw = videoWidth
        val vh = videoHeight

        unregisterDisplayListener()
        try {
            virtualDisplay?.release()
        } catch (_: Exception) {
            // ignore
        }
        virtualDisplay = null

        val stoppedAt = System.currentTimeMillis()
        var recorderStopped = false
        if (currentRecorder != null) {
            try {
                currentRecorder.stop()
                recorderStopped = true
            } catch (error: RuntimeException) {
                warnings.add("MediaRecorder could not finalize the clip: ${error.message ?: "stop failed"}")
            }
            try {
                currentRecorder.reset()
            } catch (_: Exception) {
                // ignore
            }
            try {
                currentRecorder.release()
            } catch (_: Exception) {
                // ignore
            }
            recorder = null
        }

        if (callback != null) {
            try {
                activeProjection?.unregisterCallback(callback)
            } catch (_: Exception) {
                // ignore
            }
        }
        projectionCallback = null
        try {
            activeProjection?.stop()
        } catch (_: Exception) {
            // ignore
        }
        projection = null

        if (activeId == null || currentOutput == null || config == null || !recorderStopped) {
            try {
                currentOutput?.abort()
            } catch (_: Exception) {
                // ignore
            }
            output = null
            recordingId = null
            recordingConfig = null
            val message = when {
                reason == "user" && activeId != null -> "Recording was too short to save."
                reason == "projection_stopped" -> "Screen projection stopped before a clip could be saved."
                else -> "Recording ended before it could be saved."
            }
            graph.recordingState.update(RecordingUiState.Error(message))
            // Service lifecycle calls stay on the main thread.
            Handler(Looper.getMainLooper()).post {
                try {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } catch (_: Exception) {
                    // service may already be detached
                }
                stopSelf()
            }
            return
        }

        graph.recordingState.update(RecordingUiState.Stopping(activeId, started))
        val eventsSnapshot = captureEvents.toList()
        val warningsSnapshot = warnings.toList()
        val interactionsSnapshot = interactionResult.events
        val interactionGapsSnapshot = interactionResult.gaps
        val durationMs = (stoppedAt - started).coerceAtLeast(0L)

        thread(name = "clopsie-recording-finalize", isDaemon = true) {
            finalizeRecording(
                recordingOutput = currentOutput,
                recordingId = activeId,
                createdAtMs = created,
                durationMs = durationMs,
                config = config,
                hasAudio = audio,
                screenWidth = sw,
                screenHeight = sh,
                densityDpi = dpi,
                videoWidth = vw,
                videoHeight = vh,
                events = eventsSnapshot,
                interactions = interactionsSnapshot,
                interactionGaps = interactionGapsSnapshot,
                warnings = warningsSnapshot,
            )
        }
    }

    private fun startInteractionCapture(config: RecordingConfig) {
        synchronized(captureLock) {
            if (captureSession != null) return
            try {
                val settings = graph.settings.settings.value
                captureSession = graph.interactions.start(
                    startWallMs = startedAtMs,
                    recordingBackend = config.backend,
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

    private fun finalizeRecording(
        recordingOutput: RecordingOutput,
        recordingId: String,
        createdAtMs: Long,
        durationMs: Long,
        config: RecordingConfig,
        hasAudio: Boolean,
        screenWidth: Int,
        screenHeight: Int,
        densityDpi: Int,
        videoWidth: Int,
        videoHeight: Int,
        events: List<CaptureEvent>,
        interactions: List<InteractionEvent>,
        interactionGaps: List<String>,
        warnings: List<String>,
    ) {
        try {
            val sidecarDir = File(filesDir, "recordings/$recordingId")
            val baseWarnings = ArrayList(warnings)
            val sidecarInput = RecordingSidecarInput(
                recordingId = recordingId,
                createdAtMs = createdAtMs,
                durationMs = durationMs,
                profile = config.profile,
                microphoneRequested = config.microphone,
                hasAudio = hasAudio,
                screenWidth = screenWidth,
                screenHeight = screenHeight,
                densityDpi = densityDpi,
                videoWidth = videoWidth,
                videoHeight = videoHeight,
                events = events,
                interactions = interactions,
                interactionGaps = interactionGaps,
                warnings = baseWarnings,
            )
            val result = RecordingFinalization.finalize(recordingOutput, baseWarnings) {
                if (!sidecarDir.exists() && !sidecarDir.mkdirs()) {
                    throw java.io.IOException("Could not create sidecar directory ${sidecarDir.path}")
                }
                File(sidecarDir, "recording.arec").writeText(ArecWriter.arec(sidecarInput))
                File(sidecarDir, "interactions.json").writeText(ArecWriter.interactionsJson(sidecarInput))
                File(sidecarDir, "capture.json").writeText(ArecWriter.captureJson(sidecarInput))
            }
            val entry = RecordingEntry(
                id = recordingId,
                displayName = "$recordingId.mp4",
                createdAtMs = createdAtMs,
                durationMs = durationMs,
                sizeBytes = result.sizeBytes,
                width = videoWidth,
                height = videoHeight,
                profile = config.profile.id,
                hasAudio = hasAudio,
                mediaUri = result.mediaUri,
                filePath = result.filePath,
                sidecarDir = sidecarDir.absolutePath,
                sha256 = result.sha256,
                warnings = result.warnings,
            )
            graph.recordingStore.add(entry)
            graph.recordingState.update(RecordingUiState.Saved(entry))
        } catch (error: Exception) {
            // Never delete a video that was already published; only discard an
            // unpublished output if finalization failed before publication.
            if (!recordingOutput.isPublished) {
                try {
                    recordingOutput.abort()
                } catch (_: Exception) {
                    // ignore
                }
            }
            graph.recordingState.update(
                RecordingUiState.Error("Could not save recording: ${error.message ?: error.javaClass.simpleName}"),
            )
        } finally {
            Handler(Looper.getMainLooper()).post {
                output = null
                this@ScreenRecordingService.recordingId = null
                recordingConfig = null
                try {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } catch (_: Exception) {
                    // service may already be detached
                }
                stopSelf()
            }
        }
    }

    private fun failStart(message: String) {
        finishing = true
        cleanupAfterFailure()
        graph.recordingState.update(RecordingUiState.Error(message))
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun cleanupAfterFailure() {
        finishing = true
        try {
            stopInteractionCapture()
        } catch (_: Exception) {
            // ignore
        }
        interactions = emptyList()
        interactionGaps = emptyList()
        unregisterDisplayListener()
        try {
            virtualDisplay?.release()
        } catch (_: Exception) {
            // ignore
        }
        virtualDisplay = null
        try {
            recorder?.reset()
        } catch (_: Exception) {
            // ignore
        }
        try {
            recorder?.release()
        } catch (_: Exception) {
            // ignore
        }
        recorder = null
        try {
            output?.abort()
        } catch (_: Exception) {
            // ignore
        }
        output = null
        val callback = projectionCallback
        if (callback != null) {
            try {
                projection?.unregisterCallback(callback)
            } catch (_: Exception) {
                // ignore
            }
        }
        projectionCallback = null
        try {
            projection?.stop()
        } catch (_: Exception) {
            // ignore
        }
        projection = null
        recordingId = null
        recordingConfig = null
        captureEvents.clear()
        warnings.clear()
    }

    @Suppress("DEPRECATION")
    private fun createRecorder(): MediaRecorder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(this) else MediaRecorder()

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

    private fun registerDisplayListener() {
        val manager = getSystemService(DisplayManager::class.java) ?: return
        val listener = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) = Unit
            override fun onDisplayRemoved(displayId: Int) = Unit

            override fun onDisplayChanged(displayId: Int) {
                if (displayId != Display.DEFAULT_DISPLAY || finishing) return
                val rotation = getSystemService(DisplayManager::class.java)
                    ?.getDisplay(Display.DEFAULT_DISPLAY)
                    ?.rotation ?: return
                if (rotation != lastRotation) {
                    captureEvents.add(
                        CaptureEvent(
                            kind = "display_rotation",
                            atMs = elapsedNow(),
                            detail = "Rotation changed from ${rotationName(lastRotation)} to " +
                                "${rotationName(rotation)}; capture keeps its starting ${videoWidth}x${videoHeight} surface.",
                        ),
                    )
                    lastRotation = rotation
                }
            }
        }
        displayListener = listener
        try {
            manager.registerDisplayListener(listener, Handler(Looper.getMainLooper()))
        } catch (_: Exception) {
            displayListener = null
        }
    }

    private fun unregisterDisplayListener() {
        val listener = displayListener ?: return
        displayListener = null
        try {
            getSystemService(DisplayManager::class.java)?.unregisterDisplayListener(listener)
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun elapsedNow(): Long =
        if (startedAtMs > 0L) (System.currentTimeMillis() - startedAtMs).coerceAtLeast(0L) else 0L

    private fun rotationDegrees(rotation: Int): Int = when (rotation) {
        Surface.ROTATION_90 -> 90
        Surface.ROTATION_180 -> 180
        Surface.ROTATION_270 -> 270
        else -> 0
    }

    private fun rotationName(rotation: Int): String = when (rotation) {
        Surface.ROTATION_90 -> "90°"
        Surface.ROTATION_180 -> "180°"
        Surface.ROTATION_270 -> "270°"
        else -> "0°"
    }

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
            2,
            Intent(this, ScreenRecordingService::class.java).setAction(ACTION_STOP),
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    @Suppress("DEPRECATION")
    private fun Intent.projectionIntent(): Intent? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
            getParcelableExtra(EXTRA_RESULT_DATA)
        }

    companion object {
        const val ACTION_START = "org.clopsie.app.action.RECORD_START"
        const val ACTION_STOP = "org.clopsie.app.action.RECORD_STOP"
        const val EXTRA_RESULT_CODE = "projection_result_code"
        const val EXTRA_RESULT_DATA = "projection_result_data"
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_MICROPHONE = "microphone"
        private const val CHANNEL_ID = "clopsie_recording"
        private const val NOTIFICATION_ID = 1001

        fun start(context: Context, resultCode: Int, data: Intent, config: RecordingConfig) {
            val intent = Intent(context, ScreenRecordingService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_RESULT_CODE, resultCode)
                putExtra(EXTRA_RESULT_DATA, data)
                putExtra(EXTRA_PROFILE, config.profile.id)
                putExtra(EXTRA_MICROPHONE, config.microphone)
            }
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, ScreenRecordingService::class.java).setAction(ACTION_STOP)
            try {
                context.startService(intent)
            } catch (_: Exception) {
                context.stopService(Intent(context, ScreenRecordingService::class.java))
            }
        }
    }
}
