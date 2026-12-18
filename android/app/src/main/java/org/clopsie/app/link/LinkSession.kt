package org.clopsie.app.link

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.Closeable
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.security.cert.X509Certificate
import java.util.UUID
import javax.net.ssl.SSLSocket

/** A TLS-framed connection to one peer; not thread-safe, use one thread per session. */
class LinkConnection(
    val socket: Socket,
    val input: BufferedInputStream,
    val output: BufferedOutputStream,
    val remoteFingerprint: String,
) : Closeable {
    fun send(message: LinkMessage) {
        LinkFrameCodec.writeJsonFrame(output, message)
    }

    fun sendBinary(transferId: String, offset: Long, data: ByteArray) {
        LinkFrameCodec.writeBinaryFrame(output, transferId, offset, data)
    }

    fun read(): LinkFrame? = LinkFrameCodec.readFrame(input)

    fun setReadTimeout(timeoutMs: Int) {
        try {
            socket.soTimeout = timeoutMs
        } catch (_: IOException) {
            // socket may already be closed
        }
    }

    override fun close() {
        try {
            output.flush()
        } catch (_: IOException) {
            // ignore
        }
        try {
            socket.close()
        } catch (_: IOException) {
            // ignore
        }
    }

    companion object {
        fun connectTls(
            host: String,
            port: Int,
            identity: LinkIdentity,
            expectedServerFingerprints: Set<String> = emptySet(),
            allowUnknownServer: Boolean = false,
            handshakeTimeoutMs: Int = 8_000,
        ): LinkConnection {
            val raw = Socket()
            try {
                raw.tcpNoDelay = true
                raw.connect(InetSocketAddress(host, port), handshakeTimeoutMs)
                val context = LinkCrypto.newTlsContext(identity, expectedServerFingerprints, allowUnknownServer)
                val ssl = context.socketFactory.createSocket(raw, host, port, true) as SSLSocket
                ssl.useClientMode = true
                ssl.enabledProtocols = arrayOf(LinkCrypto.TLS_PROTOCOL)
                ssl.soTimeout = handshakeTimeoutMs
                ssl.startHandshake()
                ssl.soTimeout = 0
                val peerCert = ssl.session.peerCertificates.firstOrNull() as? X509Certificate
                    ?: throw LinkTlsException("Server did not present an X.509 certificate")
                val fingerprint = LinkCrypto.fingerprintOf(peerCert)
                val pins = expectedServerFingerprints.map { LinkCrypto.normalizeFingerprint(it) }.filter { it.isNotEmpty() }.toSet()
                if (!allowUnknownServer && (pins.isEmpty() || fingerprint !in pins)) {
                    ssl.close()
                    throw LinkTlsException("Server certificate is not pinned")
                }
                if (pins.isNotEmpty() && fingerprint !in pins) {
                    ssl.close()
                    throw LinkTlsException("Server certificate fingerprint does not match the pinned peer")
                }
                return LinkConnection(
                    socket = ssl,
                    input = BufferedInputStream(ssl.inputStream),
                    output = BufferedOutputStream(ssl.outputStream),
                    remoteFingerprint = fingerprint,
                )
            } catch (error: Exception) {
                try {
                    raw.close()
                } catch (_: IOException) {
                    // ignore
                }
                throw error
            }
        }

        fun fromAcceptedSocket(socket: SSLSocket, remoteFingerprint: String): LinkConnection = LinkConnection(
            socket = socket,
            input = BufferedInputStream(socket.inputStream),
            output = BufferedOutputStream(socket.outputStream),
            remoteFingerprint = remoteFingerprint,
        )
    }
}

/** An authorized, hello-exchanged Link session. */
class LinkSession(
    val connection: LinkConnection,
    val localDevice: LinkDevice,
    val remoteDevice: LinkDevice,
    val remoteFingerprint: String,
    val remoteCapabilities: List<String>,
) : Closeable {
    fun send(message: LinkMessage) = connection.send(message)
    fun sendBinary(transferId: String, offset: Long, data: ByteArray) =
        connection.sendBinary(transferId, offset, data)

    fun read(): LinkFrame? = connection.read()
    fun setReadTimeout(timeoutMs: Int) = connection.setReadTimeout(timeoutMs)
    override fun close() = connection.close()

    /** Send a ping and wait for the matching pong; returns round-trip milliseconds. */
    fun ping(timeoutMs: Int = 5_000): Double {
        val nonce = UUID.randomUUID().toString()
        val started = System.nanoTime()
        var rtt = -1.0
        connection.setReadTimeout(timeoutMs)
        try {
            send(PingMessage(nonce, System.currentTimeMillis()))
            while (rtt < 0) {
                val frame = read() ?: throw IOException("Connection closed during ping")
                if (frame is LinkFrame.Json) {
                    when (val message = frame.message) {
                        is PongMessage -> if (message.nonce == nonce) {
                            rtt = (System.nanoTime() - started) / 1_000_000.0
                        }
                        is PingMessage -> send(PongMessage(message.nonce, System.currentTimeMillis()))
                        else -> Unit
                    }
                }
            }
        } finally {
            connection.setReadTimeout(0)
        }
        return rtt
    }

    companion object {
        /**
         * Connect TLS, send hello, and require the peer's hello first. Pins are
         * checked during TLS unless allowUnknownServer is true (pairing without
         * an advertised fingerprint, verified after pair.accept).
         */
        fun openClient(
            host: String,
            port: Int,
            localDevice: LinkDevice,
            identity: LinkIdentity,
            expectedServerFingerprints: Set<String> = emptySet(),
            allowUnknownServer: Boolean = false,
            handshakeTimeoutMs: Int = 8_000,
        ): LinkSession {
            val connection = LinkConnection.connectTls(
                host = host,
                port = port,
                identity = identity,
                expectedServerFingerprints = expectedServerFingerprints,
                allowUnknownServer = allowUnknownServer,
                handshakeTimeoutMs = handshakeTimeoutMs,
            )
            try {
                connection.send(
                    HelloMessage(
                        protocol = LinkProtocol.VERSION,
                        device = localDevice,
                        capabilities = LinkProtocol.CAPABILITIES,
                    ),
                )
                connection.setReadTimeout(handshakeTimeoutMs)
                val frame = connection.read() ?: throw LinkProtocolException("Peer closed before hello")
                val message = (frame as? LinkFrame.Json)?.message
                    ?: throw LinkProtocolException("Expected a JSON hello frame")
                if (message is ErrorMessage) {
                    throw LinkProtocolException("${message.code}: ${message.message}")
                }
                if (message !is HelloMessage) {
                    throw LinkProtocolException("hello must be the first message")
                }
                if (message.protocol != LinkProtocol.VERSION) {
                    connection.send(
                        ErrorMessage(
                            code = "unsupported_protocol",
                            message = "Protocol version ${message.protocol} is not supported",
                        ),
                    )
                    throw LinkProtocolException("Unsupported protocol version ${message.protocol}")
                }
                if (message.device.id == localDevice.id) {
                    throw LinkProtocolException("Loopback candidate reached this device itself")
                }
                connection.setReadTimeout(0)
                return LinkSession(
                    connection = connection,
                    localDevice = localDevice,
                    remoteDevice = message.device,
                    remoteFingerprint = connection.remoteFingerprint,
                    remoteCapabilities = message.capabilities,
                )
            } catch (error: Exception) {
                connection.close()
                throw error
            }
        }
    }
}

class TransferRejectedException(message: String) : Exception(message)
class LinkOperationException(message: String) : Exception(message)
