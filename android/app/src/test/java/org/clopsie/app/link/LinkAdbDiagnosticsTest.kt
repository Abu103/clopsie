package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.cert.CertificateException
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException

class LinkAdbDiagnosticsTest {
    private val port = LinkProtocol.ADB_REVERSE_PORT

    @Test
    fun timeoutExceptionClassifiesAsTimeout() {
        assertEquals(
            AdbCandidateProblem.TIMEOUT,
            LinkAdbDiagnostics.classifyAdbProbeError(SocketTimeoutException("read timed out")),
        )
    }

    @Test
    fun connectAndUnknownHostClassifyAsUnreachable() {
        assertEquals(
            AdbCandidateProblem.UNREACHABLE,
            LinkAdbDiagnostics.classifyAdbProbeError(ConnectException("Connection refused")),
        )
        assertEquals(
            AdbCandidateProblem.UNREACHABLE,
            LinkAdbDiagnostics.classifyAdbProbeError(UnknownHostException("127.0.0.1")),
        )
    }

    @Test
    fun tlsCertificateAndProtocolFailuresClassifyAsWrongPeer() {
        assertEquals(
            AdbCandidateProblem.WRONG_PEER,
            LinkAdbDiagnostics.classifyAdbProbeError(SSLHandshakeException("handshake failed")),
        )
        assertEquals(
            AdbCandidateProblem.WRONG_PEER,
            LinkAdbDiagnostics.classifyAdbProbeError(CertificateException("Peer certificate fingerprint is not pinned")),
        )
        assertEquals(
            AdbCandidateProblem.WRONG_PEER,
            LinkAdbDiagnostics.classifyAdbProbeError(LinkProtocolException("Loopback candidate reached this device itself")),
        )
    }

    @Test
    fun unknownFailuresStayUnreachableInsteadOfClaimingAWrongPeer() {
        assertEquals(
            AdbCandidateProblem.UNREACHABLE,
            LinkAdbDiagnostics.classifyAdbProbeError(IOException("connection reset")),
        )
    }

    @Test
    fun classificationWalksTheCauseChain() {
        val wrapped = IOException("outer", ConnectException("Connection refused"))
        assertEquals(AdbCandidateProblem.UNREACHABLE, LinkAdbDiagnostics.classifyAdbProbeError(wrapped))

        // A TLS read that timed out is a timeout, not a wrong peer.
        val tlsTimeout = SSLException("tls", SocketTimeoutException("read timed out"))
        assertEquals(AdbCandidateProblem.TIMEOUT, LinkAdbDiagnostics.classifyAdbProbeError(tlsTimeout))
    }

    @Test
    fun unreachableMessageNamesThePortAndTheExactReverseCommand() {
        val message = LinkAdbDiagnostics.adbCandidateMessage(AdbCandidateProblem.UNREACHABLE, port)
        assertTrue(message.contains("127.0.0.1:$port"))
        assertTrue(message.contains("adb reverse tcp:$port tcp:${LinkProtocol.DEFAULT_PORT}"))
        assertTrue(message.contains("clopsie link listen"))
    }

    @Test
    fun timeoutMessageNamesThePortAndAsksForThePcListener() {
        val message = LinkAdbDiagnostics.adbCandidateMessage(AdbCandidateProblem.TIMEOUT, port)
        assertTrue(message.contains("127.0.0.1:$port"))
        assertTrue(message.contains("clopsie link listen"))
    }

    @Test
    fun wrongPeerMessageNamesThePortAndTheRemoveCommand() {
        val message = LinkAdbDiagnostics.adbCandidateMessage(AdbCandidateProblem.WRONG_PEER, port)
        assertTrue(message.contains("127.0.0.1:$port"))
        assertTrue(message.contains("adb reverse --remove tcp:$port"))
        assertTrue(message.contains("--reverse-port"))
    }

    @Test
    fun messagesCarryNoFingerprintOrRawExceptionText() {
        val fingerprintLike = Regex("[0-9a-f]{64}")
        val secretCause = "secret=abcdef0123456789"
        for (problem in AdbCandidateProblem.entries) {
            val message = LinkAdbDiagnostics.adbCandidateMessage(problem, port)
            assertFalse("$problem leaks a fingerprint-like value", fingerprintLike.containsMatchIn(message))
            assertFalse("$problem echoes raw exception text", message.contains(secretCause))
            assertFalse("$problem echoes an exception class name", message.contains("Exception"))
        }
    }
}