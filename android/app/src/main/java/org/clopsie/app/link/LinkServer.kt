package org.clopsie.app.link

import java.io.File
import java.io.IOException
import java.net.InetSocketAddress
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread
import org.clopsie.app.core.concurrentSnapshot

sealed interface PairingAttemptDecision {
    data class Ready(val password: String, val attemptId: Long) : PairingAttemptDecision
    data class Rejected(val reason: String) : PairingAttemptDecision
}

interface LinkServerCallbacks {
    /** Reserve one SPAKE2 attempt against the active one-time invite. */
    fun beginPairingAttempt(passwordKind: String, source: String): PairingAttemptDecision
    /** A SPAKE2 guess failed; consume an attempt / expire the invite. */
    fun failPairingAttempt(attemptId: Long, source: String)
    /** An attempt ended without a guess (malformed, timeout, I/O); release it uncounted. */
    fun abortPairingAttempt(attemptId: Long)
    /** Consume the invite after both SPAKE2 confirmation MACs verified. */
    fun consumePairingInvite(attemptId: Long): Boolean
    /**
     * Blocking: true confirms the SAS shown to the human; false aborts before
     * the invite is consumed and before any peer is saved.
     */
    fun confirmPairingSas(peerName: String, peerFingerprint: String, sas: String): Boolean
    fun onPeerPaired(peer: PairedPeer)
    fun onPairingSas(peer: PairedPeer, sas: String)
    /** Blocking: true accepts the offer, false declines/times out. */
    fun requestOfferDecision(peer: PairedPeer, offer: OfferMessage): Boolean
    fun onTextMessage(peer: PairedPeer, message: TextMessage)
    fun onTransferStarted(peer: PairedPeer, offer: OfferMessage)
    fun onTransferProgress(peer: PairedPeer, transferId: String, written: Long, total: Long)
    fun onTransferCompleted(peer: PairedPeer, completed: CompletedTransfer, offer: OfferMessage?)
    fun onTransferFailed(peer: PairedPeer?, transferId: String?, reason: String)
    fun onServerError(message: String)
    fun onServerListening(port: Int)
}

/**
 * Hosts the Clopsie Link TLS 1.3 server on port 47923 while the Link service
 * is active. Unpaired peers may only submit SPAKE2 pairing; legacy pair.request
 * and every other message are refused before data is accepted.
 */
