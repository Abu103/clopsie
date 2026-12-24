package org.clopsie.app.agentbridge

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import org.clopsie.app.core.concurrentSnapshot
import org.clopsie.app.link.LinkCrypto
import org.clopsie.app.link.LocalLinkIdentity
import org.clopsie.app.link.PairedPeer
import kotlin.concurrent.thread

class BridgeServerException(message: String) : Exception(message)

/**
 * Read-only Link identity and pair-store access the bridge is allowed to use
 * (design section 5): the same [LocalLinkIdentity] and paired-peer records as
 * Link, never copied or read directly by bridge code. [BridgeRuntime] adapts
 * LinkRuntime's accessors to this interface.
 */
interface BridgeTrust {
    fun localIdentity(): LocalLinkIdentity?
    fun pairedPeer(fingerprint: String): PairedPeer?
}

/** Creates protocol sessions bound to the runtime host. */
interface BridgeSessionFactory {
    fun createSession(
        input: InputStream,
        output: OutputStream,
        peer: PairedPeer,
        control: BridgeSessionControl,
    ): BridgeSession
}

/**
 * Hosts the Agent Bridge TLS 1.3 listener on port 47924 while the bridge is
 * enabled. Mutual certificates via the Link identity; the paired-peer
 * fingerprint check happens in the application layer before any bridge frame
 * flows (mirrors LinkServer, with bridge-sized admission numbers: 4 sockets
 * total, 2 per source). Unpaired peers get `error unpaired` and are closed.
 */
