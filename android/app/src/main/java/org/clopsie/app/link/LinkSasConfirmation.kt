package org.clopsie.app.link

import androidx.compose.runtime.Immutable
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

// Parent decision (2026-12-20): 105 s sits under the 120 s interactive
// pairing windows merged in #40, leaving 15 s for the confirm/reject round trip.
const val SAS_CONFIRM_TIMEOUT_MS = 105_000L

/**
 * One short-authentication-string confirmation waiting for the human.
 *
 * The SAS is only ever published through [SasConfirmationBroker]'s callback:
 * it is never logged, persisted, or put in a notification.
 */
@Immutable
data class PendingSasConfirmation(
    val id: Long,
    val sas: String,
    val peerName: String,
    val peerFingerprint: String,
    val role: String,
    val expiresAtMs: Long,
)

/**
 * Blocking SAS confirmation shared by both pairing roles.
 *
 * Exactly one confirmation may wait at a time. [confirm] blocks the pairing
 * thread until the UI resolves it, it times out, or [cancelAll] releases it;
 * every path that is not an explicit "numbers match" returns false, the safe
 * default, and nothing is persisted by the caller.
 */
class SasConfirmationBroker(
    private val onPending: (PendingSasConfirmation?) -> Unit,
    private val timeoutMs: Long = SAS_CONFIRM_TIMEOUT_MS,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val lock = Any()
    private val ids = AtomicLong(0L)
    private var pending: PendingSasConfirmation? = null
    private var future: CompletableFuture<Boolean>? = null

    /**
     * Publishes the SAS and blocks until resolved. Returns false immediately
     * when another confirmation is already pending, and false on timeout or
     * cancellation. The pending value is published while holding [lock] so a
     * resolve from a previous attempt can never clear a newer one.
     */
    fun confirm(peerName: String, peerFingerprint: String, sas: String, role: String): Boolean {
        val id = ids.incrementAndGet()
        val waiter = CompletableFuture<Boolean>()
        synchronized(lock) {
            if (pending != null) return false
            val item = PendingSasConfirmation(
                id = id,
                sas = sas,
                peerName = peerName,
                peerFingerprint = peerFingerprint,
                role = role,
                expiresAtMs = clock() + timeoutMs,
            )
            pending = item
            future = waiter
            onPending(item)
        }
        return try {
            waiter.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            false
        } finally {
            synchronized(lock) {
                if (pending?.id == id) {
                    pending = null
                    future = null
                    onPending(null)
                }
            }
        }
    }

    /** Resolves the pending confirmation; a stale id changes nothing. */
    fun resolve(id: Long, confirmed: Boolean): Boolean {
        synchronized(lock) {
            val current = pending ?: return false
            if (current.id != id) return false
            val waiter = future ?: return false
            pending = null
            future = null
            onPending(null)
            waiter.complete(confirmed)
            return true
        }
    }

    /** Releases a pending confirmation with false; used when the service stops. */
    fun cancelAll() {
        synchronized(lock) {
            val waiter = future
            if (pending == null && waiter == null) return
            pending = null
            future = null
            onPending(null)
            waiter?.complete(false)
        }
    }
}
