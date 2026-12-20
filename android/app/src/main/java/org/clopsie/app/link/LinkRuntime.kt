package org.clopsie.app.link

import android.content.Context
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.Stable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.recording.RecordingStore
import org.clopsie.app.recording.recordingVideoPayload
import java.io.File
import java.net.Inet4Address
import java.net.NetworkInterface
import java.security.SecureRandom
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

@Immutable
data class LinkTransferItem(
    val id: String,
    val direction: String,
    val name: String,
    val bytesDone: Long,
    val totalBytes: Long,
    val status: String,
    val transport: String? = null,
    val message: String? = null,
    val updatedAtMs: Long = 0L,
    val localPath: String? = null,
)

@Immutable
data class PendingIncomingOffer(
    val peerId: String,
    val peerName: String,
    val transferId: String,
    val name: String,
    val sizeBytes: Long,
    val kind: String,
    val bundleId: String? = null,
    val expiresAtMs: Long,
)

@Immutable
data class LinkTextItem(
    val id: String,
    val direction: String,
    val peerName: String,
    val body: String,
    val sentAtMs: Long,
)

@Immutable
data class LinkUiState(
    val serviceActive: Boolean = false,
    val serverRunning: Boolean = false,
    val port: Int = LinkProtocol.DEFAULT_PORT,
    val identityReady: Boolean = false,
    val localDeviceId: String = "",
    val localDeviceName: String = "",
    val localFingerprint: String = "",
    val localAddresses: List<String> = emptyList(),
    val pairingCode: String? = null,
    val pairingExpiresAtMs: Long = 0L,
    val pairedPeers: List<PairedPeer> = emptyList(),
    val discoveredPeers: List<DiscoveredPeer> = emptyList(),
    val transfers: List<LinkTransferItem> = emptyList(),
    val pendingOffers: List<PendingIncomingOffer> = emptyList(),
    val messages: List<LinkTextItem> = emptyList(),
    val nsdStatus: String? = null,
    val serverError: String? = null,
    val lastOperation: String? = null,
    val lastOperationError: String? = null,
    val measuredPeerId: String? = null,
    val measurements: List<CandidateMeasurement> = emptyList(),
    val adbReversePort: Int = LinkProtocol.ADB_REVERSE_PORT,
    val serviceLimitReached: Boolean = false,
    val serviceLimitMessage: String? = null,
    val lastPairingSas: String? = null,
    val pendingSasConfirmation: PendingSasConfirmation? = null,
)

/**
 * Process-wide Link coordinator shared by the Compose UI and LinkService.
 * Network operations block; call them off the main thread.
 */
@Stable
class LinkRuntime private constructor(context: Context) : LinkServerCallbacks, LinkNsdCallbacks {
    private val appContext = context.applicationContext
    private val identityStore = LinkIdentityStore(appContext)
    private val peerStore = LinkPeerStore(appContext)
    private val reversePortStore = LinkReversePortStore(appContext)
    private val recordingStore = RecordingStore.get(appContext)
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val initLock = Any()

    @Volatile
    private var localIdentity: LocalLinkIdentity? = null

    @Volatile
    private var client: LinkClient? = null

    @Volatile
    private var initialized = false

    private val stateLock = Any()
    private val _state = MutableStateFlow(LinkUiState())
    val state: StateFlow<LinkUiState> = _state.asStateFlow()

    private val pairingGate = LinkPairingGate()
    private val pairingStateLock = Any()
    private val offerBroker = IncomingOfferBroker()
    private val sasBroker = SasConfirmationBroker(
        onPending = { pending -> updateState { it.copy(pendingSasConfirmation = pending) } },
    )

    private val discovered = ConcurrentHashMap<String, DiscoveredPeer>()

    @Volatile
    private var serverActive = false
    private var server: LinkServer? = null
    private var nsd: LinkNsdDiscovery? = null

