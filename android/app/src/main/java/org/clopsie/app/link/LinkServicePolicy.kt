package org.clopsie.app.link

/**
 * Pure lifecycle policy for LinkService's dataSync foreground-service timeout.
 * Android 15+ calls Service.onTimeout(startId, fgsType) once the six-hour
 * dataSync allowance is exhausted; the service must stop quickly with an
 * honest state instead of crashing.
 */
interface LinkServiceHost {
    fun markTimedOut(message: String)
    fun stopEngineAsync()
    fun stopForegroundAndSelf()
}

/** What a LinkService start command should do. */
enum class LinkServiceStartDecision { START, STOP }

class LinkServiceLifecycle(
    private val host: LinkServiceHost,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    @Volatile
    private var startedAtMs: Long = -1L

    @Volatile
    var timedOut: Boolean = false
        private set

    fun onStart(nowMs: Long = clock()) {
        startedAtMs = nowMs
        timedOut = false
    }

    /**
     * Decide from the start command: a sticky restart after the process was
     * killed delivers a null intent with no user action behind it, so Link
     * stops instead of silently listening again.
     */
    fun onStartCommand(intentPresent: Boolean): LinkServiceStartDecision {
        if (!intentPresent) {
            onStopRequested()
            return LinkServiceStartDecision.STOP
        }
        onStart()
        return LinkServiceStartDecision.START
    }

    fun onStopRequested() {
        startedAtMs = -1L
    }

    fun elapsedMs(nowMs: Long = clock()): Long =
        if (startedAtMs < 0L) 0L else (nowMs - startedAtMs).coerceAtLeast(0L)

    fun onTimeout() {
        if (timedOut) return
        timedOut = true
        host.markTimedOut(SIX_HOUR_LIMIT_MESSAGE)
        host.stopEngineAsync()
        host.stopForegroundAndSelf()
    }

    companion object {
        const val SIX_HOUR_LIMIT_MS = 6L * 60 * 60 * 1000
        const val SIX_HOUR_LIMIT_MESSAGE =
            "Link stopped: Android's six-hour background limit was reached. Start Link again to listen."
    }
}
