package org.clopsie.app.link

/**
 * Attempt accounting for one pairing invite.
 *
 * Only a completed SPAKE2 guess (a confirmation MAC that does not verify)
 * counts against the invite, and one source can burn at most
 * [maxAttemptsPerSource] of them, so a bad peer cannot exhaust every attempt by
 * sending garbage or by retrying. Exactly one attempt is in flight at a time;
 * an abandoned attempt is released by its deadline, so a dropped connection
 * cannot wedge pairing, and a stale attempt's later abort/consume cannot
 * release a newer one.
 */
class LinkPairingGate(
    private val maxAttempts: Int = DEFAULT_MAX_ATTEMPTS,
    private val maxAttemptsPerSource: Int = DEFAULT_MAX_ATTEMPTS_PER_SOURCE,
    private val attemptDeadlineMs: Long = DEFAULT_ATTEMPT_DEADLINE_MS,
) {
    data class Invite(val code: String, val expiresAtMs: Long)

    sealed interface Decision {
        data class Ready(val code: String, val attemptId: Long) : Decision
        data class Rejected(val reason: String) : Decision
    }

    private var invite: Invite? = null
    private var attempts = 0
    private var nextAttemptId = 0L
    private var inFlightId = 0L
    private var inFlightSinceMs = 0L
    private val sourceFailures = HashMap<String, Int>()

    @Synchronized
    fun newInvite(code: String, expiresAtMs: Long) {
        invite = Invite(code, expiresAtMs)
        attempts = 0
        // nextAttemptId stays monotonic: a stale attempt from an older invite
        // must never match a newer one.
        inFlightId = 0L
        inFlightSinceMs = 0L
        sourceFailures.clear()
    }

    @Synchronized
    fun activeInvite(): Invite? = invite

    @Synchronized
    fun clear() {
        invite = null
        attempts = 0
        inFlightId = 0L
        inFlightSinceMs = 0L
        sourceFailures.clear()
    }

    /** Reserve the single in-flight attempt slot without counting an attempt yet. */
    @Synchronized
    fun begin(nowMs: Long, passwordKind: String, source: String): Decision {
        val current = invite ?: return Decision.Rejected("No active pairing code")
        if (nowMs > current.expiresAtMs) {
            clearLocked()
            return Decision.Rejected("Pairing code expired")
        }
        if (attempts >= maxAttempts) {
            clearLocked()
            return Decision.Rejected("Too many pairing attempts")
        }
        if ((sourceFailures[source] ?: 0) >= maxAttemptsPerSource) {
            return Decision.Rejected("Too many failed pairing attempts from this device")
        }
        if (inFlightId != 0L && nowMs - inFlightSinceMs < attemptDeadlineMs) {
            return Decision.Rejected("Another pairing attempt is already in progress")
        }
        if (passwordKind != "code") return Decision.Rejected("No active pairing secret")
        nextAttemptId += 1
        inFlightId = nextAttemptId
        inFlightSinceMs = nowMs
        return Decision.Ready(current.code, inFlightId)
    }

    /** Release an attempt that never became a password guess (malformed message, timeout, I/O error). */
    @Synchronized
    fun abort(attemptId: Long) {
        if (inFlightId == attemptId) {
            inFlightId = 0L
            inFlightSinceMs = 0L
        }
    }

    /**
     * A SPAKE2 confirmation failed: count it globally and against its source.
     * A SAS the human declined after a verified confirmation MAC counts here
     * too: the guess was valid, the pairing was not.
     */
    @Synchronized
    fun failedGuess(attemptId: Long, nowMs: Long, source: String) {
        if (inFlightId == attemptId) {
            inFlightId = 0L
            inFlightSinceMs = 0L
        }
        val current = invite ?: return
        if (nowMs > current.expiresAtMs) {
            clearLocked()
            return
        }
        attempts += 1
        sourceFailures[source] = (sourceFailures[source] ?: 0) + 1
        if (attempts >= maxAttempts) clearLocked()
    }

    /** Consume the invite after both SPAKE2 confirmation MACs verified. */
    @Synchronized
    fun consume(attemptId: Long, nowMs: Long): Boolean {
        if (inFlightId != attemptId) return false
        inFlightId = 0L
        inFlightSinceMs = 0L
        val current = invite ?: return false
        if (nowMs > current.expiresAtMs) {
            clearLocked()
            return false
        }
        clearLocked()
        return true
    }

    private fun clearLocked() {
        invite = null
        attempts = 0
        inFlightId = 0L
        inFlightSinceMs = 0L
        sourceFailures.clear()
    }

    companion object {
        const val DEFAULT_MAX_ATTEMPTS = 5
        const val DEFAULT_MAX_ATTEMPTS_PER_SOURCE = 2
        // Must stay above the 105 s SAS dialog plus the confirm round trip, or
        // a second attempt could start while the first dialog is still open.
        const val DEFAULT_ATTEMPT_DEADLINE_MS = 135_000L
    }
}