    init {
        scope.launch { ensureInitializedBlocking() }
    }

    /** Loads identity (disk + certificate) and LAN addresses off the main thread, once. */
    private fun ensureInitializedBlocking() {
        if (initialized) return
        synchronized(initLock) {
            if (initialized) return
            val identity = try {
                identityStore.loadOrCreate()
            } catch (_: Exception) {
                null
            }
            val linkClient = identity?.let { LinkClient(it, peerStore) }
            localIdentity = identity
            client = linkClient
            val addresses = localIpv4Addresses()
            peerStore.ensureLoadedBlocking()
            reversePortStore.ensureLoadedBlocking()
            val peers = peerStore.peers.value
            updateState {
                it.copy(
                    port = LinkProtocol.DEFAULT_PORT,
                    adbReversePort = reversePortStore.reversePort.value,
                    identityReady = true,
                    localDeviceId = identity?.deviceId.orEmpty(),
                    localDeviceName = identity?.deviceName.orEmpty(),
                    localFingerprint = identity?.identity?.fingerprint.orEmpty(),
                    localAddresses = addresses,
                    pairedPeers = peers,
                    serverError = if (identity == null) {
                        "Could not initialize the Link device identity."
                    } else {
                        it.serverError
                    },
                )
            }
            initialized = true
        }
    }

    private fun updateState(transform: (LinkUiState) -> LinkUiState) {
        synchronized(stateLock) {
            _state.value = transform(_state.value)
        }
    }

    @Synchronized
    fun startEngine(): Boolean {
        if (serverActive) return true
        ensureInitializedBlocking()
        val identity = localIdentity ?: run {
            updateState {
                it.copy(
                    serverRunning = false,
                    serviceActive = false,
                    serverError = "Could not initialize the Link device identity.",
                )
            }
            return false
        }
        var newServer: LinkServer? = null
        return try {
            updateState { it.copy(serviceLimitReached = false, serviceLimitMessage = null) }
            val incomingRoot = File(appContext.filesDir, "link/inbox")
            incomingRoot.mkdirs()
            try {
                LinkTransferReceiver.cleanupStaleParts(incomingRoot)
            } catch (_: Exception) {
                // Maintenance is best effort.
            }
            val created = LinkServer(identity, peerStore, incomingRoot, this)
            newServer = created
            created.start(LinkProtocol.DEFAULT_PORT)
            server = created
            serverActive = true
            val addresses = localIpv4Addresses()
            discovered.clear()
            updateState {
                it.copy(
                    serviceActive = true,
                    serverRunning = true,
                    port = LinkProtocol.DEFAULT_PORT,
                    localAddresses = addresses,
                    serverError = null,
                    nsdStatus = null,
                    discoveredPeers = emptyList(),
                    serviceLimitReached = false,
                    serviceLimitMessage = null,
                )
            }
            val discovery = LinkNsdDiscovery(appContext, this)
            nsd = discovery
            discovery.start(
                deviceId = identity.deviceId,
                deviceName = identity.deviceName,
                port = LinkProtocol.DEFAULT_PORT,
                fingerprint = identity.identity.fingerprint,
            )
            true
        } catch (error: Exception) {
            // The partially started server is the one to stop: `server` is still
            // the previous value (null when the listener was not running), so
            // stopping it leaked the new socket and threads (issue #53, finding 4).
            try {
                newServer?.stop()
            } catch (_: Exception) {
                // ignore
            }
            server = null
            serverActive = false
            updateState {
                it.copy(
                    serviceActive = false,
                    serverRunning = false,
                    serverError = "Could not start Link on port ${LinkProtocol.DEFAULT_PORT}: " +
                        (error.message ?: error.javaClass.simpleName),
                )
            }
            false
        }
    }

