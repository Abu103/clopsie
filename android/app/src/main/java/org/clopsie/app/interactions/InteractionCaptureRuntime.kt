package org.clopsie.app.interactions

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.SystemClock
import android.util.DisplayMetrics
import android.util.Log
import android.view.Display
import android.view.Surface
import org.clopsie.app.privilege.EffectiveBackend
import org.clopsie.app.privilege.PrivilegeManager
import org.clopsie.app.privilege.ShizukuStatus

data class InteractionCaptureResult(
    val events: List<InteractionEvent>,
    val gaps: List<String>,
)

/**
 * Owns the single active interaction-capture session. Recording services start
 * a session when recording begins and stop it exactly when recording ends;
 * accessibility callbacks are ignored whenever no session is active.
 */
class InteractionCaptureRuntime(
    context: Context,
    private val privilege: PrivilegeManager,
) {
    private val appContext = context.applicationContext
    private val lock = Any()

    @Volatile
    private var activeSession: InteractionCaptureSession? = null

    fun activeSession(): InteractionCaptureSession? = activeSession

    fun start(
        startWallMs: Long,
        recordingBackend: EffectiveBackend,
        interactionCaptureSetting: Boolean,
        textCaptureSetting: Boolean,
    ): InteractionCaptureSession {
        val accessibilityActive = InteractionCapturePolicy.accessibilityEnabled(
            interactionCaptureSetting = interactionCaptureSetting,
            accessibilityServiceEnabled = InteractionAccessibilityService.isEnabled(appContext),
        )
        // Every source, including privileged raw getevent, is gated on the setting.
        val rawBackend = InteractionCapturePolicy.rawBackend(
            interactionCaptureSetting = interactionCaptureSetting,
            recordingBackend = recordingBackend,
            shizukuReady = privilege.shizukuStatus.value == ShizukuStatus.READY,
            rootReady = privilege.rootStatus.value.isReady,
        )
        val session = InteractionCaptureSession(
            appContext = appContext,
            privilege = privilege,
            originWallMs = startWallMs,
            originUptimeMs = SystemClock.uptimeMillis(),
            accessibilityRequested = interactionCaptureSetting,
            accessibilityActive = accessibilityActive,
            textCaptureEnabled = InteractionCapturePolicy.textCaptureEnabled(
                interactionCaptureSetting = interactionCaptureSetting,
                textCaptureSetting = textCaptureSetting,
            ),
            rawBackend = rawBackend,
        )
        val previous = synchronized(lock) {
            val old = activeSession
            activeSession = session
            old
        }
        if (previous != null && previous !== session) {
            try {
                previous.stop()
            } catch (_: Exception) {
                // Best effort cleanup of a stale session.
            }
        }
        session.start()
        return session
    }

    fun stop(session: InteractionCaptureSession): InteractionCaptureResult {
        synchronized(lock) {
            if (activeSession === session) activeSession = null
        }
        return session.stop()
    }

    fun onAccessibilitySignal(signal: AccessibilitySignal) {
        activeSession?.onAccessibilitySignal(signal)
    }
}

