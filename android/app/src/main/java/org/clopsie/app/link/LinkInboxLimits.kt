package org.clopsie.app.link

import org.clopsie.app.core.concurrentSnapshot
import org.clopsie.app.core.concurrentSnapshotSet

/** Shared inbox limits and stale-part defaults for the receiver. */
object LinkInboxLimits {
    /** Default per-transfer cap (512 MiB) before a user even sees the offer. */
    const val DEFAULT_MAX_TRANSFER_BYTES = 512L * 1024 * 1024
    /** Keep a safety margin free so verification/commit cannot fill the volume. */
    const val FREE_SPACE_MARGIN_BYTES = 16L * 1024 * 1024
    /** Unfinished `.part` files older than 24 hours are removed on maintenance. */
    const val STALE_PART_AGE_MS = 24L * 60 * 60 * 1000
    /** Incoming offers wait this long for an explicit user accept/reject. */
    const val OFFER_DECISION_TIMEOUT_MS = 120_000L
    /** At most this many incoming offers wait for a user decision at once. */
    const val MAX_PENDING_OFFERS = 8
    /** A completed-transfer ledger entry is kept this long for idempotent retries. */
    const val DONE_LEDGER_MAX_AGE_MS = 7L * 24 * 60 * 60 * 1000
    /** Upper bound on retained completed-transfer ledger entries. */
    const val DONE_LEDGER_MAX_ENTRIES = 1024
}

class TransferLimitException(message: String) : Exception(message)

/** Result of resolving an offer decision from the UI. */
class IncomingOfferBroker(
    private val maxPending: Int = LinkInboxLimits.MAX_PENDING_OFFERS,
) {
    private val pending = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.CompletableFuture<Boolean>>()
    private val admission = Any()

    /** Blocks until the user accepts/rejects, or returns false on timeout or when bounded. */
    fun request(transferId: String, timeoutMs: Long = LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS): Boolean {
        val future = java.util.concurrent.CompletableFuture<Boolean>()
        val admitted = synchronized(admission) {
            when {
                pending.containsKey(transferId) -> false
                pending.size >= maxPending -> false
                else -> {
                    pending[transferId] = future
                    true
                }
            }
        }
        if (!admitted) return false
        return try {
            future.get(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            false
        } finally {
            pending.remove(transferId, future)
        }
    }

    fun resolve(transferId: String, accept: Boolean): Boolean {
        val future = pending[transferId] ?: return false
        return future.complete(accept)
    }

    fun cancel(transferId: String) {
        pending.remove(transferId)?.complete(false)
    }

    fun cancelAll() {
        val ids = pending.keys.concurrentSnapshot()
        for (id in ids) pending.remove(id)?.complete(false)
    }

    fun pendingIds(): Set<String> = pending.keys.concurrentSnapshotSet()
}