    @Synchronized
    fun stopEngine() {
        try {
            nsd?.stop()
        } catch (_: Exception) {
            // ignore
        }
        nsd = null
        try {
            server?.stop()
        } catch (_: Exception) {
            // ignore
        }
        server = null
        serverActive = false
        discovered.clear()
        offerBroker.cancelAll()
        // A pairing thread blocked on the dialog must never outlive the service.
        sasBroker.cancelAll()
        synchronized(pairingStateLock) {
            pairingGate.clear()
            updateState {
                it.copy(
                    serviceActive = false,
                    serverRunning = false,
                    discoveredPeers = emptyList(),
                    pendingOffers = emptyList(),
                    pendingSasConfirmation = null,
                    pairingCode = null,
                    pairingExpiresAtMs = 0L,
                    nsdStatus = null,
                )
            }
        }
    }

    /** Called by LinkService on Android's six-hour dataSync foreground limit. */
    fun onServiceTimeout(message: String) {
        offerBroker.cancelAll()
        sasBroker.cancelAll()
        synchronized(pairingStateLock) {
            pairingGate.clear()
            updateState {
                it.copy(
                    serviceActive = false,
                    serverRunning = false,
                    discoveredPeers = emptyList(),
                    pendingOffers = emptyList(),
                    pendingSasConfirmation = null,
                    pairingCode = null,
                    pairingExpiresAtMs = 0L,
                    serviceLimitReached = true,
                    serviceLimitMessage = message,
                    lastOperationError = message,
                )
            }
        }
    }

    fun isServerActive(): Boolean = serverActive

    fun notificationText(): String =
        if (serverActive) {
            "Listening on port ${LinkProtocol.DEFAULT_PORT} · only paired devices can send text and files"
        } else {
            "Starting Link listener on port ${LinkProtocol.DEFAULT_PORT}"
        }

    // ---------------------------------------------------------------------
    // Agent Bridge accessors (read-only; bridge code never reads identity
    // files or the pair store directly — design sections 5 and 8)
    // ---------------------------------------------------------------------

    /** The shared Link device identity for the Agent Bridge TLS listener. */
    fun bridgeIdentity(): LocalLinkIdentity? {
        ensureInitializedBlocking()
        return localIdentity
    }

    /** The paired-peer record for a client certificate fingerprint, or null. */
    fun bridgePairedPeer(fingerprint: String): PairedPeer? {
        ensureInitializedBlocking()
        peerStore.ensureLoadedBlocking()
        return peerStore.findByFingerprint(fingerprint)
    }

    @Volatile
    private var bridgePeerForgotten: ((String) -> Unit)? = null

    /**
     * The Agent Bridge runtime registers here so forgetting a Link peer also
     * closes that peer's live bridge sessions.
     */
    fun setBridgePeerForgottenListener(listener: (String) -> Unit) {
        bridgePeerForgotten = listener
    }

    // ---------------------------------------------------------------------
    // Pairing codes
    // ---------------------------------------------------------------------

    fun createPairingCode(): String {
        val code = (100_000 + SecureRandom().nextInt(900_000)).toString()
        val expiresAt = System.currentTimeMillis() + PAIRING_CODE_VALIDITY_MS
        synchronized(pairingStateLock) {
            pairingGate.newInvite(code, expiresAt)
            updateState {
                it.copy(
                    pairingCode = code,
                    pairingExpiresAtMs = expiresAt,
                    lastOperationError = null,
                    lastPairingSas = null,
                )
            }
        }
        return code
    }

    /** Reflect an invite the gate cleared (expired, exhausted, or consumed). Caller holds the lock. */
    private fun syncPairingStateLocked() {
        val invite = pairingGate.activeInvite()
        updateState {
            it.copy(
                pairingCode = invite?.code,
                pairingExpiresAtMs = invite?.expiresAtMs ?: 0L,
            )
        }
    }