class BridgeServer(
    private val trust: BridgeTrust,
    private val sessionFactory: BridgeSessionFactory,
    /** Per-peer remote-control consent (issue #60): default deny, checked before any session exists. */
    private val controlConsent: (String) -> Boolean,
    /** Called when a paired peer is refused for missing consent so the phone can ask. */
    private val onControlDenied: (PairedPeer) -> Unit,
    private val onListening: (Int) -> Unit,
    private val onLog: (String) -> Unit = {},
) {
    private val connections = ConcurrentHashMap.newKeySet<SSLSocket>()
    private val connectionFingerprints = ConcurrentHashMap<SSLSocket, String>()
    private val connectionCount = AtomicInteger()
    private val sourceConnections = ConcurrentHashMap<String, AtomicInteger>()
    private val executor = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "clopsie-bridge-conn").apply { isDaemon = true }
    }

    @Volatile
    private var running = false
    private var serverSocket: SSLServerSocket? = null

    val isRunning: Boolean get() = running
    val activeConnections: Int get() = connectionCount.get()

    @Synchronized
    fun start(port: Int = BridgeProtocol.DEFAULT_PORT) {
        if (running) return
        val identity = trust.localIdentity()
            ?: throw BridgeServerException("the Link device identity is unavailable")
        // Mutual TLS: the client certificate is required at the TLS layer; the
        // paired-peer check is the application layer below, before any bridge data.
        val tls = LinkCrypto.newTlsContext(
            identity = identity.identity,
            expectedPeerFingerprints = emptySet(),
            allowUnknownPeer = true,
        )
        val socket = tls.serverSocketFactory.createServerSocket() as SSLServerSocket
        socket.needClientAuth = true
        socket.enabledProtocols = arrayOf(LinkCrypto.TLS_PROTOCOL)
        socket.reuseAddress = true
        try {
            socket.bind(InetSocketAddress(port), 16)
        } catch (error: Exception) {
            try {
                socket.close()
            } catch (_: IOException) {
                // ignore
            }
            throw error
        }
        serverSocket = socket
        running = true
        onListening(socket.localPort)
        thread(name = "clopsie-bridge-accept", isDaemon = true) {
            acceptLoop(socket)
        }
    }

    @Synchronized
    fun stop() {
        if (!running) return
        running = false
        try {
            serverSocket?.close()
        } catch (_: IOException) {
            // ignore
        }
        serverSocket = null
        val open = connections.concurrentSnapshot()
        connections.clear()
        connectionFingerprints.clear()
        for (socket in open) {
            try {
                socket.close()
            } catch (_: IOException) {
                // ignore
            }
        }
        executor.shutdownNow()
    }

    /** Drop live sessions from a peer whose pairing was just revoked (Link forgetPeer). */
    fun closePeerConnections(fingerprint: String) {
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        for ((socket, peerFingerprint) in connectionFingerprints.entries.concurrentSnapshot()) {
            if (peerFingerprint == normalized) {
                try {
                    socket.close()
                } catch (_: IOException) {
                    // ignore
                }
            }
        }
    }

    private fun acceptLoop(socket: SSLServerSocket) {
        while (running) {
            try {
                val client = socket.accept() as SSLSocket
                val source = sourceOf(client)
                if (!admitConnection(source)) {
                    // Bound slow or hostile peers instead of growing threads and memory.
                    try {
                        client.close()
                    } catch (_: IOException) {
                        // ignore
                    }
                    continue
                }
                connections.add(client)
                try {
                    executor.execute { handleConnection(client, source) }
                } catch (_: Exception) {
                    connections.remove(client)
                    releaseConnection(source)
                    try {
                        client.close()
                    } catch (_: IOException) {
                        // ignore
                    }
                }
            } catch (error: Exception) {
                if (!running) break
                onLog("Agent Bridge accept failed: ${error.message ?: error.javaClass.simpleName}")
                // Avoid a hot loop when accept keeps failing (for example fd exhaustion).
                try {
                    Thread.sleep(ACCEPT_ERROR_BACKOFF_MS)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
    }

    private fun sourceOf(socket: SSLSocket): String = try {
        socket.inetAddress?.hostAddress ?: UNKNOWN_SOURCE
    } catch (_: Exception) {
        UNKNOWN_SOURCE
    }

    private fun admitConnection(source: String): Boolean {
        if (connectionCount.incrementAndGet() > MAX_CONNECTIONS) {
            connectionCount.decrementAndGet()
            return false
        }
        val perSource = sourceConnections.computeIfAbsent(source) { AtomicInteger() }
        if (perSource.incrementAndGet() > MAX_CONNECTIONS_PER_SOURCE) {
            perSource.decrementAndGet()
            connectionCount.decrementAndGet()
            return false
        }
        return true
    }

    private fun releaseConnection(source: String) {
        connectionCount.decrementAndGet()
        val perSource = sourceConnections[source] ?: return
        if (perSource.decrementAndGet() <= 0) sourceConnections.remove(source, perSource)
    }

    private fun handleConnection(socket: SSLSocket, source: String) {
        var handedOff = false
        try {
            socket.soTimeout = HANDSHAKE_TIMEOUT_MS
            socket.startHandshake()
            socket.soTimeout = 0
            val peerCertificate = socket.session.peerCertificates.firstOrNull() as? X509Certificate
                ?: throw BridgeServerException("Client did not present an X.509 certificate")
            val remoteFingerprint = LinkCrypto.fingerprintOf(peerCertificate)
            val peer = trust.pairedPeer(remoteFingerprint)
            if (peer == null) {
                // Unpaired peers are rejected before any bridge frame flows: there is
                // no SPAKE2 and no plaintext fallback on this port (pairing happens
                // only through Link on 47923).
                try {
                    BridgeFrames.writeJsonFrame(
                        socket.outputStream,
                        BridgeMessageEncoder.encode(
                            ErrorMessage(
                                BridgeErrorCodes.UNPAIRED,
                                "This PC is not paired with Clopsie Link; pair it before connecting the Agent Bridge.",
                            ),
                        ),
                    )
                } catch (_: IOException) {
                    // The peer may already be gone; the close below still applies.
                }
                return
            }
            if (!controlConsent(remoteFingerprint)) {
                // A Link pairing made for file/text transfer never grants remote
                // control by itself (issue #60). Refuse before any hello/snapshot
                // or action flows, tell the PC why, and let the phone ask the user.
                onControlDenied(peer)
                try {
                    BridgeFrames.writeJsonFrame(
                        socket.outputStream,
                        BridgeMessageEncoder.encode(
                            ErrorMessage(
                                BridgeErrorCodes.CONTROL_NOT_ALLOWED,
                                "Remote control is not allowed for this PC on this phone. Allow it on the phone first.",
                            ),
                        ),
                    )
                } catch (_: IOException) {
                    // The peer may already be gone; the close below still applies.
                }
                return
            }
            connectionFingerprints[socket] = remoteFingerprint
            val control = object : BridgeSessionControl {
                override fun setReadTimeout(timeoutMs: Int) {
                    try {
                        socket.soTimeout = timeoutMs
                    } catch (_: IOException) {
                        // socket may already be closed
                    }
                }

                override fun close() {
                    try {
                        socket.close()
                    } catch (_: IOException) {
                        // ignore
                    }
                    connections.remove(socket)
                    connectionFingerprints.remove(socket)
                    releaseConnection(source)
                }
            }
            // Buffered like LinkConnection: frame headers are read byte by byte.
            val session = sessionFactory.createSession(
                java.io.BufferedInputStream(socket.inputStream),
                socket.outputStream,
                peer,
                control,
            )
            session.start()
            handedOff = true
            // The session owns the socket from here; this handler thread returns to the pool.
        } catch (_: BridgeServerException) {
            // Rejections above already answered or need no answer; just close.
        } catch (error: Exception) {
            onLog("Agent Bridge connection failed: ${error.message ?: error.javaClass.simpleName}")
        } finally {
            if (!handedOff) {
                try {
                    socket.close()
                } catch (_: IOException) {
                    // ignore
                }
                connections.remove(socket)
                connectionFingerprints.remove(socket)
                releaseConnection(source)
            }
            // When handed off, the session's control.close() performs the same cleanup.
        }
    }

    companion object {
        private const val HANDSHAKE_TIMEOUT_MS = 10_000
        private const val MAX_CONNECTIONS = 4
        private const val MAX_CONNECTIONS_PER_SOURCE = 2
        private const val ACCEPT_ERROR_BACKOFF_MS = 200L
        private const val UNKNOWN_SOURCE = "unknown"
    }
}