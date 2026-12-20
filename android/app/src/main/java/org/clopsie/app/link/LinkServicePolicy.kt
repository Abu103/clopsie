package org.clopsie.app.link

import org.clopsie.app.core.Formats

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

/** One diff of the pending-offer list into notification work. */
data class OfferNotificationPlan(
    val post: List<PendingIncomingOffer>,
    val cancelIds: List<Int>,
)

/**
 * Diffs two pending-offer snapshots: only newly admitted offers post, and only
 * offers that left the list cancel. Duplicate ids post once; a transfer id is
 * never re-admitted after it resolves, so no repost is needed.
 */
fun planOfferNotifications(
    previous: List<PendingIncomingOffer>,
    current: List<PendingIncomingOffer>,
): OfferNotificationPlan {
    val previousIds = previous.mapTo(HashSet()) { it.transferId }
    val currentIds = current.mapTo(HashSet()) { it.transferId }
    return OfferNotificationPlan(
        post = current.filter { it.transferId !in previousIds }.distinctBy { it.transferId },
        cancelIds = previous
            .filter { it.transferId !in currentIds }
            .map { offerNotificationId(it.transferId) }
            .distinct(),
    )
}

/** Stable per offer; base 2002 so an offer can never take the service's 2001 id. */
fun offerNotificationId(transferId: String): Int = 2002 + (transferId.hashCode() and 0xFFFF)

fun offerNotificationTitle(offer: PendingIncomingOffer): String {
    val peer = sanitizeDisplayText(offer.peerName)
    return if (offer.kind == "bundle-member") {
        "Incoming recording file from $peer"
    } else {
        "Incoming file from $peer"
    }
}

fun offerNotificationText(offer: PendingIncomingOffer): String =
    "${sanitizeDisplayText(offer.name)} · ${Formats.bytes(offer.sizeBytes)} · expires in about two minutes"

/**
 * Single-lined, control-stripped, whitespace-collapsed display text capped at
 * [maxCodePoints] whole code points. Peer-controlled names enter notifications
 * and semantics descriptions only through this function, so a newline, a NUL,
 * or a half surrogate pair can never reach the UI.
 */
fun sanitizeDisplayText(raw: String, maxCodePoints: Int = 80): String {
    val cleaned = StringBuilder(raw.length)
    var pendingSpace = false
    for (ch in raw) {
        if (ch.isWhitespace() || ch.isISOControl()) {
            if (cleaned.isNotEmpty()) pendingSpace = true
        } else {
            if (pendingSpace) {
                cleaned.append(' ')
                pendingSpace = false
            }
            cleaned.append(ch)
        }
    }
    val collapsed = cleaned.toString().trim()
    if (collapsed.codePointCount(0, collapsed.length) <= maxCodePoints) return collapsed
    return collapsed.substring(0, collapsed.offsetByCodePoints(0, maxCodePoints))
}