    override fun beginPairingAttempt(passwordKind: String, source: String): PairingAttemptDecision {
        synchronized(pairingStateLock) {
            val decision = pairingGate.begin(System.currentTimeMillis(), passwordKind, source)
            if (pairingGate.activeInvite() == null) syncPairingStateLocked()
            return when (decision) {
                is LinkPairingGate.Decision.Ready ->
                    PairingAttemptDecision.Ready(decision.code, decision.attemptId)
                is LinkPairingGate.Decision.Rejected ->
                    PairingAttemptDecision.Rejected(decision.reason)
            }
        }
    }

    override fun failPairingAttempt(attemptId: Long, source: String) {
        synchronized(pairingStateLock) {
            pairingGate.failedGuess(attemptId, System.currentTimeMillis(), source)
            syncPairingStateLocked()
        }
    }

    override fun abortPairingAttempt(attemptId: Long) {
        // No UI change: the invite stays active.
        pairingGate.abort(attemptId)
    }

    override fun consumePairingInvite(attemptId: Long): Boolean {
        synchronized(pairingStateLock) {
            val consumed = pairingGate.consume(attemptId, System.currentTimeMillis())
            syncPairingStateLocked()
            return consumed
        }
    }

    override fun confirmPairingSas(peerName: String, peerFingerprint: String, sas: String): Boolean =
        sasBroker.confirm(peerName, peerFingerprint, sas, "host")

    /** Resolves the SAS dialog; off the main thread while the pairing thread is blocked. */
    fun resolveSasConfirmation(id: Long, confirmed: Boolean): Boolean = sasBroker.resolve(id, confirmed)

    // ---------------------------------------------------------------------
    // User actions
    // ---------------------------------------------------------------------

    private fun requireClient(): LinkClient {
        ensureInitializedBlocking()
        return client ?: throw LinkOperationException("Link identity is unavailable on this device.")
    }

    private fun requirePeer(peerId: String): PairedPeer =
        peerStore.findById(peerId) ?: throw LinkOperationException("That peer is no longer paired.")

    private fun adbReversePort(): Int = _state.value.adbReversePort

    /**
     * Persists the phone-side ADB reverse port and clears old probe results:
     * they describe the previous port. Invalid or reserved ports are refused
     * with the reason, never saved and never silently replaced.
     */
    fun setAdbReversePort(port: Int) {
        val problem = LinkProtocol.reversePortProblem(port)
        if (problem != null) failOperation(problem)
        reversePortStore.save(port)
        updateState {
            it.copy(
                adbReversePort = port,
                measurements = emptyList(),
                measuredPeerId = null,
                lastOperationError = null,
            )
        }
    }

    private fun failOperation(message: String): Nothing {
        updateState { it.copy(lastOperationError = message) }
        throw LinkOperationException(message)
    }

    private fun refreshPeers() {
        peerStore.ensureLoadedBlocking()
        val peers = peerStore.peers.value
        updateState { it.copy(pairedPeers = peers) }
    }

    fun pairPeer(
        host: String,
        port: Int,
        code: String,
        expectedFingerprint: String? = null,
    ): PairedPeer {
        return try {
            var sas: String? = null
            val peer = requireClient().pair(
                host,
                port,
                code,
                expectedFingerprint,
                onSas = { sas = it },
                confirmSas = { value, peerName, fingerprint ->
                    sasBroker.confirm(peerName, fingerprint, value, "client")
                },
            )
            refreshPeers()
            updateState {
                it.copy(
                    lastOperation = "Paired with ${peer.name} · SAS confirmed",
                    lastOperationError = null,
                    lastPairingSas = sas,
                )
            }
            peer
        } catch (error: Exception) {
            updateState { it.copy(lastOperationError = error.message ?: error.javaClass.simpleName) }
            throw error
        }
    }