class InteractionCaptureSession internal constructor(
    private val appContext: Context,
    private val privilege: PrivilegeManager,
    val originWallMs: Long,
    val originUptimeMs: Long,
    private val accessibilityRequested: Boolean,
    /** True only when the Clopsie setting and the Android accessibility service are both on. */
    val accessibilityActive: Boolean,
    val textCaptureEnabled: Boolean,
    private val rawBackend: EffectiveBackend?,
) {
    private val recorder = InteractionRecorder()
    private val notes = ArrayList<String>()
    private val stopLock = Any()

    @Volatile
    private var stopped = false
    private var rawCapture: RawInputCapture? = null
    private var finalResult: InteractionCaptureResult? = null

    init {
        if (!accessibilityRequested) {
            notes.add(
                "Accessibility interaction capture is off " +
                    "(enable 'Interaction capture' in Clopsie Settings and Android Accessibility settings).",
            )
        } else if (!accessibilityActive) {
            notes.add(
                "Accessibility interaction capture is on in Clopsie, but the Clopsie interaction capture " +
                    "service is not enabled in Android Accessibility settings.",
            )
        }
        if (rawBackend == null && accessibilityRequested) {
            notes.add("Privileged raw input capture is unavailable because neither Shizuku nor root is ready.")
        }
    }

    internal fun start() {
        Log.i(
            TAG,
            "Interaction capture started: accessibility=$accessibilityActive raw=${rawBackend?.id ?: "none"}",
        )
        val backend = rawBackend ?: return
        val capture = RawInputCapture(
            privilege = privilege,
            backend = backend,
            screenMetrics = { AndroidScreenMetrics.read(appContext) },
            onGesture = { gesture -> recordInputGesture(gesture) },
        )
        rawCapture = capture
        capture.start()
    }

    internal fun onAccessibilitySignal(signal: AccessibilitySignal) {
        if (stopped || !accessibilityActive) return
        val event = AccessibilityEventMapper.map(signal) ?: return
        recorder.record(event)
    }

    private fun recordInputGesture(gesture: InputGesture) {
        if (stopped) return
        val event = InteractionEvent(
            type = gesture.type,
            tMs = (System.currentTimeMillis() - originWallMs).coerceAtLeast(0L),
            x = gesture.x.toLong(),
            y = gesture.y.toLong(),
            dx = gesture.dx.toLong(),
            dy = gesture.dy.toLong(),
            packageName = null,
            label = null,
            source = InteractionSources.INPUT,
        )
        recorder.record(event)
    }

    fun stop(): InteractionCaptureResult {
        synchronized(stopLock) {
            finalResult?.let { return it }
            stopped = true
            val capture = rawCapture
            rawCapture = null
            try {
                capture?.stop()
            } catch (_: Exception) {
                // Best effort cleanup.
            }
            val rawNote = capture?.failureNote
            val snapshot = recorder.finish()
            val gaps = ArrayList<String>(notes)
            if (rawNote != null) gaps.add(rawNote)
            if (snapshot.droppedEvents > 0) {
                gaps.add(
                    "${snapshot.droppedEvents} interaction events were dropped because the in-memory " +
                        "buffer limit (${InteractionRecorder.DEFAULT_MAX_EVENTS}) was reached.",
                )
            }
            if (snapshot.events.isEmpty()) {
                gaps.add(
                    if (gaps.isEmpty()) {
                        "Interaction capture sources were active, but no taps, scrolls, or window changes " +
                            "were observed during this recording."
                    } else {
                        "No taps, scrolls, or window changes were captured during this recording."
                    },
                )
            }
            val result = InteractionCaptureResult(snapshot.events, gaps)
            finalResult = result
            val bySource = snapshot.events.groupingBy { it.source }.eachCount()
            Log.i(
                TAG,
                "Interaction capture stopped: ${snapshot.events.size} events " +
                    "(${bySource.entries.joinToString { "${it.key}=${it.value}" }}), " +
                    "raw=${if (capture != null && rawNote == null) "active" else "unavailable"}",
            )
            return result
        }
    }

    companion object {
        private const val TAG = "ClopsieInteractions"
    }
}

/**
 * Reads touchscreen events through a privileged `getevent -lt <device>`
 * process per selected touch device. Processes start and stop with the
 * recording session; only devices with touch axes are opened.
 */
