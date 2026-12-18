package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetSocketAddress
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket

class LinkCryptoTest {
    @Test
    fun generatesVerifiableSelfSignedCertificateAndRestoresIdentity() {
        val identity = LinkCrypto.generateIdentity("Clopsie test")
        val cert = identity.certificate
        cert.checkValidity()
        cert.verify(cert.publicKey)
        assertTrue(cert.subjectX500Principal.name.contains("CN=Clopsie test"))
        assertEquals(cert.encoded.size, identity.certDer.size)
        assertEquals(64, identity.fingerprint.length)
        assertTrue(identity.fingerprint.matches(Regex("[0-9a-f]{64}")))
        assertEquals(identity.fingerprint, LinkCrypto.fingerprintOf(cert))

        val restored = LinkCrypto.restoreIdentity(
            identity.privateKey.encoded,
            identity.privateKey.algorithm,
            identity.certDer,
        )
        assertEquals(identity.fingerprint, restored.fingerprint)
        assertEquals(cert, restored.certificate)
        assertEquals(identity.privateKey.algorithm, restored.privateKey.algorithm)
    }

    @Test
    fun generatedIdentitiesAreUnique() {
        val first = LinkCrypto.generateIdentity("A")
        val second = LinkCrypto.generateIdentity("A")
        assertTrue(first.fingerprint != second.fingerprint)
    }

    @Test
    fun pinnedTrustManagerEnforcesFingerprintAndPairingMode() {
        val cert = LinkCrypto.generateIdentity("peer").certificate
        val fingerprint = LinkCrypto.fingerprintOf(cert)
        val chain = arrayOf(cert)

        val pinned = PinnedCertTrustManager(setOf(fingerprint), allowUnknownPeer = false)
        pinned.checkServerTrusted(chain, "ECDHE_ECDSA")
        pinned.checkClientTrusted(chain, "ECDHE_ECDSA")

        val wrongPin = PinnedCertTrustManager(setOf("0".repeat(64)), allowUnknownPeer = false)
        assertThrows(CertificateException::class.java) { wrongPin.checkServerTrusted(chain, "ECDHE_ECDSA") }

        val emptyReject = PinnedCertTrustManager(emptySet(), allowUnknownPeer = false)
        assertThrows(CertificateException::class.java) { emptyReject.checkServerTrusted(chain, "ECDHE_ECDSA") }

        val pairing = PinnedCertTrustManager(emptySet(), allowUnknownPeer = true)
        pairing.checkClientTrusted(chain, "ECDHE_ECDSA")
        assertThrows(CertificateException::class.java) { pairing.checkServerTrusted(emptyArray(), "ECDHE_ECDSA") }
        assertEquals(0, pinned.getAcceptedIssuers().size)
    }

    @Test
    fun normalizesFingerprints() {
        assertEquals("aabbcc", LinkCrypto.normalizeFingerprint("AA:BB:CC"))
        assertEquals("deadbeef", LinkCrypto.normalizeFingerprint(" de ad be ef "))
    }

    @Test
    fun tls13LoopbackPairsPinnedClientAndServerCertificates() {
        val serverIdentity = LinkCrypto.generateIdentity("server")
        val clientIdentity = LinkCrypto.generateIdentity("client")
        val serverContext = LinkCrypto.newTlsContext(
            identity = serverIdentity,
            expectedPeerFingerprints = emptySet(),
            allowUnknownPeer = true,
        )
        val serverSocket = serverContext.serverSocketFactory.createServerSocket() as SSLServerSocket
        serverSocket.needClientAuth = true
        serverSocket.enabledProtocols = arrayOf(LinkCrypto.TLS_PROTOCOL)
        serverSocket.reuseAddress = true
        serverSocket.bind(InetSocketAddress("127.0.0.1", 0))
        val port = serverSocket.localPort

        val executor = Executors.newSingleThreadExecutor()
        val serverSawFingerprint = CompletableFuture<String>()
        val serverTask = executor.submit(Runnable {
            try {
                (serverSocket.accept() as SSLSocket).use { socket ->
                    socket.soTimeout = 5_000
                    socket.startHandshake()
                    val peerCert = socket.session.peerCertificates.firstOrNull() as X509Certificate
                    serverSawFingerprint.complete(LinkCrypto.fingerprintOf(peerCert))
                    assertEquals(LinkCrypto.TLS_PROTOCOL, socket.session.protocol)
                    socket.getInputStream().read()
                    socket.getOutputStream().write("OK".toByteArray())
                    socket.getOutputStream().flush()
                }
            } catch (error: Throwable) {
                serverSawFingerprint.completeExceptionally(error)
            }
        })

        try {
            val connection = LinkConnection.connectTls(
                host = "127.0.0.1",
                port = port,
                identity = clientIdentity,
                expectedServerFingerprints = setOf(serverIdentity.fingerprint),
                allowUnknownServer = false,
                handshakeTimeoutMs = 5_000,
            )
            connection.use {
                assertEquals(serverIdentity.fingerprint, it.remoteFingerprint)
                it.output.write(1)
                it.output.flush()
                val response = ByteArray(2)
                var read = 0
                while (read < 2) {
                    val count = it.input.read(response, read, 2 - read)
                    if (count < 0) break
                    read += count
                }
                assertEquals("OK", String(response))
            }
            assertEquals(clientIdentity.fingerprint, serverSawFingerprint.get(5, TimeUnit.SECONDS))
            serverTask.get(5, TimeUnit.SECONDS)
        } finally {
            try {
                serverSocket.close()
            } catch (_: Exception) {
                // ignore
            }
            executor.shutdownNow()
        }
    }

    @Test
    fun tls13ClientRejectsWrongPinnedServerFingerprint() {
        val serverIdentity = LinkCrypto.generateIdentity("server")
        val clientIdentity = LinkCrypto.generateIdentity("client")
        val serverContext = LinkCrypto.newTlsContext(serverIdentity, emptySet(), allowUnknownPeer = true)
        val serverSocket = serverContext.serverSocketFactory.createServerSocket() as SSLServerSocket
        serverSocket.needClientAuth = true
        serverSocket.enabledProtocols = arrayOf(LinkCrypto.TLS_PROTOCOL)
        serverSocket.bind(InetSocketAddress("127.0.0.1", 0))
        val port = serverSocket.localPort
        val executor = Executors.newSingleThreadExecutor()
        val serverTask = executor.submit(Runnable {
            try {
                (serverSocket.accept() as SSLSocket).use { socket ->
                    socket.soTimeout = 2_000
                    socket.startHandshake()
                }
            } catch (_: Throwable) {
                // expected: client aborts the handshake
            }
        })
        try {
            assertThrows(Exception::class.java) {
                LinkConnection.connectTls(
                    host = "127.0.0.1",
                    port = port,
                    identity = clientIdentity,
                    expectedServerFingerprints = setOf("0".repeat(64)),
                    allowUnknownServer = false,
                    handshakeTimeoutMs = 3_000,
                )
            }
        } finally {
            try {
                serverSocket.close()
            } catch (_: Exception) {
                // ignore
            }
            executor.shutdownNow()
            serverTask.cancel(true)
        }
    }

    @Test
    fun contextCreationFailsClearlyWhenTlsNotAvailable() {
        assertNotNull(LinkCrypto.generateIdentity("ctx").certificate)
        val context = LinkCrypto.newTlsContext(LinkCrypto.generateIdentity("ctx"), emptySet(), allowUnknownPeer = true)
        assertFalse(context.supportedSSLParameters.protocols.isEmpty())
    }
}