    fun pairPeerWithQr(qrPayload: String, expectedSas: String? = null): PairedPeer {
        return try {
            var sas: String? = null
            val peer = requireClient().pairWithQr(
                qrPayload,
                expectedSas,
                onSas = { sas = it },
                confirmSas = { value, peerName, fingerprint ->
                    sasBroker.confirm(peerName, fingerprint, value, "client")
                },
            )
            refreshPeers()
            updateState {
                it.copy(
                    lastOperation = "Paired with ${peer.name} · SAS confirmed",
                    lastOperationError = null,
                    lastPairingSas = sas,
                )
            }
            peer
        } catch (error: Exception) {
            updateState { it.copy(lastOperationError = error.message ?: error.javaClass.simpleName) }
            throw error
        }
    }

    fun forgetPeer(peerId: String) {
        // Revocation unblocks this peer's waiting offers with false (the same
        // path as reject); each request's finally removes its state row and the
        // service diff cancels its notification.
        _state.value.pendingOffers
            .filter { it.peerId == peerId }
            .forEach { offerBroker.cancel(it.transferId) }
        val peer = peerStore.findById(peerId)
        peerStore.remove(peerId)
        if (peer != null) {
            server?.closePeerConnections(peer.fingerprint)
            // The Agent Bridge reuses this pair store: drop its live sessions too.
            bridgePeerForgotten?.invoke(peer.fingerprint)
        }
        refreshPeers()
        updateState {
            it.copy(
                lastOperation = "Removed ${peer?.name ?: "peer"}",
                lastOperationError = null,
                lastPairingSas = null,
                measurements = if (it.measuredPeerId == peerId) emptyList() else it.measurements,
                measuredPeerId = if (it.measuredPeerId == peerId) null else it.measuredPeerId,
            )
        }
    }

    fun sendText(peerId: String, body: String, preference: LinkPreference = LinkPreference.AUTO): LinkSendResult {
        val peer = requirePeer(peerId)
        if (body.isBlank()) failOperation("Type a message to send.")
        return try {
            val result = requireClient().sendText(peer, body, preference, adbReversePort = adbReversePort())
            appendMessage("outgoing", peer.name, body, System.currentTimeMillis(), UUID.randomUUID().toString())
            updateState {
                it.copy(
                    lastOperation = "Sent text via ${result.transport.id} · ${result.reason}",
                    lastOperationError = null,
                )
            }
            result
        } catch (error: Exception) {
            updateState { it.copy(lastOperationError = error.message ?: error.javaClass.simpleName) }
            throw error
        }
    }

