package org.clopsie.app.link

import androidx.compose.runtime.Immutable
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.ArrayDeque
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.max
import kotlin.math.roundToLong

@Immutable
data class TransportEndpoint(
    val kind: LinkTransportKind,
    val host: String,
    val port: Int,
)

data class LinkSendResult(
    val transport: LinkTransportKind,
    val endpoint: TransportEndpoint,
    val reason: String,
    val transferredBytes: Long,
    val elapsedMs: Long,
    val membersSent: Int = 1,
)

@Immutable
data class CandidateMeasurement(
    val endpoint: TransportEndpoint,
    val available: Boolean,
    val latencyMs: Double?,
    val failures: Int,
    val error: String?,
)

data class BundleMember(
    val name: String,
    val source: PayloadSource,
)

/**
 * Outgoing Link operations: pairing, text, single file and recording bundles.
 * Collects ADB loopback and LAN candidates, probes each with a TLS handshake
 * and ping, scores them for the payload, keeps the session sticky for the
 * operation, and fails over to the other candidate on connection failures.
 */
class LinkClient(
    private val localIdentity: LocalLinkIdentity,
    private val peerStore: LinkPeerStore,
    private val clock: () -> Long = System::currentTimeMillis,
    private val nanoClock: () -> Long = System::nanoTime,
) {
    private data class EndpointMetrics(
        var throughputMbps: Double? = null,
        val failureTimesMs: ArrayDeque<Long> = ArrayDeque(),
    )

    private data class ProbedSession(
        val endpoint: TransportEndpoint,
        val session: LinkSession,
        val latencyMs: Double,
    )

    private data class Chosen(
        val endpoint: TransportEndpoint,
        val session: LinkSession,
        val reason: String,
    )

    private data class SingleOutcome(
        val transport: LinkTransportKind,
        val endpoint: TransportEndpoint,
        val reason: String,
        val path: String?,
        val elapsedMs: Long,
    )

    private val metrics = ConcurrentHashMap<String, EndpointMetrics>()

    private fun endpointKey(endpoint: TransportEndpoint): String = "${endpoint.kind.id}://${endpoint.host}:${endpoint.port}"

    private fun metricsFor(endpoint: TransportEndpoint): EndpointMetrics =
        metrics.computeIfAbsent(endpointKey(endpoint)) { EndpointMetrics() }

    private fun recentFailures(endpoint: TransportEndpoint): Int {
        val entry = metricsFor(endpoint)
        synchronized(entry) {
            val cutoff = clock() - FAILURE_WINDOW_MS
            while (entry.failureTimesMs.isNotEmpty() && entry.failureTimesMs.peekFirst() < cutoff) {
                entry.failureTimesMs.removeFirst()
            }
            return entry.failureTimesMs.size
        }
    }

    private fun recordFailure(endpoint: TransportEndpoint) {
        val entry = metricsFor(endpoint)
        synchronized(entry) {
            entry.failureTimesMs.addLast(clock())
            while (entry.failureTimesMs.size > 32) entry.failureTimesMs.removeFirst()
        }
    }

    private fun recordThroughput(endpoint: TransportEndpoint, bytes: Long, elapsedMs: Long) {
        if (bytes <= 0 || elapsedMs <= 0) return
        val mbps = (bytes.toDouble() * 8.0 / 1_000_000.0) / (elapsedMs.toDouble() / 1000.0)
        if (!mbps.isFinite() || mbps <= 0.0) return
        val entry = metricsFor(endpoint)
        synchronized(entry) {
            entry.throughputMbps = mbps
        }
    }

    private fun throughputFor(endpoint: TransportEndpoint): Double? {
        val entry = metricsFor(endpoint)
        return synchronized(entry) { entry.throughputMbps }
    }

    fun endpointsFor(
        peer: PairedPeer,
        preference: LinkPreference = LinkPreference.AUTO,
        extraEndpoints: List<TransportEndpoint> = emptyList(),
        adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT,
    ): List<TransportEndpoint> {
        val endpoints = ArrayList<TransportEndpoint>()
        // A reserved or out-of-range stored port degrades to LAN-only: it must
        // never be probed, and it is never silently replaced by another port.
        val adb = if (LinkProtocol.reversePortProblem(adbReversePort) == null) {
            TransportEndpoint(LinkTransportKind.ADB, "127.0.0.1", adbReversePort)
        } else {
            null
        }
        val lan = if (!peer.host.isNullOrBlank() && peer.port != null) {
            TransportEndpoint(LinkTransportKind.LAN, peer.host.trim(), peer.port)
        } else {
            null
        }
        when (preference) {
            LinkPreference.ADB -> if (adb != null) endpoints.add(adb)
            LinkPreference.LAN -> if (lan != null) endpoints.add(lan)
            LinkPreference.AUTO -> {
                if (adb != null) endpoints.add(adb)
                if (lan != null && endpoints.none { sameHostAndPort(it, lan) }) endpoints.add(lan)
            }
        }
        for (extra in extraEndpoints) {
            if (endpoints.none { sameHostAndPort(it, extra) }) endpoints.add(extra)
        }
        return endpoints
    }

    /** Dedup by host and port only: the same address is one candidate, whatever its label. */
    private fun sameHostAndPort(a: TransportEndpoint, b: TransportEndpoint): Boolean =
        a.host == b.host && a.port == b.port

    private fun probeEndpoint(
        peer: PairedPeer,
        endpoint: TransportEndpoint,
        timeoutMs: Int = PROBE_TIMEOUT_MS,
    ): ProbedSession {
        val started = nanoClock()
        val session = try {
            LinkSession.openClient(
                host = endpoint.host,
                port = endpoint.port,
                localDevice = localIdentity.toDevice(),
                identity = localIdentity.identity,
                expectedServerFingerprints = setOf(peer.fingerprint),
                allowUnknownServer = false,
                handshakeTimeoutMs = timeoutMs,
            )
        } catch (error: Exception) {
            throw classifiedProbeError(endpoint, error)
        }
        try {
            val ping = session.ping(timeoutMs)
            val handshakeMs = (nanoClock() - started) / 1_000_000.0 - ping
            val latency = max(1.0, ping + max(0.0, handshakeMs) * 0.25)
            if (session.remoteDevice.id != peer.id) {
                throw LinkProtocolException("Peer device id does not match the paired device")
            }
            session.setReadTimeout(0)
            return ProbedSession(endpoint, session, latency)
        } catch (error: Exception) {
            session.close()
            throw classifiedProbeError(endpoint, error)
        }
    }

    /** ADB probe failures keep their classification so the UI never sees raw exception text. */
    private fun classifiedProbeError(endpoint: TransportEndpoint, error: Exception): Exception =
        if (endpoint.kind == LinkTransportKind.ADB) {
            AdbProbeException(LinkAdbDiagnostics.classifyAdbProbeError(error), error)
        } else {
            error
        }

    private fun probeAll(
        peer: PairedPeer,
        preference: LinkPreference,
        extraEndpoints: List<TransportEndpoint>,
        excluded: Set<String>,
        adbReversePort: Int,
    ): List<ProbedSession> {
        val endpoints = endpointsFor(peer, preference, extraEndpoints, adbReversePort)
            .filter { endpointKey(it) !in excluded }
        val probed = ArrayList<ProbedSession>()
        for (endpoint in endpoints) {
            try {
                probed.add(probeEndpoint(peer, endpoint))
            } catch (_: Exception) {
                recordFailure(endpoint)
            }
        }
        return probed
    }

    private fun openChosen(
        peer: PairedPeer,
        payloadBytes: Long,
        preference: LinkPreference,
        extraEndpoints: List<TransportEndpoint>,
        excluded: Set<String>,
        adbReversePort: Int,
    ): Chosen {
        val probed = probeAll(peer, preference, extraEndpoints, excluded, adbReversePort)
        if (probed.isEmpty()) {
            throw LinkOperationException("No reachable transport for ${peer.name}. Pair first or check that Link is reachable.")
        }
        val candidates = probed.map { sample ->
            TransportCandidate(
                kind = sample.endpoint.kind,
                available = true,
                latencyMs = sample.latencyMs,
                throughputMbps = throughputFor(sample.endpoint),
                recentFailures = recentFailures(sample.endpoint),
            )
        }
        val selection = LinkScoring.chooseTransport(candidates, payloadBytes, preference)
        if (selection == null) {
            probed.forEach { it.session.close() }
            throw LinkOperationException("No transport matches the requested preference (${preference.id}).")
        }
        var bestIndex = -1
        var bestScore = Double.NEGATIVE_INFINITY
        for (index in candidates.indices) {
            if (preference != LinkPreference.AUTO && candidates[index].kind != selection.kind) continue
            val score = LinkScoring.scoreCandidate(candidates[index], payloadBytes)
            if (!score.isFinite()) continue
            if (bestIndex < 0 || score > bestScore) {
                bestIndex = index
                bestScore = score
            }
        }
        if (bestIndex < 0) {
            probed.forEach { it.session.close() }
            throw LinkOperationException("No transport matches the requested preference (${preference.id}).")
        }
        for (index in probed.indices) {
            if (index != bestIndex) probed[index].session.close()
        }
        val chosen = probed[bestIndex]
        return Chosen(chosen.endpoint, chosen.session, selection.reason)
    }

    private fun <T> withBestSession(
        peer: PairedPeer,
        payloadBytes: Long,
        preference: LinkPreference,
        extraEndpoints: List<TransportEndpoint>,
        adbReversePort: Int,
        operation: (Chosen) -> T,
    ): T {
        val excluded = HashSet<String>()
        var lastError: Exception? = null
        while (true) {
            val chosen = try {
                openChosen(peer, payloadBytes, preference, extraEndpoints, excluded, adbReversePort)
            } catch (error: LinkOperationException) {
                throw lastError ?: error
            }
            try {
                return operation(chosen)
            } catch (error: TransferRejectedException) {
                throw error
            } catch (error: Exception) {
                recordFailure(chosen.endpoint)
                excluded.add(endpointKey(chosen.endpoint))
                lastError = error
            } finally {
                try {
                    chosen.session.close()
                } catch (_: Exception) {
                    // ignore
                }
            }
        }
    }

    fun pair(
        host: String,
        port: Int,
        code: String,
        expectedFingerprint: String? = null,
        expectedSas: String? = null,
        onSas: (String) -> Unit = {},
        confirmSas: (sas: String, peerName: String, peerFingerprint: String) -> Boolean = { _, _, _ -> true },
    ): PairedPeer {
        val cleanHost = host.trim()
        if (cleanHost.isBlank()) throw LinkOperationException("Enter the host address to pair with.")
        if (port !in 1..65535) throw LinkOperationException("Port must be between 1 and 65535.")
        val cleanCode = code.trim()
        if (cleanCode.isBlank()) throw LinkOperationException("Enter the pairing code shown on the other device.")
        return pairInternal(
            host = cleanHost,
            port = port,
            password = cleanCode,
            passwordKind = "code",
            expectedFingerprint = expectedFingerprint,
            expectedSas = expectedSas,
            onSas = onSas,
            confirmSas = confirmSas,
        )
    }

    /** Pair using a clopsie://pair/v1 QR payload carrying host, port, fingerprint and secret. */
    fun pairWithQr(
        qrPayload: String,
        expectedSas: String? = null,
        onSas: (String) -> Unit = {},
        confirmSas: (sas: String, peerName: String, peerFingerprint: String) -> Boolean = { _, _, _ -> true },
    ): PairedPeer {
        val parsed = try {
            PairingQr.parse(qrPayload)
        } catch (error: PairingQrException) {
            throw LinkOperationException(error.message ?: "Invalid pairing QR payload.")
        }
        return pairInternal(
            host = parsed.host,
            port = parsed.port,
            password = parsed.secret,
            passwordKind = "secret",
            expectedFingerprint = parsed.fingerprint,
            expectedSas = expectedSas,
            onSas = onSas,
            confirmSas = confirmSas,
        )
    }

    private fun pairInternal(
        host: String,
        port: Int,
        password: String,
        passwordKind: String,
        expectedFingerprint: String?,
        expectedSas: String?,
        onSas: (String) -> Unit,
        confirmSas: (sas: String, peerName: String, peerFingerprint: String) -> Boolean,
    ): PairedPeer {
        val rawPin = expectedFingerprint?.trim().orEmpty()
        val pins = if (rawPin.isEmpty()) {
            emptySet()
        } else {
            val normalized = LinkCrypto.normalizeFingerprint(rawPin)
            if (!Regex("^[0-9a-f]{64}$").matches(normalized)) {
                throw LinkOperationException("Expected fingerprint must be a 64-character hex SHA-256.")
            }
            setOf(normalized)
        }
        val session = try {
            LinkSession.openClient(
                host = host,
                port = port,
                localDevice = localIdentity.toDevice(),
                identity = localIdentity.identity,
                expectedServerFingerprints = pins,
                allowUnknownServer = pins.isEmpty(),
                handshakeTimeoutMs = 10_000,
            )
        } catch (error: Exception) {
            throw LinkOperationException(
                "Could not connect to host: ${error.message ?: error.javaClass.simpleName}",
            )
        }
        try {
            session.setReadTimeout(PAIRING_TIMEOUT_MS)
            val localFingerprint = localIdentity.identity.fingerprint
            val remoteFingerprint = session.remoteFingerprint
            if (pins.isNotEmpty() && LinkCrypto.normalizeFingerprint(remoteFingerprint) !in pins) {
                throw LinkOperationException("Server certificate fingerprint does not match the expected pin.")
            }
            val spake2 = Spake2Session(
                role = "A",
                password = password,
                identityA = localIdentity.deviceId,
                identityB = session.remoteDevice.id,
                aad = LinkSpake2.pairingAad(localFingerprint, remoteFingerprint).toByteArray(Charsets.UTF_8),
            )
            session.send(
                PairSpake2Message(
                    device = localIdentity.toDevice(),
                    fingerprint = localFingerprint,
                    message = spake2.messageHex,
                    passwordKind = passwordKind,
                ),
            )
            val reply = when (val message = awaitPairingMessage(session)) {
                is PairSpake2ReplyMessage -> message
                is PairRejectMessage -> throw LinkOperationException(
                    "Pairing rejected: ${message.reason ?: "invalid or expired code"}",
                )
                is ErrorMessage -> throw LinkOperationException("${message.code}: ${message.message}")
                else -> throw LinkOperationException("Unexpected pairing response from host.")
            }
            if (LinkCrypto.normalizeFingerprint(reply.fingerprint) !=
                LinkCrypto.normalizeFingerprint(remoteFingerprint)
            ) {
                throw LinkOperationException("The SPAKE2 reply fingerprint did not match the TLS certificate.")
            }
            if (reply.device.id != session.remoteDevice.id) {
                throw LinkOperationException("The host device identity changed during pairing.")
            }
            val keyResult = try {
                spake2.finish(reply.message)
            } catch (error: Exception) {
                throw LinkOperationException("Invalid SPAKE2 reply: ${error.message ?: error.javaClass.simpleName}")
            }
            onSas(keyResult.sas)
            if (expectedSas != null) {
                if (!spake2.verifySas(expectedSas.trim())) {
                    throw LinkOperationException("SAS mismatch: check the code on both devices and try again.")
                }
            }
            val peerName = session.remoteDevice.name
            val peerFingerprint = LinkCrypto.normalizeFingerprint(remoteFingerprint)
            if (!confirmSas(keyResult.sas, peerName, peerFingerprint)) {
                throw LinkOperationException("SAS not confirmed: pairing cancelled before saving the peer.")
            }
            session.send(PairConfirmMessage(keyResult.confirmAHex))
            val response = when (val message = awaitPairingMessage(session)) {
                is PairAcceptMessage -> message
                is PairRejectMessage -> throw LinkOperationException(
                    "Pairing rejected: ${message.reason ?: "pairing confirmation failed"}",
                )
                is ErrorMessage -> throw LinkOperationException("${message.code}: ${message.message}")
                else -> throw LinkOperationException("Unexpected pairing response from host.")
            }
            if (LinkCrypto.normalizeFingerprint(response.fingerprint) !=
                LinkCrypto.normalizeFingerprint(remoteFingerprint)
            ) {
                throw LinkOperationException("The pairing response fingerprint did not match the TLS certificate.")
            }
            if (response.device.id != session.remoteDevice.id) {
                throw LinkOperationException("The host device identity changed during pairing.")
            }
            val hostMac = response.mac
                ?: throw LinkOperationException("pair.accept is missing the SPAKE2 confirmation MAC.")
            if (!spake2.verifyConfirmation("B", hostMac)) {
                throw LinkOperationException("Host SPAKE2 confirmation MAC mismatch.")
            }
            val peer = PairedPeer(
                id = response.device.id,
                name = response.device.name,
                platform = response.device.platform,
                version = response.device.version,
                fingerprint = LinkCrypto.normalizeFingerprint(remoteFingerprint),
                host = host,
                port = port,
                pairedAtMs = clock(),
                lastTransport = LinkTransportKind.LAN.id,
            )
            // Only persist the peer after both confirmation MACs verified.
            peerStore.upsert(peer)
            return peer
        } finally {
            session.close()
        }
    }

    private fun awaitPairingMessage(session: LinkSession): LinkMessage {
        while (true) {
            val frame = try {
                session.read()
            } catch (error: SocketTimeoutException) {
                throw LinkOperationException("Timed out waiting for the pairing response.")
            } catch (error: IOException) {
                throw LinkOperationException(
                    "Connection failed while pairing: ${error.message ?: error.javaClass.simpleName}",
                )
            } ?: throw LinkOperationException("Host closed the connection while pairing.")
            if (frame !is LinkFrame.Json) throw LinkOperationException("Unexpected binary frame while pairing.")
            when (val message = frame.message) {
                is PairSpake2ReplyMessage, is PairAcceptMessage, is PairRejectMessage, is ErrorMessage -> return message
                is PingMessage -> session.send(PongMessage(message.nonce, clock()))
                is PongMessage -> Unit
                else -> throw LinkOperationException("Unexpected pairing response from host.")
            }
        }
    }

    fun sendText(
        peer: PairedPeer,
        body: String,
        preference: LinkPreference = LinkPreference.AUTO,
        extraEndpoints: List<TransportEndpoint> = emptyList(),
        adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT,
    ): LinkSendResult {
        val bytes = body.toByteArray(Charsets.UTF_8)
        if (bytes.size > LinkProtocol.MAX_TEXT_BYTES) {
            throw LinkOperationException("Text message exceeds 64 KiB.")
        }
        val id = UUID.randomUUID().toString()
        val started = nanoClock()
        return withBestSession(peer, bytes.size.toLong(), preference, extraEndpoints, adbReversePort) { chosen ->
            chosen.session.send(TextMessage(id, body, clock()))
            val elapsed = max(1L, ((nanoClock() - started) / 1_000_000L))
            recordThroughput(chosen.endpoint, bytes.size.toLong(), elapsed)
            LinkSendResult(
                transport = chosen.endpoint.kind,
                endpoint = chosen.endpoint,
                reason = chosen.reason,
                transferredBytes = bytes.size.toLong(),
                elapsedMs = elapsed,
                membersSent = 1,
            )
        }
    }

    fun sendFile(
        peer: PairedPeer,
        fileName: String,
        source: PayloadSource,
        preference: LinkPreference = LinkPreference.AUTO,
        extraEndpoints: List<TransportEndpoint> = emptyList(),
        adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT,
        onProgress: (Long, Long) -> Unit = { _, _ -> },
    ): LinkSendResult {
        val cleanName = try {
            LinkPaths.sanitizeFileName(fileName)
        } catch (error: TransferPathException) {
            throw LinkOperationException(error.message ?: "Invalid file name")
        }
        val outcome = sendTransfer(
            peer = peer,
            name = cleanName,
            source = source,
            kind = "file",
            bundleId = null,
            preference = preference,
            extraEndpoints = extraEndpoints,
            adbReversePort = adbReversePort,
            transferId = UUID.randomUUID().toString(),
            onProgress = onProgress,
        )
        return LinkSendResult(
            transport = outcome.transport,
            endpoint = outcome.endpoint,
            reason = outcome.reason,
            transferredBytes = source.size,
            elapsedMs = outcome.elapsedMs,
            membersSent = 1,
        )
    }

    fun sendBundle(
        peer: PairedPeer,
        members: List<BundleMember>,
        preference: LinkPreference = LinkPreference.AUTO,
        extraEndpoints: List<TransportEndpoint> = emptyList(),
        adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT,
        bundleId: String = UUID.randomUUID().toString(),
        onProgress: (Long, Long) -> Unit = { _, _ -> },
    ): LinkSendResult {
        if (members.isEmpty()) throw LinkOperationException("Bundle has no members to send.")
        val totalBytes = members.sumOf { it.source.size }
        var sentBefore = 0L
        var lastOutcome: SingleOutcome? = null
        var elapsedTotal = 0L
        for (member in members) {
            val cleanName = try {
                LinkPaths.validateBundleMemberName(member.name)
            } catch (error: TransferPathException) {
                throw LinkOperationException(error.message ?: "Invalid bundle member name")
            }
            val completedBefore = sentBefore
            val outcome = sendTransfer(
                peer = peer,
                name = cleanName,
                source = member.source,
                kind = "bundle-member",
                bundleId = bundleId,
                preference = preference,
                extraEndpoints = extraEndpoints,
                adbReversePort = adbReversePort,
                transferId = UUID.randomUUID().toString(),
                onProgress = { written, _ -> onProgress(completedBefore + written, totalBytes) },
            )
            sentBefore += member.source.size
            elapsedTotal += outcome.elapsedMs
            lastOutcome = outcome
        }
        val finalOutcome = lastOutcome ?: throw LinkOperationException("Bundle has no members to send.")
        return LinkSendResult(
            transport = finalOutcome.transport,
            endpoint = finalOutcome.endpoint,
            reason = finalOutcome.reason,
            transferredBytes = totalBytes,
            elapsedMs = elapsedTotal,
            membersSent = members.size,
        )
    }

    private fun sendTransfer(
        peer: PairedPeer,
        name: String,
        source: PayloadSource,
        kind: String,
        bundleId: String?,
        preference: LinkPreference,
        extraEndpoints: List<TransportEndpoint>,
        adbReversePort: Int,
        transferId: String,
        onProgress: (Long, Long) -> Unit,
    ): SingleOutcome {
        val sha256 = LinkTransferSender.sha256(source)
        val offer = OfferMessage(
            transferId = transferId,
            name = name,
            size = source.size,
            sha256 = sha256,
            kind = kind,
            bundleId = bundleId,
        )
        val excluded = HashSet<String>()
        var lastError: Exception? = null
        while (true) {
            val chosen = try {
                openChosen(peer, source.size, preference, extraEndpoints, excluded, adbReversePort)
            } catch (error: LinkOperationException) {
                throw lastError ?: error
            }
            try {
                val started = nanoClock()
                chosen.session.send(offer)
                val response = awaitTransferResponse(chosen.session)
                val accept = response as? AcceptMessage
                    ?: throw LinkProtocolException("Expected accept for $transferId")
                if (accept.transferId != transferId) {
                    throw LinkProtocolException("accept transferId mismatch")
                }
                if (accept.offset < 0 || accept.offset > offer.size) {
                    throw LinkProtocolException("accept offset ${accept.offset} is outside offered size ${offer.size}")
                }
                onProgress(accept.offset, offer.size)
                LinkTransferSender.sendChunks(offer, source, accept.offset) { offset, data ->
                    chosen.session.sendBinary(transferId, offset, data)
                    onProgress(offset + data.size, offer.size)
                }
                chosen.session.send(CompleteMessage(transferId, sha256))
                val done = awaitDone(chosen.session, transferId)
                val elapsed = max(1L, (nanoClock() - started) / 1_000_000L)
                recordThroughput(chosen.endpoint, source.size, elapsed)
                return SingleOutcome(
                    transport = chosen.endpoint.kind,
                    endpoint = chosen.endpoint,
                    reason = chosen.reason,
                    path = done.path,
                    elapsedMs = elapsed,
                )
            } catch (error: TransferRejectedException) {
                throw error
            } catch (error: Exception) {
                recordFailure(chosen.endpoint)
                excluded.add(endpointKey(chosen.endpoint))
                lastError = error
            } finally {
                try {
                    chosen.session.close()
                } catch (_: Exception) {
                    // ignore
                }
            }
        }
    }

    private fun awaitTransferResponse(session: LinkSession): LinkMessage {
        session.setReadTimeout(OFFER_RESPONSE_TIMEOUT_MS)
        try {
            while (true) {
                val frame = session.read() ?: throw IOException("Connection closed while waiting for transfer response")
                when (frame) {
                    is LinkFrame.Binary -> throw LinkProtocolException("Unexpected binary frame before accept")
                    is LinkFrame.Json -> when (val message = frame.message) {
                        is AcceptMessage -> return message
                        is RejectMessage -> throw TransferRejectedException("Transfer rejected: ${message.reason}")
                        is CancelMessage -> throw TransferRejectedException("Transfer cancelled: ${message.reason}")
                        is ErrorMessage -> throw TransferRejectedException("${message.code}: ${message.message}")
                        is PingMessage -> session.send(PongMessage(message.nonce, clock()))
                        is PongMessage -> Unit
                        else -> Unit
                    }
                }
            }
            throw IllegalStateException("unreachable")
        } finally {
            session.setReadTimeout(0)
        }
    }

    private fun awaitDone(session: LinkSession, transferId: String): DoneMessage {
        session.setReadTimeout(OPERATION_TIMEOUT_MS)
        try {
            while (true) {
                val frame = session.read() ?: throw IOException("Connection closed before transfer completed")
                when (frame) {
                    is LinkFrame.Binary -> throw LinkProtocolException("Unexpected binary frame after complete")
                    is LinkFrame.Json -> when (val message = frame.message) {
                        is DoneMessage -> {
                            if (message.transferId == transferId) return message
                        }
                        is CancelMessage -> if (message.transferId == transferId) {
                            throw TransferRejectedException("Receiver cancelled transfer: ${message.reason}")
                        }
                        is ErrorMessage -> throw TransferRejectedException("${message.code}: ${message.message}")
                        is PingMessage -> session.send(PongMessage(message.nonce, clock()))
                        is PongMessage -> Unit
                        else -> Unit
                    }
                }
            }
            throw IllegalStateException("unreachable")
        } finally {
            session.setReadTimeout(0)
        }
    }

    fun measurePeer(
        peer: PairedPeer,
        extraEndpoints: List<TransportEndpoint> = emptyList(),
        adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT,
    ): List<CandidateMeasurement> {
        val results = ArrayList<CandidateMeasurement>()
        val open = ArrayList<ProbedSession>()
        for (endpoint in endpointsFor(peer, LinkPreference.AUTO, extraEndpoints, adbReversePort)) {
            try {
                val probed = probeEndpoint(peer, endpoint)
                open.add(probed)
                results.add(
                    CandidateMeasurement(
                        endpoint = endpoint,
                        available = true,
                        latencyMs = probed.latencyMs,
                        failures = recentFailures(endpoint),
                        error = null,
                    ),
                )
            } catch (error: Exception) {
                recordFailure(endpoint)
                // ADB rows show the classified, actionable message; raw
                // exception text stays out of the UI. LAN keeps its short text.
                val errorText = if (endpoint.kind == LinkTransportKind.ADB) {
                    val problem = (error as? AdbProbeException)?.problem
                        ?: LinkAdbDiagnostics.classifyAdbProbeError(error)
                    LinkAdbDiagnostics.adbCandidateMessage(problem, endpoint.port)
                } else {
                    error.message ?: error.javaClass.simpleName
                }
                results.add(
                    CandidateMeasurement(
                        endpoint = endpoint,
                        available = false,
                        latencyMs = null,
                        failures = recentFailures(endpoint),
                        error = errorText,
                    ),
                )
            }
        }
        open.forEach { it.session.close() }
        return results
    }

    companion object {
        private const val FAILURE_WINDOW_MS = 5 * 60 * 1000L
        private const val PROBE_TIMEOUT_MS = 4_000
        // Upper bounds, not delays: the SAS confirm may block for up to 105 s
        // inside one exchange, so each read waits longer than that dialog.
        internal const val PAIRING_TIMEOUT_MS = 120_000
        private const val OPERATION_TIMEOUT_MS = 120_000
        private const val OFFER_RESPONSE_TIMEOUT_MS = LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS.toInt() + 15_000
    }
}