internal class RawInputCapture(
    private val privilege: PrivilegeManager,
    private val backend: EffectiveBackend,
    private val screenMetrics: () -> ScreenMetrics,
    private val onGesture: (InputGesture) -> Unit,
) {
    private val lock = Any()
    private val processes = ArrayList<Process>()
    private val threads = ArrayList<Thread>()

    @Volatile
    private var stopped = false

    @Volatile
    var failureNote: String? = null
        private set

    private var discoveryThread: Thread? = null

    fun start() {
        val thread = Thread({ discoverAndRead() }, "clopsie-getevent-discover").apply { isDaemon = true }
        discoveryThread = thread
        thread.start()
    }

    private fun discoverAndRead() {
        val listing = try {
            privilege.runShell(backend, "/system/bin/getevent -pl 2>/dev/null")
        } catch (error: Exception) {
            failureNote = "Privileged raw input capture could not list input devices: " +
                (error.message ?: error.javaClass.simpleName)
            return
        }
        if (stopped) return
        if (!listing.isSuccess) {
            failureNote = "Privileged raw input capture could not list input devices " +
                "(exit ${listing.exitCode})."
            return
        }
        val devices = GeteventDevices.selectTouchDevices(GeteventDevices.parse(listing.stdout))
            .take(MAX_TOUCH_DEVICES)
        if (devices.isEmpty()) {
            failureNote = "Privileged raw input capture found no touchscreen device via getevent."
            return
        }
        Log.i(
            TAG,
            "Raw input selected ${devices.size} device(s): " +
                devices.joinToString { "${it.path}[${it.xRange?.min}..${it.xRange?.max},${it.yRange?.min}..${it.yRange?.max}]" },
        )
        for (device in devices) {
            if (stopped) break
            val path = device.path
            if (!InputDeviceInfo.DEVICE_PATH.matches(path)) continue
            val process = try {
                privilege.startPrivilegedProcess(backend, listOf("getevent", "-lt", path))
            } catch (error: Exception) {
                failureNote = "Privileged raw input capture could not start for $path: " +
                    (error.message ?: error.javaClass.simpleName)
                continue
            }
            val recognizer = EvdevGestureRecognizer(mapPoint = cachedMapper(device, screenMetrics))
            val reader = Thread({
                try {
                    process.inputStream.bufferedReader().useLines { lines ->
                        for (line in lines) {
                            if (stopped) break
                            val event = GeteventParser.parseLine(line) ?: continue
                            for (gesture in recognizer.onEvent(event)) {
                                if (!stopped) onGesture(gesture)
                            }
                        }
                    }
                } catch (_: Exception) {
                    // Stream closed when the process ended or capture stopped.
                }
            }, "clopsie-getevent-${path.substringAfterLast('/')}").apply { isDaemon = true }
            synchronized(lock) {
                if (stopped) {
                    try {
                        process.destroy()
                    } catch (_: Exception) {
                        // ignore
                    }
                    break
                }
                processes.add(process)
                threads.add(reader)
            }
            if (stopped) break
            reader.start()
        }
    }

    private fun cachedMapper(
        device: InputDeviceInfo,
        provider: () -> ScreenMetrics,
    ): (Int, Int) -> ScreenPoint {
        val xRange = device.xRange ?: InputCoordinateRange(0, 0)
        val yRange = device.yRange ?: InputCoordinateRange(0, 0)
        var cachedAt = 0L
        var cached: ScreenMetrics? = null
        return { rawX, rawY ->
            val now = SystemClock.elapsedRealtime()
            var metrics = cached
            if (metrics == null || now - cachedAt >= METRICS_CACHE_MS) {
                metrics = try {
                    provider()
                } catch (_: Exception) {
                    metrics ?: ScreenMetrics(1, 1, 0)
                }
                cached = metrics
                cachedAt = now
            }
            CoordinateMapper.map(rawX, rawY, xRange, yRange, metrics!!)
        }
    }

    fun stop() {
        val snapshot = synchronized(lock) {
            if (stopped) return
            stopped = true
            val procs = processes.toList()
            val readers = threads.toList()
            processes.clear()
            threads.clear()
            procs to readers
        }
        val activeProcesses = snapshot.first
        val readers = snapshot.second
        for (process in activeProcesses) {
            try {
                process.destroy()
            } catch (_: Exception) {
                // ignore
            }
            try {
                process.inputStream.close()
            } catch (_: Exception) {
                // ignore
            }
            try {
                process.errorStream.close()
            } catch (_: Exception) {
                // ignore
            }
        }
        for (thread in readers) {
            try {
                thread.join(JOIN_TIMEOUT_MS)
            } catch (_: InterruptedException) {
                // ignore
            }
        }
        for (process in activeProcesses) {
            try {
                if (process.isAlive) process.destroyForcibly()
            } catch (_: Exception) {
                // ignore
            }
        }
        try {
            discoveryThread?.join(JOIN_TIMEOUT_MS)
        } catch (_: InterruptedException) {
            // ignore
        }
    }

    companion object {
        private const val TAG = "ClopsieInteractions"
        private const val MAX_TOUCH_DEVICES = 4
        private const val JOIN_TIMEOUT_MS = 300L
        private const val METRICS_CACHE_MS = 250L
    }
}

internal object AndroidScreenMetrics {
    @Suppress("DEPRECATION")
    fun read(context: Context): ScreenMetrics {
        val display = try {
            context.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)
        } catch (_: Exception) {
            null
        }
        val metrics = DisplayMetrics()
        val fallback = context.resources.displayMetrics
        try {
            display?.getRealMetrics(metrics)
        } catch (_: Exception) {
            // fall back to resources metrics
        }
        val width = if (metrics.widthPixels > 0) metrics.widthPixels else fallback.widthPixels
        val height = if (metrics.heightPixels > 0) metrics.heightPixels else fallback.heightPixels
        val rotation = when (display?.rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        return ScreenMetrics(width, height, rotation)
    }
}