    fun sendFile(
        peerId: String,
        fileName: String,
        file: File,
        preference: LinkPreference = LinkPreference.AUTO,
    ): LinkSendResult {
        val peer = requirePeer(peerId)
        val itemId = "out-${UUID.randomUUID()}"
        val total = file.length()
        upsertTransfer(
            LinkTransferItem(
                id = itemId,
                direction = "outgoing",
                name = fileName,
                bytesDone = 0L,
                totalBytes = total,
                status = "active",
                message = "Preparing checksum…",
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
        return try {
            val source = PayloadSource(total) { file.inputStream() }
            val result = requireClient().sendFile(
                peer = peer,
                fileName = fileName,
                source = source,
                preference = preference,
                adbReversePort = adbReversePort(),
                onProgress = { done, memberTotal -> updateTransferProgress(itemId, done, memberTotal) },
            )
            completeTransfer(
                id = itemId,
                total = total,
                transport = result.transport.id,
                message = "Sent via ${result.transport.id} · ${result.reason}",
            )
            updateState {
                it.copy(
                    lastOperation = "Sent $fileName via ${result.transport.id}",
                    lastOperationError = null,
                )
            }
            result
        } catch (error: Exception) {
            failTransfer(itemId, error.message ?: error.javaClass.simpleName)
            updateState { it.copy(lastOperationError = error.message ?: error.javaClass.simpleName) }
            throw error
        }
    }

    fun sendLatestRecording(
        peerId: String,
        preference: LinkPreference = LinkPreference.AUTO,
    ): LinkSendResult {
        val peer = requirePeer(peerId)
        val entry = recordingStore.latest()
            ?: failOperation("No recordings in Library yet.")
        val sidecarDir = File(entry.sidecarDir)
        val requiredNames = listOf("recording.arec", "interactions.json", "capture.json")
        for (name in requiredNames) {
            if (!File(sidecarDir, name).isFile) {
                failOperation("Recording sidecar $name is missing.")
            }
        }
        val itemId = "bundle-${UUID.randomUUID()}"
        val members = try {
            val mp4 = recordingVideoPayload(appContext, entry)
            val sidecars = requiredNames.map { name ->
                val file = File(sidecarDir, name)
                BundleMember(name, PayloadSource(file.length()) { file.inputStream() })
            }
            // Privileged recordings may chain extra screenrecord segments;
            // include them after part 1 (sent as recording.mp4) in order.
            val segments = entry.segmentFiles.map { path ->
                val file = File(path)
                if (!file.isFile) {
                    throw java.io.IOException("Recording segment ${file.name} is missing.")
                }
                BundleMember(file.name, PayloadSource(file.length()) { file.inputStream() })
            }
            listOf(BundleMember("recording.mp4", mp4)) + segments + sidecars
        } catch (error: Exception) {
            failOperation(error.message ?: "Recording video is missing.")
        }
        val total = members.sumOf { it.source.size }
        upsertTransfer(
            LinkTransferItem(
                id = itemId,
                direction = "outgoing",
                name = "Recording ${entry.displayName}",
                bytesDone = 0L,
                totalBytes = total,
                status = "active",
                message = "Preparing bundle checksums…",
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
        return try {
            val result = requireClient().sendBundle(
                peer = peer,
                members = members,
                preference = preference,
                adbReversePort = adbReversePort(),
                onProgress = { done, _ -> updateTransferProgress(itemId, done, total) },
            )
            completeTransfer(
                id = itemId,
                total = total,
                transport = result.transport.id,
                message = "Sent ${result.membersSent} bundle files via ${result.transport.id} · ${result.reason}",
            )
            updateState {
                it.copy(
                    lastOperation = "Sent ${entry.displayName} bundle via ${result.transport.id}",
                    lastOperationError = null,
                )
            }
            result
        } catch (error: Exception) {
            failTransfer(itemId, error.message ?: error.javaClass.simpleName)
            updateState { it.copy(lastOperationError = error.message ?: error.javaClass.simpleName) }
            throw error
        }
    }

    fun measurePeer(peerId: String): List<CandidateMeasurement> {
        val peer = requirePeer(peerId)
        return try {
            val result = requireClient().measurePeer(peer, adbReversePort = adbReversePort())
            val summary = result.joinToString(" · ") { measurement ->
                val label = measurement.endpoint.kind.id
                if (measurement.available) {
                    "$label ${measurement.latencyMs?.let { "${it.toInt()} ms" } ?: "ready"}"
                } else {
                    "$label unavailable"
                }
            }
            updateState {
                it.copy(
                    measuredPeerId = peerId,
                    measurements = result,
                    lastOperation = "Measured transports: $summary",
                    lastOperationError = null,
                )
            }
            result
        } catch (error: Exception) {
            updateState { it.copy(lastOperationError = error.message ?: error.javaClass.simpleName) }
            throw error
        }
    }

    // ---------------------------------------------------------------------
    // Server callbacks
    // ---------------------------------------------------------------------

    override fun onPeerPaired(peer: PairedPeer) {
        refreshPeers()
        updateState {
            it.copy(
                lastOperation = "Paired with ${peer.name}",
                lastOperationError = null,
            )
        }
    }

    override fun onPairingSas(peer: PairedPeer, sas: String) {
        updateState {
            it.copy(
                lastOperation = "Paired with ${peer.name} · SAS confirmed",
                lastOperationError = null,
                lastPairingSas = sas,
            )
        }
    }

    override fun requestOfferDecision(peer: PairedPeer, offer: OfferMessage): Boolean {
        val pending = PendingIncomingOffer(
            peerId = peer.id,
            peerName = peer.name,
            transferId = offer.transferId,
            name = offer.name,
            sizeBytes = offer.size,
            kind = offer.kind,
            bundleId = offer.bundleId,
            expiresAtMs = System.currentTimeMillis() + LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS,
        )
        var admitted = false
        updateState { state ->
            val duplicate = state.pendingOffers.any { it.transferId == offer.transferId }
            if (duplicate || state.pendingOffers.size >= LinkInboxLimits.MAX_PENDING_OFFERS) {
                state
            } else {
                admitted = true
                state.copy(
                    pendingOffers = state.pendingOffers + pending,
                    lastOperationError = null,
                )
            }
        }
        if (!admitted) return false
        return try {
            offerBroker.request(offer.transferId, LinkInboxLimits.OFFER_DECISION_TIMEOUT_MS)
        } finally {
            removePendingOffer(offer.transferId)
        }
    }

    fun resolveIncomingOffer(transferId: String, accept: Boolean): Boolean {
        val resolved = offerBroker.resolve(transferId, accept)
        if (resolved) removePendingOffer(transferId)
        return resolved
    }

    private fun removePendingOffer(transferId: String) {
        updateState { state ->
            state.copy(pendingOffers = state.pendingOffers.filterNot { it.transferId == transferId })
        }
    }

    fun deleteReceivedTransfer(transferId: String): Boolean {
        val item = _state.value.transfers.firstOrNull { it.id == transferId } ?: return false
        val path = item.localPath ?: return false
        val deleted = LinkInbox.deleteReceived(appContext, File(path))
        if (deleted) {
            updateState { state ->
                state.copy(transfers = state.transfers.filterNot { it.id == transferId })
            }
        }
        return deleted
    }

    override fun onTextMessage(peer: PairedPeer, message: TextMessage) {
        appendMessage("incoming", peer.name, message.body, message.sentAt, message.id)
        updateState {
            it.copy(
                lastOperation = "Received text from ${peer.name}",
                lastOperationError = null,
            )
        }
    }

    override fun onTransferStarted(peer: PairedPeer, offer: OfferMessage) {
        upsertTransfer(
            LinkTransferItem(
                id = offer.transferId,
                direction = "incoming",
                name = offer.name,
                bytesDone = 0L,
                totalBytes = offer.size,
                status = "active",
                transport = "incoming",
                message = "Receiving from ${peer.name}…",
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
    }

    override fun onTransferProgress(peer: PairedPeer, transferId: String, written: Long, total: Long) {
        updateTransferProgress(transferId, written, total)
    }

    override fun onTransferCompleted(
        peer: PairedPeer,
        completed: CompletedTransfer,
        offer: OfferMessage?,
    ) {
        completeTransfer(
            id = completed.transferId,
            total = completed.size,
            transport = "incoming",
            message = "Saved to ${completed.relativePath}",
            localPath = completed.file.absolutePath,
        )
        updateState {
            it.copy(
                lastOperation = "Received ${completed.relativePath} from ${peer.name}",
                lastOperationError = null,
            )
        }
    }

    override fun onTransferFailed(peer: PairedPeer?, transferId: String?, reason: String) {
        if (transferId != null) {
            failTransfer(transferId, reason)
        }
        updateState { it.copy(lastOperationError = reason) }
    }

    override fun onServerError(message: String) {
        updateState { it.copy(serverError = message) }
    }

    override fun onServerListening(port: Int) {
        updateState {
            it.copy(
                serverRunning = true,
                port = port,
                serverError = null,
            )
        }
    }

    // ---------------------------------------------------------------------
    // NSD callbacks
    // ---------------------------------------------------------------------

    override fun onPeerDiscovered(peer: DiscoveredPeer) {
        discovered[peer.serviceName] = peer
        val list = discovered.values.sortedBy { it.name.lowercase() }
        updateState { it.copy(discoveredPeers = list) }
    }

    override fun onPeerLost(serviceName: String) {
        discovered.remove(serviceName)
        val list = discovered.values.sortedBy { it.name.lowercase() }
        updateState { it.copy(discoveredPeers = list) }
    }

    override fun onNsdIssue(message: String) {
        updateState { it.copy(nsdStatus = message) }
    }

    // ---------------------------------------------------------------------
    // State helpers
    // ---------------------------------------------------------------------

    private fun appendMessage(
        direction: String,
        peerName: String,
        body: String,
        sentAtMs: Long,
        id: String,
    ) {
        val item = LinkTextItem(id, direction, peerName, body, sentAtMs)
        updateState { state ->
            state.copy(messages = (listOf(item) + state.messages.filterNot { it.id == id }).take(MAX_MESSAGES))
        }
    }

    private fun upsertTransfer(item: LinkTransferItem) {
        updateState { state ->
            state.copy(
                transfers = (listOf(item) + state.transfers.filterNot { it.id == item.id }).take(MAX_TRANSFERS),
            )
        }
    }

    private fun updateTransferProgress(id: String, done: Long, total: Long) {
        val now = System.currentTimeMillis()
        updateState { state ->
            state.copy(
                transfers = state.transfers.map { item ->
                    if (item.id == id) {
                        item.copy(
                            bytesDone = done.coerceAtLeast(0L),
                            totalBytes = if (total > 0L) total else item.totalBytes,
                            updatedAtMs = now,
                        )
                    } else {
                        item
                    }
                },
            )
        }
    }

    private fun completeTransfer(
        id: String,
        total: Long,
        transport: String,
        message: String,
        localPath: String? = null,
    ) {
        val now = System.currentTimeMillis()
        updateState { state ->
            val existing = state.transfers.firstOrNull { it.id == id }
            val updated = (existing ?: LinkTransferItem(
                id = id,
                direction = "incoming",
                name = "Transfer",
                bytesDone = 0L,
                totalBytes = total,
                status = "active",
            )).copy(
                bytesDone = total,
                totalBytes = total,
                status = "completed",
                transport = transport,
                message = message,
                updatedAtMs = now,
                localPath = localPath ?: existing?.localPath,
            )
            state.copy(transfers = listOf(updated) + state.transfers.filterNot { it.id == id })
        }
    }

    private fun failTransfer(id: String, reason: String) {
        val now = System.currentTimeMillis()
        updateState { state ->
            state.copy(
                transfers = state.transfers.map { item ->
                    if (item.id == id) {
                        item.copy(
                            status = "failed",
                            message = reason,
                            updatedAtMs = now,
                        )
                    } else {
                        item
                    }
                },
            )
        }
    }

    private fun localIpv4Addresses(): List<String> {
        return try {
            val result = ArrayList<String>()
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
            for (network in Collections.list(interfaces)) {
                if (!network.isUp || network.isLoopback) continue
                for (address in Collections.list(network.inetAddresses)) {
                    if (address is Inet4Address && !address.isLoopbackAddress && !address.isLinkLocalAddress) {
                        val host = address.hostAddress ?: continue
                        if (host !in result) result.add(host)
                    }
                }
            }
            result
        } catch (_: Exception) {
            emptyList()
        }
    }

    companion object {
        private const val PAIRING_CODE_VALIDITY_MS = 10 * 60 * 1000L
        private const val MAX_MESSAGES = 100
        private const val MAX_TRANSFERS = 100

        @Volatile
        private var instance: LinkRuntime? = null

        fun get(context: Context): LinkRuntime =
            instance ?: synchronized(this) {
                instance ?: LinkRuntime(context.applicationContext).also { instance = it }
            }
    }
}
