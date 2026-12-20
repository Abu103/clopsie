package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.UUID

class LinkPairingLoopbackTest {
    @get:Rule
    val temp = TemporaryFolder()

    private class TestCallbacks(private val code: String) : LinkServerCallbacks {
        @Volatile
        var attempts = 0
        @Volatile
        var consumed = false
        @Volatile
        var listeningPort = -1
        @Volatile
        var lastSas: String? = null
        @Volatile
        var pairedPeer: PairedPeer? = null
        @Volatile
        var failure: String? = null
        @Volatile
        var acceptOffer = true
        @Volatile
        var confirmCalls = 0
        @Volatile
        var failedAttempts = 0
        @Volatile
        var confirmPeerName: String? = null
        @Volatile
        var confirmAction: (String, String, String) -> Boolean = { _, _, _ -> true }

        override fun beginPairingAttempt(passwordKind: String, source: String): PairingAttemptDecision {
            if (consumed) return PairingAttemptDecision.Rejected("No active pairing code")
            if (passwordKind != "code") return PairingAttemptDecision.Rejected("No active pairing secret")
            if (attempts >= 5) return PairingAttemptDecision.Rejected("Too many pairing attempts")
            attempts += 1
            return PairingAttemptDecision.Ready(code, attemptId = attempts.toLong())
        }

        override fun failPairingAttempt(attemptId: Long, source: String) {
            failedAttempts += 1
        }

        override fun abortPairingAttempt(attemptId: Long) = Unit

        override fun consumePairingInvite(attemptId: Long): Boolean {
            if (consumed) return false
            consumed = true
            return true
        }

        override fun confirmPairingSas(peerName: String, peerFingerprint: String, sas: String): Boolean {
            confirmCalls += 1
            confirmPeerName = peerName
            return confirmAction(peerName, peerFingerprint, sas)
        }

        override fun onPeerPaired(peer: PairedPeer) {
            pairedPeer = peer
        }

        override fun onPairingSas(peer: PairedPeer, sas: String) {
            lastSas = sas
        }

        override fun requestOfferDecision(peer: PairedPeer, offer: OfferMessage): Boolean = acceptOffer

        override fun onTextMessage(peer: PairedPeer, message: TextMessage) = Unit

        override fun onTransferStarted(peer: PairedPeer, offer: OfferMessage) = Unit

        override fun onTransferProgress(peer: PairedPeer, transferId: String, written: Long, total: Long) = Unit

        override fun onTransferCompleted(
            peer: PairedPeer,
            completed: CompletedTransfer,
            offer: OfferMessage?,
        ) = Unit

        override fun onTransferFailed(peer: PairedPeer?, transferId: String?, reason: String) {
            failure = reason
        }

        override fun onServerError(message: String) {
            failure = message
        }

        override fun onServerListening(port: Int) {
            listeningPort = port
        }
    }

    private fun localIdentity(name: String): LocalLinkIdentity =
        LocalLinkIdentity(UUID.randomUUID().toString(), name, LinkCrypto.generateIdentity("Clopsie $name"))

    private class Fixture(root: File, code: String) {
        val hostIdentity = LocalLinkIdentity(
            UUID.randomUUID().toString(),
            "Host Android",
            LinkCrypto.generateIdentity("Clopsie host"),
        )
        val clientIdentity = LocalLinkIdentity(
            UUID.randomUUID().toString(),
            "Client Android",
            LinkCrypto.generateIdentity("Clopsie client"),
        )
        val hostStore = LinkPeerStore(File(root, "host-peers.json"))
        val clientStore = LinkPeerStore(File(root, "client-peers.json"))
        val callbacks = TestCallbacks(code)
        val server = LinkServer(hostIdentity, hostStore, File(root, "inbox"), callbacks).also { it.start(0) }
        val client = LinkClient(clientIdentity, clientStore)
        val port: Int get() = callbacks.listeningPort

        fun close() {
            server.stop()
        }
    }