class LinkServer(
    private val localIdentity: LocalLinkIdentity,
    private val peerStore: LinkPeerStore,
    private val incomingRoot: File,
    private val callbacks: LinkServerCallbacks,
) {
    private var executor = newExecutor()
    private val connections: MutableSet<SSLSocket> = ConcurrentHashMap.newKeySet()
    private val connectionFingerprints = ConcurrentHashMap<SSLSocket, String>()
    private val connectionCount = AtomicInteger()
    private val sourceConnections = ConcurrentHashMap<String, AtomicInteger>()

    @Volatile
    private var running = false
    private var serverSocket: SSLServerSocket? = null

    fun isRunning(): Boolean = running

    @Synchronized
    fun start(port: Int = LinkProtocol.DEFAULT_PORT) {
        if (running) return
        // stop() shuts the pool down; a later start needs a fresh one.
        if (executor.isShutdown) executor = newExecutor()
        val tls = LinkCrypto.newTlsContext(
            identity = localIdentity.identity,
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
        callbacks.onServerListening(socket.localPort)
        thread(name = "clopsie-link-accept", isDaemon = true) {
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

    /** Drop live sessions from a peer whose pairing was just revoked. */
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
                callbacks.onServerError("Link accept failed: ${error.message ?: error.javaClass.simpleName}")
                // Avoid a hot loop when accept keeps failing (for example fd exhaustion).
                try {
                    Thread.sleep(ACCEPT_ERROR_BACKOFF_MS)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
    }

    private fun newExecutor() = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "clopsie-link-session").apply { isDaemon = true }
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
        var connection: LinkConnection? = null
        var receiver: LinkTransferReceiver? = null
        var peer: PairedPeer? = null
        var pairingAttemptId: Long? = null
        try {
            socket.soTimeout = HANDSHAKE_TIMEOUT_MS
            socket.startHandshake()
            socket.soTimeout = 0
            val peerCertificate = socket.session.peerCertificates.firstOrNull() as? X509Certificate
                ?: throw CertificateException("Client did not present an X.509 certificate")
            val remoteFingerprint = LinkCrypto.fingerprintOf(peerCertificate)
            connectionFingerprints[socket] = remoteFingerprint
            val conn = LinkConnection.fromAcceptedSocket(socket, remoteFingerprint)
            connection = conn

            conn.setReadTimeout(HANDSHAKE_TIMEOUT_MS)
            val firstFrame = conn.read()
            if (firstFrame == null) return
            if (firstFrame !is LinkFrame.Json) {
                conn.send(ErrorMessage("protocol_error", "hello must be the first frame"))
                return
            }
            val first = firstFrame.message
            if (first !is HelloMessage) {
                conn.send(ErrorMessage("protocol_error", "hello must be the first message"))
                return
            }
            if (first.protocol != LinkProtocol.VERSION) {
                conn.send(
                    ErrorMessage(
                        "unsupported_protocol",
                        "Protocol version ${first.protocol} is not supported; this peer speaks ${LinkProtocol.VERSION}.",
                    ),
                )
                return
            }
            if (first.device.id == localIdentity.deviceId) {
                conn.send(ErrorMessage("self_connection", "Loopback connection reached the same device."))
                return
            }
            val localDevice = localIdentity.toDevice()
            val localFingerprint = localIdentity.identity.fingerprint
            conn.send(
                HelloMessage(
                    protocol = LinkProtocol.VERSION,
                    device = localDevice,
                    capabilities = LinkProtocol.CAPABILITIES,
                ),
            )

            var pairedPeer = peerStore.findByFingerprint(remoteFingerprint)
            if (pairedPeer != null && first.device.id != pairedPeer.id) {
                conn.send(ErrorMessage("device_mismatch", "hello device does not match the paired certificate"))
                return
            }
            if (pairedPeer == null) {
                conn.setReadTimeout(PAIRING_WINDOW_MS)
                val frame = try {
                    conn.read()
                } catch (_: java.net.SocketTimeoutException) {
                    null
                } catch (_: IOException) {
                    null
                }
                if (frame == null) return
                if (frame !is LinkFrame.Json) {
                    conn.send(ErrorMessage("protocol_error", "hello must be followed by SPAKE2 pairing"))
                    return
                }
                val request = frame.message
                if (request is PairRequestMessage) {
                    // Legacy plaintext-code pairing is rejected: the code must never cross the wire.
                    conn.send(
                        PairRejectMessage(
                            localDevice,
                            localFingerprint,
                            "SPAKE2 pairing required; pairing codes must not be sent on the wire",
                        ),
                    )
                    return
                }
                if (request !is PairSpake2Message) {
                    conn.send(
                        ErrorMessage(
                            "not_paired",
                            "Pair with Clopsie Link using SPAKE2 before sending text or files.",
                        ),
                    )
                    return
                }
                if (request.device.id != first.device.id) {
                    conn.send(PairRejectMessage(localDevice, localFingerprint, "pair.spake2 device does not match hello"))
                    return
                }
                if (LinkCrypto.normalizeFingerprint(request.fingerprint) !=
                    LinkCrypto.normalizeFingerprint(remoteFingerprint)
                ) {
                    conn.send(
                        PairRejectMessage(
                            localDevice,
                            localFingerprint,
                            "Client certificate fingerprint does not match pair.spake2",
                        ),
                    )
                    return
                }
                val decision = callbacks.beginPairingAttempt(request.passwordKind ?: "code", source)
                if (decision is PairingAttemptDecision.Rejected) {
                    conn.send(PairRejectMessage(localDevice, localFingerprint, decision.reason))
                    return
                }
                val attempt = decision as PairingAttemptDecision.Ready
                pairingAttemptId = attempt.attemptId
                val spake2 = try {
                    Spake2Session(
                        role = "B",
                        password = attempt.password,
                        identityA = first.device.id,
                        identityB = localIdentity.deviceId,
                        aad = LinkSpake2.pairingAad(remoteFingerprint, localFingerprint).toByteArray(Charsets.UTF_8),
                    ).also { it.finish(request.message) }
                } catch (error: Exception) {
                    // A malformed SPAKE2 share is not a password guess.
                    callbacks.abortPairingAttempt(attempt.attemptId)
                    pairingAttemptId = null
                    conn.send(
                        PairRejectMessage(
                            localDevice,
                            localFingerprint,
                            error.message ?: "Invalid SPAKE2 message",
                        ),
                    )
                    return
                }
                conn.send(PairSpake2ReplyMessage(localDevice, localFingerprint, spake2.messageHex))
                val confirmFrame = try {
                    conn.read()
                } catch (_: java.net.SocketTimeoutException) {
                    null
                } catch (_: IOException) {
                    null
                }
                if (confirmFrame == null) {
                    callbacks.abortPairingAttempt(attempt.attemptId)
                    pairingAttemptId = null
                    return
                }
                val confirm = (confirmFrame as? LinkFrame.Json)?.message as? PairConfirmMessage
                if (confirm == null) {
                    callbacks.abortPairingAttempt(attempt.attemptId)
                    pairingAttemptId = null
                    conn.send(PairRejectMessage(localDevice, localFingerprint, "SPAKE2 confirmation required"))
                    return
                }
                if (!spake2.verifyConfirmation("A", confirm.mac)) {
                    callbacks.failPairingAttempt(attempt.attemptId, source)
                    pairingAttemptId = null
                    conn.send(PairRejectMessage(localDevice, localFingerprint, "pairing confirmation failed"))
                    return
                }
                val sasConfirmed = try {
                    callbacks.confirmPairingSas(
                        first.device.name,
                        LinkCrypto.normalizeFingerprint(remoteFingerprint),
                        spake2.sas,
                    )
                } catch (_: Exception) {
                    false
                }
                if (!sasConfirmed) {
                    callbacks.failPairingAttempt(attempt.attemptId, source)
                    // The finally block must not abort the attempt just counted.
                    pairingAttemptId = null
                    conn.send(
                        PairRejectMessage(
                            localDevice,
                            localFingerprint,
                            "SAS was not confirmed: pairing aborted before saving the peer",
                        ),
                    )
                    return
                }
                val consumed = callbacks.consumePairingInvite(attempt.attemptId)
                pairingAttemptId = null
                if (!consumed) {
                    conn.send(PairRejectMessage(localDevice, localFingerprint, "no active pairing code"))
                    return
                }
                val newPeer = PairedPeer(
                    id = first.device.id,
                    name = first.device.name,
                    platform = first.device.platform,
                    version = first.device.version,
                    fingerprint = remoteFingerprint,
                    host = socket.inetAddress?.hostAddress,
                    // The pairing request carries no listen port; the standard
                    // Link port is the documented default for peer listeners.
                    // TLS pinning still verifies the peer before any data, and
                    // ADB remains a candidate when this port does not answer.
                    port = LinkProtocol.DEFAULT_PORT,
                    pairedAtMs = System.currentTimeMillis(),
                    lastTransport = LinkTransportKind.LAN.id,
                )
                peerStore.upsert(newPeer)
                pairedPeer = newPeer
                callbacks.onPeerPaired(newPeer)
                callbacks.onPairingSas(newPeer, spake2.sas)
                conn.send(
                    PairAcceptMessage(
                        device = localDevice,
                        fingerprint = localFingerprint,
                        mac = spake2.ownConfirmationHex(),
                    ),
                )
                return
            }
            val activePeer: PairedPeer = pairedPeer ?: return
            peer = activePeer
            // An authorized session still gets an idle deadline; a peer that
            // goes silent is disconnected instead of holding a thread forever.
            conn.setReadTimeout(IDLE_SESSION_TIMEOUT_MS)

            val transferReceiver = LinkTransferReceiver(incomingRoot)
            receiver = transferReceiver
            val offers = LinkedHashMap<String, OfferMessage>()

            while (running) {
                val frame = conn.read() ?: break
                when (frame) {
                    is LinkFrame.Binary -> {
                        transferReceiver.writeChunk(frame.transferId, frame.offset, frame.data)
                        val offer = offers[frame.transferId]
                        val written = transferReceiver.writtenBytes(frame.transferId) ?: 0L
                        callbacks.onTransferProgress(activePeer, frame.transferId, written, offer?.size ?: 0L)
                    }
                    is LinkFrame.Json -> when (val message = frame.message) {
                        is PingMessage -> conn.send(PongMessage(message.nonce, System.currentTimeMillis()))
                        is PongMessage -> Unit
                        is TextMessage -> callbacks.onTextMessage(activePeer, message)
                        is OfferMessage -> {
                            if (offers.containsKey(message.transferId)) {
                                val reason = "transfer ${message.transferId} is already active"
                                callbacks.onTransferFailed(activePeer, message.transferId, reason)
                                conn.send(RejectMessage(message.transferId, reason))
                            } else if (offers.size >= MAX_ACTIVE_OFFERS_PER_SESSION) {
                                val reason = "too many active transfers on this session"
                                callbacks.onTransferFailed(activePeer, message.transferId, reason)
                                conn.send(RejectMessage(message.transferId, reason))
                            } else {
                                var preflightFailure: String? = null
                                try {
                                    transferReceiver.preflight(message)
                                } catch (error: LinkProtocolException) {
                                    throw error
                                } catch (error: Exception) {
                                    preflightFailure = error.message ?: "Offer rejected"
                                }
                                if (preflightFailure != null) {
                                    callbacks.onTransferFailed(activePeer, message.transferId, preflightFailure)
                                    conn.send(RejectMessage(message.transferId, preflightFailure))
                                } else {
                                    val approved = try {
                                        callbacks.requestOfferDecision(activePeer, message)
                                    } catch (_: Exception) {
                                        false
                                    }
                                    if (!approved) {
                                        val reason = "Declined or timed out on this device"
                                        callbacks.onTransferFailed(activePeer, message.transferId, reason)
                                        conn.send(RejectMessage(message.transferId, reason))
                                    } else {
                                        try {
                                            val begin = transferReceiver.begin(message)
                                            offers[message.transferId] = message
                                            callbacks.onTransferStarted(activePeer, message)
                                            conn.send(AcceptMessage(message.transferId, begin.acceptedOffset))
                                        } catch (error: LinkProtocolException) {
                                            throw error
                                        } catch (error: Exception) {
                                            offers.remove(message.transferId)
                                            val reason = error.message ?: error.javaClass.simpleName
                                            callbacks.onTransferFailed(activePeer, message.transferId, reason)
                                            conn.send(RejectMessage(message.transferId, reason))
                                        }
                                    }
                                }
                            }
                        }
                        is CompleteMessage -> {
                            val offer = offers.remove(message.transferId)
                            try {
                                val completed = transferReceiver.complete(message.transferId, message.sha256)
                                callbacks.onTransferCompleted(activePeer, completed, offer)
                                conn.send(DoneMessage(message.transferId, completed.relativePath))
                            } catch (error: TransferVerificationException) {
                                val reason = error.message ?: "Verification failed"
                                callbacks.onTransferFailed(activePeer, message.transferId, reason)
                                conn.send(CancelMessage(message.transferId, reason))
                            }
                        }
                        is CancelMessage -> {
                            offers.remove(message.transferId)
                            transferReceiver.cancel(message.transferId, deletePart = true)
                            callbacks.onTransferFailed(activePeer, message.transferId, message.reason)
                        }
                        is RejectMessage -> {
                            offers.remove(message.transferId)
                            callbacks.onTransferFailed(activePeer, message.transferId, "Peer rejected: ${message.reason}")
                        }
                        is ErrorMessage -> {
                            callbacks.onTransferFailed(activePeer, message.transferId, "${message.code}: ${message.message}")
                        }
                        is HelloMessage -> throw LinkProtocolException("Duplicate hello on an open session")
                        is PairRequestMessage -> conn.send(
                            ErrorMessage("already_authorized", "This session is already authorized."),
                        )
                        is PairSpake2Message, is PairSpake2ReplyMessage, is PairConfirmMessage -> throw LinkProtocolException(
                            "Pairing is already complete on this session",
                        )
                        is PairAcceptMessage, is PairRejectMessage -> Unit
                        is AcceptMessage, is DoneMessage -> Unit
                    }
                }
            }
        } catch (error: LinkProtocolException) {
            try {
                connection?.send(ErrorMessage("protocol_error", error.message ?: "Protocol error"))
            } catch (_: Exception) {
                // connection may already be gone
            }
            callbacks.onTransferFailed(peer, null, error.message ?: "Protocol error")
        } catch (_: IOException) {
            // Peer disconnected; partial .part files remain for resume.
        } catch (error: Exception) {
            if (running) {
                callbacks.onServerError(error.message ?: error.javaClass.simpleName)
            }
        } finally {
            pairingAttemptId?.let { attemptId ->
                try {
                    callbacks.abortPairingAttempt(attemptId)
                } catch (_: Exception) {
                    // ignore
                }
            }
            try {
                receiver?.suspendAll()
            } catch (_: Exception) {
                // ignore
            }
            try {
                connection?.close()
            } catch (_: Exception) {
                // ignore
            }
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

    companion object {
        private const val HANDSHAKE_TIMEOUT_MS = 10_000
        // Upper bound for the whole unpaired exchange, including the 105 s SAS
        // dialog the human answers: the read timeout must outlast the dialog.
        internal const val PAIRING_WINDOW_MS = 120_000
        /** Idle deadline between frames on an authorized session. */
        private const val IDLE_SESSION_TIMEOUT_MS = 10 * 60 * 1000
        private const val MAX_CONNECTIONS = 16
        private const val MAX_CONNECTIONS_PER_SOURCE = 4
        private const val MAX_ACTIVE_OFFERS_PER_SESSION = 4
        private const val ACCEPT_ERROR_BACKOFF_MS = 200L
        private const val UNKNOWN_SOURCE = "unknown"
    }
}
