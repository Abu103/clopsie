package org.clopsie.app.link

import org.clopsie.app.core.toFixed
import kotlin.math.max

/** Measurements collected by a health probe for one transport to one peer. */
data class TransportCandidate(
    val kind: LinkTransportKind,
    val available: Boolean,
    val latencyMs: Double? = null,
    val throughputMbps: Double? = null,
    val recentFailures: Int = 0,
)

data class TransportSelection(
    val kind: LinkTransportKind,
    val score: Double,
    val reason: String,
)

/**
 * Transport scoring mirroring packages/link-core/src/index.ts. Small payloads
 * prefer latency; large payloads prefer throughput with a latency adjustment.
 * Each recent failure subtracts a fixed penalty.
 */
object LinkScoring {
    fun scoreCandidate(candidate: TransportCandidate, payloadBytes: Long): Double {
        if (!candidate.available) return Double.NEGATIVE_INFINITY
        val latency = max(0.0, candidate.latencyMs ?: 100.0)
        val throughput = max(0.0, candidate.throughputMbps ?: 1.0)
        val failures = max(0, candidate.recentFailures).toDouble()
        val base = if (payloadBytes >= LinkProtocol.LARGE_PAYLOAD_BYTES) {
            (throughput * 100.0) / (1.0 + latency / 100.0)
        } else {
            100.0 / (1.0 + latency / 20.0)
        }
        return base - failures * 50.0
    }

    fun chooseTransport(
        candidates: List<TransportCandidate>,
        payloadBytes: Long,
        preference: LinkPreference = LinkPreference.AUTO,
    ): TransportSelection? {
        if (preference != LinkPreference.AUTO) {
            val forcedKind = when (preference) {
                LinkPreference.ADB -> LinkTransportKind.ADB
                LinkPreference.LAN -> LinkTransportKind.LAN
                LinkPreference.AUTO -> throw IllegalStateException("unreachable")
            }
            val forced = candidates.firstOrNull { it.kind == forcedKind && it.available } ?: return null
            return TransportSelection(
                kind = forcedKind,
                score = scoreCandidate(forced, payloadBytes),
                reason = "forced by --transport ${preference.id}",
            )
        }

        var best: TransportSelection? = null
        for (candidate in candidates) {
            val score = scoreCandidate(candidate, payloadBytes)
            if (!score.isFinite()) continue
            if (best == null || score > best.score) {
                val large = payloadBytes >= LinkProtocol.LARGE_PAYLOAD_BYTES
                val latency = max(0.0, candidate.latencyMs ?: 100.0)
                val throughput = max(0.0, candidate.throughputMbps ?: 1.0)
                val failures = max(0, candidate.recentFailures)
                val metric = if (large) {
                    "${throughput.toFixed(1)} Mbps, ${latency.toFixed(0)} ms"
                } else {
                    "${latency.toFixed(0)} ms"
                }
                best = TransportSelection(
                    kind = candidate.kind,
                    score = score,
                    reason = "${candidate.kind.id} best ${if (large) "throughput" else "latency"} score ($metric, $failures recent failures)",
                )
            }
        }
        return best
    }
}