    @Test
    fun kotlinClientAndHostCompleteSpake2PairingOverTlsLoopback() {
        val fixture = Fixture(temp.newFolder("loopback"), "482913")
        try {
            assertTrue(fixture.port > 0)
            var clientSas: String? = null
            var clientConfirms = 0
            val peer = fixture.client.pair(
                host = "127.0.0.1",
                port = fixture.port,
                code = "482913",
                expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                onSas = { clientSas = it },
                confirmSas = { _, _, _ ->
                    clientConfirms += 1
                    true
                },
            )
            assertEquals(fixture.hostIdentity.deviceId, peer.id)
            assertEquals(fixture.hostIdentity.identity.fingerprint, peer.fingerprint)
            assertEquals(peer.id, fixture.clientStore.findById(peer.id)?.id)
            assertEquals(
                fixture.clientIdentity.deviceId,
                fixture.hostStore.findById(fixture.clientIdentity.deviceId)?.id,
            )
            assertNotNull(clientSas)
            assertEquals(clientSas, fixture.callbacks.lastSas)
            assertTrue(fixture.callbacks.consumed)
            assertEquals(1, fixture.callbacks.attempts)
            assertEquals(1, clientConfirms)
            assertEquals(1, fixture.callbacks.confirmCalls)
            assertEquals("Client Android", fixture.callbacks.confirmPeerName)
            assertNull(fixture.callbacks.failure)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun clientDeclinesSasNeitherSidePersistsAndInviteIsNotConsumed() {
        val fixture = Fixture(temp.newFolder("client-decline"), "482913")
        try {
            val error = assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "482913",
                    expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                    confirmSas = { _, _, _ -> false },
                )
            }
            assertTrue(error.message?.contains("SAS not confirmed") == true)
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
            assertFalse(fixture.callbacks.consumed)
            assertNull(fixture.callbacks.pairedPeer)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun hostDeclinesSasClientSeesRejectAndTheSameCodeRetries() {
        val fixture = Fixture(temp.newFolder("host-decline"), "482913")
        try {
            fixture.callbacks.confirmAction = { _, _, _ -> false }
            val error = assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "482913",
                    expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                )
            }
            assertTrue(error.message?.contains("SAS was not confirmed") == true)
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
            assertFalse(fixture.callbacks.consumed)
            assertEquals(1, fixture.callbacks.failedAttempts)
            assertEquals(1, fixture.callbacks.confirmCalls)

            // The declined attempt consumed no invite: the same code pairs now.
            fixture.callbacks.confirmAction = { _, _, _ -> true }
            val peer = fixture.client.pair(
                host = "127.0.0.1",
                port = fixture.port,
                code = "482913",
                expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
            )
            assertEquals(peer.id, fixture.clientStore.findById(peer.id)?.id)
            assertTrue(fixture.callbacks.consumed)
            assertEquals(2, fixture.callbacks.confirmCalls)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun clientSasTimeoutAbortsBeforePersisting() {
        val fixture = Fixture(temp.newFolder("client-timeout"), "482913")
        val broker = SasConfirmationBroker(onPending = {}, timeoutMs = 100L)
        try {
            val error = assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "482913",
                    expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                    confirmSas = { sas, name, fingerprint ->
                        broker.confirm(name, fingerprint, sas, "client")
                    },
                )
            }
            assertTrue(error.message?.contains("SAS not confirmed") == true)
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
            assertFalse(fixture.callbacks.consumed)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun hostSasTimeoutRejectsWithoutPersisting() {
        val fixture = Fixture(temp.newFolder("host-timeout"), "482913")
        val broker = SasConfirmationBroker(onPending = {}, timeoutMs = 100L)
        fixture.callbacks.confirmAction = { name, fingerprint, sas ->
            broker.confirm(name, fingerprint, sas, "host")
        }
        try {
            val error = assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "482913",
                    expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                )
            }
            assertTrue(error.message?.contains("SAS was not confirmed") == true)
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
            assertEquals(1, fixture.callbacks.failedAttempts)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun expectedSasMismatchAbortsBeforeTheConfirmHook() {
        val fixture = Fixture(temp.newFolder("sas-mismatch"), "482913")
        var clientConfirms = 0
        try {
            val error = assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "482913",
                    expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                    expectedSas = "000000",
                    confirmSas = { _, _, _ ->
                        clientConfirms += 1
                        true
                    },
                )
            }
            assertTrue(error.message?.contains("SAS mismatch") == true)
            assertEquals(0, clientConfirms)
            assertEquals(0, fixture.callbacks.confirmCalls)
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
        } finally {
            fixture.close()
        }
    }

