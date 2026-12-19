package org.clopsie.app.link

import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertificateException
import java.util.Collections
import java.util.IdentityHashMap
import javax.net.ssl.SSLException

/** Why the phone-side ADB reverse candidate did not work. */
enum class AdbCandidateProblem {
    /** Nothing answered on the loopback port: no tunnel, tunnel down, or nothing listening. */
    UNREACHABLE,

    /** The port answered too slowly: a stale tunnel to a PC that is not serving Link. */
    TIMEOUT,

    /** Something answered, but not the paired PC: another service owns the port. */
    WRONG_PEER,
}

/**
 * Pure classifier and copy for the phone-to-PC ADB reverse candidate.
 *
 * Raw exception text never reaches the UI: it can carry peer-controlled or
 * transport-internal detail and it is not actionable. The classified message
 * names the port and the exact PC command instead.
 */
object LinkAdbDiagnostics {
    /** The PC command that forwards the phone-side port to the PC's Link listener. */
    fun adbReverseCommand(reversePort: Int): String =
        "adb reverse tcp:$reversePort tcp:${LinkProtocol.DEFAULT_PORT}"

    /** The PC command that clears a stale or conflicting phone-side reverse spec. */
    fun adbRemoveReverseCommand(reversePort: Int): String = "adb reverse --remove tcp:$reversePort"

    /**
     * Walks the cause chain. Timeout wins over a wrapping TLS failure (a TLS
     * read that timed out is a timeout, not a wrong peer), connect failures are
     * unreachable, and TLS/certificate/protocol failures are the wrong peer.
     * Everything else stays UNREACHABLE: no wrong-peer claim without evidence.
     */
    fun classifyAdbProbeError(error: Throwable): AdbCandidateProblem {
        val chain = causeChain(error)
        return when {
            chain.any { it is SocketTimeoutException } -> AdbCandidateProblem.TIMEOUT
            chain.any { it is ConnectException || it is UnknownHostException } ->
                AdbCandidateProblem.UNREACHABLE
            chain.any { it is SSLException || it is CertificateException || it is LinkProtocolException } ->
                AdbCandidateProblem.WRONG_PEER
            else -> AdbCandidateProblem.UNREACHABLE
        }
    }

    /** User-facing copy for [problem]; contains only ports and commands. */
    fun adbCandidateMessage(problem: AdbCandidateProblem, reversePort: Int): String = when (problem) {
        AdbCandidateProblem.UNREACHABLE ->
            "No answer on 127.0.0.1:$reversePort. On the PC, run: ${adbReverseCommand(reversePort)}, " +
                "then keep clopsie link listen running there."
        AdbCandidateProblem.TIMEOUT ->
            "127.0.0.1:$reversePort did not answer in time. The tunnel may forward to a PC that is not " +
                "listening; start clopsie link listen on the PC, or check the port matches the PC command."
        AdbCandidateProblem.WRONG_PEER ->
            "Something answered on 127.0.0.1:$reversePort but it is not the paired PC. Another app may own " +
                "that phone port: run ${adbRemoveReverseCommand(reversePort)} on the PC and re-run the reverse " +
                "command, or pick a different port below and use the same number on the PC (--reverse-port $reversePort)."
    }

    private fun causeChain(error: Throwable): List<Throwable> {
        val chain = ArrayList<Throwable>(4)
        val seen = Collections.newSetFromMap(IdentityHashMap<Throwable, Boolean>())
        var current: Throwable? = error
        while (current != null && chain.size < MAX_CAUSE_DEPTH && seen.add(current)) {
            chain.add(current)
            current = current.cause
        }
        return chain
    }

    private const val MAX_CAUSE_DEPTH = 8
}

/** Internal carrier: an ADB probe failure already classified for the user. */
internal class AdbProbeException(
    val problem: AdbCandidateProblem,
    cause: Throwable,
) : Exception(cause.message, cause)