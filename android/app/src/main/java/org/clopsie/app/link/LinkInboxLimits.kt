package org.clopsie.app.link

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
}

class TransferLimitException(message: String) : Exception(message)

/** Result of resolving an offer decision from the UI. */
class IncomingOfferBroker {
    private val pending = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.CompletableFuture<Boolean>>()

    /** Blocks until the user accepts/rejects, or returns false on timeout. */
    fun request(transferId: String, timeoutMs: Long = LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS): Boolean {
        val future = java.util.concurrent.CompletableFuture<Boolean>()
        if (pending.putIfAbsent(transferId, future) != null) return false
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
        val ids = pending.keys.toList()
        for (id in ids) pending.remove(id)?.complete(false)
    }

    fun pendingIds(): Set<String> = pending.keys.toSet()
}