    @Test
    fun slowConfirmationStillPairsWithinTheWindow() {
        val fixture = Fixture(temp.newFolder("slow-confirm"), "482913")
        try {
            val peer = fixture.client.pair(
                host = "127.0.0.1",
                port = fixture.port,
                code = "482913",
                expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                confirmSas = { _, _, _ ->
                    Thread.sleep(1_000)
                    true
                },
            )
            assertEquals(peer.id, fixture.clientStore.findById(peer.id)?.id)
            assertTrue(fixture.callbacks.consumed)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun manualCodePairingWithoutPinPinsTheTlsCertificateFromTheVerifiedExchange() {
        val fixture = Fixture(temp.newFolder("no-pin"), "482913")
        try {
            val peer = fixture.client.pair("127.0.0.1", fixture.port, "482913", expectedFingerprint = null)
            assertEquals(fixture.hostIdentity.identity.fingerprint, peer.fingerprint)
            assertEquals(peer.id, fixture.clientStore.findById(peer.id)?.id)
            assertEquals(
                fixture.clientIdentity.deviceId,
                fixture.hostStore.findById(fixture.clientIdentity.deviceId)?.id,
            )
        } finally {
            fixture.close()
        }
    }

    @Test
    fun wrongCodeIsRejectedAndNeitherSidePersistsAPeer() {
        val fixture = Fixture(temp.newFolder("wrong-code"), "482913")
        try {
            val error = assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "000000",
                    expectedFingerprint = fixture.hostIdentity.identity.fingerprint,
                )
            }
            assertTrue(
                error.message?.contains("rejected", ignoreCase = true) == true ||
                    error.message?.contains("confirmation", ignoreCase = true) == true,
            )
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
            assertNull(fixture.callbacks.pairedPeer)
            assertFalse(fixture.callbacks.consumed)
            assertEquals(1, fixture.callbacks.attempts)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun legacyPairRequestIsRejectedWithSpake2ReasonAndNoPeerStored() {
        val fixture = Fixture(temp.newFolder("legacy"), "482913")
        var session: LinkSession? = null
        try {
            val opened = LinkSession.openClient(
                host = "127.0.0.1",
                port = fixture.port,
                localDevice = fixture.clientIdentity.toDevice(),
                identity = fixture.clientIdentity.identity,
                expectedServerFingerprints = setOf(fixture.hostIdentity.identity.fingerprint),
            )
            session = opened
            opened.setReadTimeout(5_000)
            opened.send(
                PairRequestMessage(
                    code = "482913",
                    device = fixture.clientIdentity.toDevice(),
                    fingerprint = fixture.clientIdentity.identity.fingerprint,
                ),
            )
            var rejection: PairRejectMessage? = null
            while (rejection == null) {
                val frame = opened.read() ?: break
                val message = (frame as? LinkFrame.Json)?.message ?: continue
                if (message is PairRejectMessage) rejection = message
                if (message is ErrorMessage) throw AssertionError("Unexpected error: ${message.code}")
            }
            assertNotNull(rejection)
            assertTrue(rejection!!.reason?.contains("SPAKE2", ignoreCase = true) == true)
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
            assertEquals(0, fixture.callbacks.attempts)
        } finally {
            try {
                session?.close()
            } catch (_: Exception) {
                // ignore
            }
            fixture.close()
        }
    }

    @Test
    fun wrongExpectedFingerprintFailsTlsBeforeSpake2AndPersistsNothing() {
        val fixture = Fixture(temp.newFolder("bad-pin"), "482913")
        try {
            assertThrows(Exception::class.java) {
                fixture.client.pair(
                    host = "127.0.0.1",
                    port = fixture.port,
                    code = "482913",
                    expectedFingerprint = "0".repeat(64),
                )
            }
            assertNull(fixture.callbacks.pairedPeer)
            assertEquals(0, fixture.callbacks.attempts)
            assertNull(fixture.clientStore.findById(fixture.hostIdentity.deviceId))
            assertNull(fixture.hostStore.findById(fixture.clientIdentity.deviceId))
        } finally {
            fixture.close()
        }
    }
}
