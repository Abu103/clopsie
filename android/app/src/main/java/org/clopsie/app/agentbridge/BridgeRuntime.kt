package org.clopsie.app.agentbridge

import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.clopsie.app.core.concurrentSnapshot
import org.clopsie.app.link.LinkCrypto
import org.clopsie.app.link.LocalLinkIdentity
import org.clopsie.app.link.PairedPeer
import kotlin.concurrent.thread

/** UI-facing bridge state for the Settings card; text is the signal, color is redundant. */
data class BridgeUiState(
    val enabled: Boolean = false,
    val listening: Boolean = false,
    val port: Int = BridgeProtocol.DEFAULT_PORT,
    val connectedPeerName: String? = null,
    /** Peer with a consented live session; the foreground notification's visible indicator. */
    val controllingPeerName: String? = null,
    /** The on-phone dialog's pending subject, set by a denied connection or Settings. */
    val pendingControlRequest: BridgeControlRequest? = null,
    val sensorConnected: Boolean = false,
    val sensorDegraded: Boolean = false,
    val lastError: String? = null,
)

/** Count-only telemetry; frame content never reaches the logs or this state. */
data class BridgeCounters(
    val snapshotsEmitted: Int = 0,
    val identicalSkips: Int = 0,
    val oversizeSkips: Int = 0,
    val timeoutSkips: Int = 0,
    val eventsEmitted: Int = 0,
    /** Accessibility events that passed the consumer gate and marked the snapshot dirty. */
    val eventsMarked: Int = 0,
    val actionsOk: Int = 0,
    val actionsFailed: Int = 0,
    val screenshotsSent: Int = 0,
    val screenshotsDropped: Int = 0,
    /** Time-based stream grabs skipped because the frame was unchanged. */
    val streamUnchangedSkips: Int = 0,
    val secureWindowSkips: Int = 0,
)

/** The accessibility sensor the bridge consumes; the Android service registers an implementation. */
interface BridgeSensor {
    val windowSource: BridgeWindowSource
    val frameSource: BridgeFrameSource

    /** v1.2 platform action seam (launchApp, openUrl, notificationShade). */
    val appLauncher: BridgeAppLauncher

    /** Real package name of this installed app (a `.proof` clone reports its own suffix). */
    val ownPackage: String

    /** Platform-gated v1.2 capabilities this sensor advertises (ime-action only on API 30+). */
    val capabilities: Set<String>
}

/**
 * Process-wide Agent Bridge coordinator in the LinkRuntime/AppGraph style: owns
 * the TLS server, the single subscribed session, the snapshot/action/screenshot
 * workers, and the accessibility sensor gate. Pure JVM (StateFlow plus daemon
 * threads) so the whole coordination layer is unit-testable; the Android
 * foreground service only drives [startListening]/[stopListening].
 *
 * Start conditions, all required: the setting on and the accessibility service
 * enabled at start time. Revocation is immediate: turning the setting off,
 * disabling the accessibility service, or an interrupt stops streaming and
 * actions; an active session receives `error permission_denied` and is closed.
 */
class BridgeRuntime(
    private val trust: BridgeTrust,
    private val jpegEncoder: BridgeJpegEncoder? = null,
    private val clock: () -> Long = System::currentTimeMillis,
    private val onLog: (String) -> Unit = {},
    /**
     * Runs teardown that joins session threads (session close, listener stop).
     * Never on the caller's thread: the Settings toggle, Stop, and the
     * accessibility service callbacks are all main-thread callers. Tests pass
     * an inline executor to keep a synchronous path.
     */
    private val teardownExecutor: Executor = TEARDOWN_EXECUTOR,
    /**
     * Monotonic clock for platform grab spacing: a wall-clock jump (NTP, manual
     * time) must never shorten the interval the screenshot API enforces.
     * Defaults to System.nanoTime in milliseconds (monotonic, pure JVM so unit
     * tests need no Android clock).
     */
    private val monotonicClock: () -> Long = { System.nanoTime() / 1_000_000L },
    /** Minimum spacing between platform grabs; injectable so tests can pin it. */
    private val minGrabIntervalMs: Long = MIN_GRAB_INTERVAL_MS,
    /** Per-peer remote-control consent; defaults to deny-all for pure JVM tests. */
    private val consent: BridgeControlConsent = InMemoryBridgeControlConsent(),
    /** In-app misuse disclaimer acknowledgement; defaults to not acknowledged. */
    private val disclaimer: BridgeDisclaimerAcknowledgement = InMemoryBridgeDisclaimerAcknowledgement(),
    /** Bounded action audit; defaults to in-memory for pure JVM tests. */
    private val audit: BridgeAudit = InMemoryBridgeAudit(),
) : BridgeSessionHost {
    private val stateLock = Any()
    private val _state = MutableStateFlow(BridgeUiState())
    val state: StateFlow<BridgeUiState> = _state.asStateFlow()

    /** Normalized fingerprints currently allowed to control this phone (default empty). */
    val controlConsentAllowed: StateFlow<Set<String>> get() = consent.allowedFingerprints

    /** Whether the current misuse disclaimer is acknowledged (default false). */
    val disclaimerAcknowledged: StateFlow<Boolean> get() = disclaimer.acknowledged

    /** Bounded append-only action audit (timestamps, action, peer, result/code). */
    val actionAudit: StateFlow<List<BridgeAuditEntry>> get() = audit.entries

    @Volatile
    private var enabled = false

    @Volatile
    private var running = false

    @Volatile
    private var workersRunning = false

    /**
     * Invalidates workers across stop/start: a worker blocked in a slow
     * accessibility read or gesture resumes with the old generation and must
     * exit instead of pumping beside the new one (duplicate threads).
     */
    private val workerGeneration = AtomicInteger(0)

    @Volatile
    private var sensor: BridgeSensor? = null

    @Volatile
    private var sensorDegraded = false

    /**
     * Cheap volatile gate the accessibility service checks before reading any
     * event metadata (issue #33 invariant): false whenever the setting is off,
     * no sensor is registered, or the sensor is degraded.
     */
    @Volatile
    var isBridgeConsumerActive: Boolean = false
        private set

    private var server: BridgeServer? = null
    private val sessions = ConcurrentHashMap.newKeySet<BridgeSession>()

    @Volatile
    private var subscribedSession: BridgeSession? = null

    private val coalescer = SnapshotCoalescer()

    @Volatile
    private var immediateRebuild = false

    @Volatile
    private var lastWindowTitle: String? = null

    @Volatile
    private var lastSnapshotPackage: String? = null

    @Volatile
    private var lastStreamSlotAt = 0L

    /** Fingerprint of the last streamed frame; unchanged frames are not resent. */
    @Volatile
    private var lastStreamFingerprint = 0L

    @Volatile
    private var lastStreamFingerprintValid = false

    /** Last platform grab completion on the monotonic clock; captures and the stream share it. */
    @Volatile
    private var lastGrabAt = 0L

    @Volatile
    private var hasGrabbed = false

    private val actionQueue = LinkedBlockingQueue<PendingAction>(MAX_PENDING_ACTIONS)

    /**
     * On-demand captures in arrival order. A single latest-wins slot would
     * silently drop an earlier capture id when a second arrives while the
     * first is still being grabbed, leaving the PC waiting on it until timeout.
     */
    private val captureQueue = LinkedBlockingQueue<PendingCapture>(MAX_PENDING_CAPTURES)

    private var snapshotThread: Thread? = null
    private var actionThread: Thread? = null
    private var screenshotThread: Thread? = null

    @Volatile
    private var snapshotsEmitted = 0

    @Volatile
    private var identicalSkips = 0

    @Volatile
    private var oversizeSkips = 0

    @Volatile
    private var timeoutSkips = 0

    @Volatile
    private var eventsEmitted = 0

    @Volatile
    private var eventsMarked = 0

    @Volatile
    private var actionsOk = 0

    @Volatile
    private var actionsFailed = 0

    @Volatile
    private var screenshotsSent = 0

    @Volatile
    private var screenshotsDropped = 0

    @Volatile
    private var streamUnchangedSkips = 0

    @Volatile
    private var secureWindowSkips = 0

    private class PendingAction(val session: BridgeSession, val action: ActionMessage)

    private class PendingCapture(
        val session: BridgeSession,
        val captureId: String?,
        /** Acceptance time on the monotonic clock; the answer must beat the PC's capture timeout. */
        val enqueuedAt: Long,
    ) {
        /** First RetryLater for this capture on the monotonic clock; -1 until then. */
        var retryStartedAt = -1L
    }

    fun counters(): BridgeCounters = BridgeCounters(
        snapshotsEmitted = snapshotsEmitted,
        identicalSkips = identicalSkips,
        oversizeSkips = oversizeSkips,
        timeoutSkips = timeoutSkips,
        eventsEmitted = eventsEmitted,
        eventsMarked = eventsMarked,
        actionsOk = actionsOk,
        actionsFailed = actionsFailed,
        screenshotsSent = screenshotsSent,
        screenshotsDropped = screenshotsDropped,
        streamUnchangedSkips = streamUnchangedSkips,
        secureWindowSkips = secureWindowSkips,
    )

    fun notificationText(): String =
        BridgeNotificationPolicy.text(_state.value.controllingPeerName, listening = running)

    /**
     * The long notification body: what the bridge can do, the paired-and-allowed
     * rule, and the honest Android 15+ dataSync limit. Nothing prompts the user
     * when the platform stops the service, so the copy names the real restart
     * path (Clopsie Settings) instead of promising one.
     */
    fun notificationDetail(): String =
        BridgeNotificationPolicy.detail(_state.value.controllingPeerName)

    // ------------------------------------------------------------------
    // Setting and listener lifecycle
    // ------------------------------------------------------------------

    /**
     * The Settings toggle. Turning it off revokes immediately: the gate closes
     * and the UI state flips on the caller thread, while the session close and
     * listener stop (which join threads) run on the teardown worker so the main
     * thread never blocks. Turning it on only arms the gate; the foreground
     * service owns starting the listener (design section 3.1).
     */
    fun setSettingEnabled(value: Boolean) {
        if (value) {
            enabled = true
            refreshGateFlag()
            updateState { it.copy(enabled = true) }
            return
        }
        enabled = false
        refreshGateFlag()
        updateState {
            it.copy(
                enabled = false,
                listening = false,
                connectedPeerName = null,
                controllingPeerName = null,
                pendingControlRequest = null,
            )
        }
        // Closing sessions joins each sender (up to 3 s per session) and stopping
        // the listener closes sockets and joins workers: hand both to the
        // teardown worker so the main thread never blocks (issue #53, finding 1).
        teardownExecutor.execute {
            closeAllSessions(BridgeErrorCodes.PERMISSION_DENIED, "the Agent Bridge setting was turned off")
            stopListeningIfDisabled()
        }
    }

    @Synchronized
    fun startListening(port: Int = BridgeProtocol.DEFAULT_PORT): Boolean {
        if (running) return true
        enabled = true
        refreshGateFlag()
        val newServer = BridgeServer(
            trust = trust,
            sessionFactory = object : BridgeSessionFactory {
                override fun createSession(
                    input: InputStream,
                    output: OutputStream,
                    peer: PairedPeer,
                    control: BridgeSessionControl,
                ): BridgeSession = newSession(input, output, peer, control)
            },
            controlConsent = { fingerprint -> controlAllowed(fingerprint) },
            onControlDenied = { peer -> handleControlDenied(peer) },
            onListening = { boundPort ->
                updateState { it.copy(listening = true, port = boundPort, lastError = null) }
                onLog("Agent Bridge listening on port $boundPort")
            },
            onLog = onLog,
        )
        return try {
            newServer.start(port)
            server = newServer
            running = true
            startWorkers()
            updateState { it.copy(enabled = true, listening = true, lastError = null) }
            true
        } catch (error: Exception) {
            try {
                newServer.stop()
            } catch (_: Exception) {
                // ignore
            }
            updateState {
                it.copy(
                    listening = false,
                    lastError = "Could not start the Agent Bridge listener: " +
                        (error.message ?: error.javaClass.simpleName),
                )
            }
            false
        }
    }

    @Synchronized
    fun stopListening() {
        stopListeningLocked()
    }

    /**
     * The queued revocation's listener stop: a quick re-enable supersedes it,
     * so a toggle off/on never kills the listener the user just turned back on.
     * The check and the stop share the runtime monitor with [startListening].
     */
    @Synchronized
    private fun stopListeningIfDisabled() {
        if (enabled) return
        stopListeningLocked()
    }

    private fun stopListeningLocked() {
        running = false
        try {
            server?.stop()
        } catch (_: Exception) {
            // ignore
        }
        server = null
        stopWorkers()
        closeAllSessions(code = null, message = null)
        updateState {
            it.copy(listening = false, connectedPeerName = null, controllingPeerName = null)
        }
    }

    /** Full teardown for tests and process shutdown. */
    @Synchronized
    fun shutdown() {
        enabled = false
        refreshGateFlag()
        closeAllSessions(code = null, message = null)
        stopListening()
        sensor = null
        updateState {
            it.copy(
                enabled = false,
                listening = false,
                connectedPeerName = null,
                controllingPeerName = null,
                pendingControlRequest = null,
                sensorConnected = false,
            )
        }
    }

    /**
     * Link forgot a peer: stop its live bridge sessions and drop their queued
     * work before the sockets close (design section 8), so an action that was
     * waiting behind another one never runs for a revoked peer.
     */
    fun closePeerConnections(fingerprint: String) {
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        // A forgotten peer must not keep remote-control consent for a future pairing.
        val hadConsent = consent.isAllowed(normalized)
        if (hadConsent) {
            consent.setAllowed(normalized, false)
            appendAudit("consent_revoked", shortFingerprint(normalized), "ok", null)
        }
        updateState { state ->
            state.copy(
                pendingControlRequest = state.pendingControlRequest?.takeUnless { it.fingerprint == normalized },
            )
        }
        for (session in sessions.concurrentSnapshot()) {
            if (LinkCrypto.normalizeFingerprint(session.peer.fingerprint) != normalized) continue
            try {
                // running=false first: a dequeued action sees !isActive even
                // before the socket teardown reaches the read loop.
                session.revoke()
            } catch (_: Exception) {
                // Best effort; the queue cleanup and socket close still apply.
            }
        }
        dropInactiveQueuedWork()
        server?.closePeerConnections(fingerprint)
    }

    // ------------------------------------------------------------------
    // Per-peer remote-control consent and action audit (issue #60)
    // ------------------------------------------------------------------

    fun isControlAllowed(fingerprint: String): Boolean = controlAllowed(fingerprint)

    /** A session, subscription, action, or capture requires both the disclaimer and per-peer consent. */
    private fun controlAllowed(fingerprint: String): Boolean =
        disclaimer.isAcknowledged() && consent.isAllowed(fingerprint)

    /**
     * Settings entry for the misuse disclaimer. Default is not acknowledged;
     * a failed save leaves it not acknowledged.
     */
    fun acknowledgeDisclaimer(): Boolean {
        val ok = disclaimer.acknowledge()
        if (ok) {
            refreshGateFlag()
            markDirty(immediate = true)
        }
        return ok
    }

    /**
     * Withdrawing the misuse disclaimer closes live control sessions
     * immediately, matching consent revocation. Stored per-peer consent is
     * still gated by the disclaimer, so no session can start until it is
     * acknowledged again.
     */
    fun withdrawDisclaimer() {
        disclaimer.withdraw()
        refreshGateFlag()
        updateState { it.copy(pendingControlRequest = null) }
        closeAllSessions(
            BridgeErrorCodes.CONTROL_NOT_ALLOWED,
            "The Agent Bridge misuse disclaimer was withdrawn. Acknowledge it on the phone first.",
        )
    }

    /**
     * Settings / prompt entry: raise the on-phone dialog naming the paired peer
     * that owns [fingerprint]. Returns false when the fingerprint is not paired
     * or the misuse disclaimer is not acknowledged.
     */
    fun requestControlConsent(fingerprint: String): Boolean {
        if (!disclaimer.isAcknowledged()) return false
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        val peer = trust.pairedPeer(normalized) ?: return false
        updateState { it.copy(pendingControlRequest = BridgeControlRequest(peer.name, normalized)) }
        return true
    }

    /** Grant from the on-phone dialog: persists per fingerprint and clears the prompt. */
    fun grantControlConsent(fingerprint: String): Boolean {
        if (!disclaimer.isAcknowledged()) return false
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        val peer = trust.pairedPeer(normalized) ?: return false
        consent.setAllowed(normalized, true)
        updateState { state ->
            state.copy(
                pendingControlRequest = state.pendingControlRequest?.takeUnless { it.fingerprint == normalized },
            )
        }
        appendAudit("consent_granted", peer?.name ?: shortFingerprint(normalized), "ok", null)
        return true
    }

    /** Deny from the on-phone dialog: nothing is stored (still default off). */
    fun denyControlConsent(fingerprint: String) {
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        val peer = trust.pairedPeer(normalized)
        updateState { state ->
            state.copy(
                pendingControlRequest = state.pendingControlRequest?.takeUnless { it.fingerprint == normalized },
            )
        }
        appendAudit(
            "consent_denied",
            peer?.name ?: shortFingerprint(normalized),
            "denied",
            BridgeErrorCodes.CONTROL_NOT_ALLOWED,
        )
    }

    /** Revocation applies immediately: persisted off and live sessions closed with control_not_allowed. */
    fun revokeControlConsent(fingerprint: String) {
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        val peer = trust.pairedPeer(normalized)
        consent.setAllowed(normalized, false)
        updateState { state ->
            state.copy(
                pendingControlRequest = state.pendingControlRequest?.takeUnless { it.fingerprint == normalized },
            )
        }
        appendAudit(
            "consent_revoked",
            peer?.name ?: shortFingerprint(normalized),
            "ok",
            BridgeErrorCodes.CONTROL_NOT_ALLOWED,
        )
        closePeerSessionsWithError(
            normalized,
            BridgeErrorCodes.CONTROL_NOT_ALLOWED,
            "Remote control is not allowed for this PC. Allow it on the phone first.",
        )
    }

    /**
     * Notification Stop action: ends live sessions and turns per-peer control
     * consent off so the PC cannot reconnect without a fresh on-phone grant.
     */
    fun stopControl() {
        val allowed = consent.allowedFingerprints.value
        for (fingerprint in allowed) {
            val peer = trust.pairedPeer(fingerprint)
            consent.setAllowed(fingerprint, false)
            appendAudit(
                "control_stopped",
                peer?.name ?: shortFingerprint(fingerprint),
                "ok",
                BridgeErrorCodes.CONTROL_NOT_ALLOWED,
            )
        }
        updateState { it.copy(pendingControlRequest = null) }
        closeAllSessions(
            BridgeErrorCodes.CONTROL_NOT_ALLOWED,
            "Remote control was stopped on the phone. Allow it on the phone first.",
        )
    }

    /** Clears the bounded action audit from the Settings UI. */
    fun clearActionAudit() {
        try {
            audit.clear()
        } catch (_: Exception) {
            // The in-memory view still clears on the next append/clear.
        }
    }

    private fun handleControlDenied(peer: PairedPeer) {
        val normalized = LinkCrypto.normalizeFingerprint(peer.fingerprint)
        appendAudit("control_denied", peer.name, "denied", BridgeErrorCodes.CONTROL_NOT_ALLOWED)
        // A peer that already has consent was refused for the missing
        // disclaimer, not for consent: do not ask the user to grant consent
        // before the disclaimer is acknowledged.
        if (consent.isAllowed(normalized)) return
        updateState { state ->
            if (state.pendingControlRequest != null) {
                state
            } else {
                state.copy(pendingControlRequest = BridgeControlRequest(peer.name, normalized))
            }
        }
    }

    private fun closePeerSessionsWithError(fingerprint: String, code: String, message: String) {
        for (session in sessions.concurrentSnapshot()) {
            if (LinkCrypto.normalizeFingerprint(session.peer.fingerprint) != fingerprint) continue
            try {
                session.revokeWithError(code, message)
            } catch (_: Exception) {
                // Best effort; the socket close and queue cleanup still apply.
            }
        }
        dropInactiveQueuedWork()
        server?.closePeerConnections(fingerprint)
    }

    private fun appendAudit(action: String, peer: String, result: String, code: String?) {
        try {
            audit.append(BridgeAuditEntry(clock(), action, peer, result, code))
        } catch (_: Exception) {
            // Auditing must never break control or teardown.
        }
    }

    private fun shortFingerprint(fingerprint: String): String = fingerprint.take(12)

    private fun refreshControllingState() {
        val active = sessions.concurrentSnapshot().map { it.peer.name }.distinct().firstOrNull()
        updateState { state ->
            if (state.controllingPeerName == active) state else state.copy(controllingPeerName = active)
        }
    }

    /** Drops queued actions and captures whose session is no longer active. */
    private fun dropInactiveQueuedWork() {
        actionQueue.removeIf { !it.session.isActive }
        captureQueue.removeIf { !it.session.isActive }
    }

    private fun newSession(
        input: InputStream,
        output: OutputStream,
        peer: PairedPeer,
        control: BridgeSessionControl,
    ): BridgeSession {
        // Defense in depth: consent could have been revoked (or the disclaimer
        // withdrawn) between the server's check and session creation; the
        // server closes the socket on this throw.
        if (!controlAllowed(peer.fingerprint)) {
            throw BridgeServerException("remote control is not allowed")
        }
        val identity = trust.localIdentity()
        val device = BridgeDevice(
            id = identity?.deviceId ?: "unknown",
            name = identity?.deviceName ?: "Clopsie device",
            platform = "android",
            version = LocalLinkIdentity.APP_VERSION,
        )
        val session = BridgeSession(input, output, peer, device, advertisedCapabilities(), this, control, clock)
        sessions.add(session)
        refreshControllingState()
        return session
    }

    /**
     * Duplex hello capabilities: the base set minus `screenshot` below API 30
     * (takeScreenshot is unavailable there and `capture` then answers
     * `unavailable`), plus the v1.1 actions and receive-gated fields the phone
     * implements (design sections 1.3 and 5).
     */
    private fun advertisedCapabilities(): List<String> {
        val frameSupported = sensor?.frameSource?.supported == true
        val capabilities = BridgeProtocol.BASE_CAPABILITIES
            .filterNot { it == "screenshot" && !frameSupported }
            .toMutableList()
        capabilities += "scroll"
        capabilities += "focus"
        capabilities += "capture-id"
        capabilities += "node-package"
        capabilities += "snapshot-truncated"
        capabilities += "action-error-code"
        val sensorCapabilities = sensor?.capabilities ?: emptySet()
        for (capability in sensorCapabilities) {
            if (capability in BridgeProtocol.V1_2_CAPABILITIES && capability !in capabilities) {
                capabilities += capability
            }
        }
        return capabilities
    }

    // ------------------------------------------------------------------
    // Accessibility sensor registration and gating
    // ------------------------------------------------------------------

    @Synchronized
    fun onSensorConnected(newSensor: BridgeSensor) {
        sensor = newSensor
        sensorDegraded = false
        refreshGateFlag()
        updateState { it.copy(sensorConnected = true, sensorDegraded = false) }
        if (enabled) {
            // The sensor arrived: build once so a subscribed session sees the screen.
            markDirty(immediate = true)
        }
    }

    fun onSensorDisconnected() {
        synchronized(this) {
            sensor = null
            refreshGateFlag()
            updateState { it.copy(sensorConnected = false, sensorDegraded = false) }
        }
        // Losing the accessibility service stops streaming and actions immediately;
        // an active session receives error permission_denied and is closed. This
        // runs on the accessibility service's main thread, so the close that joins
        // senders goes to the teardown worker (issue #53, finding 1).
        teardownExecutor.execute {
            closeAllSessions(BridgeErrorCodes.PERMISSION_DENIED, "the Clopsie accessibility service is no longer enabled")
        }
    }

    /** onInterrupt: mark degraded (no builds, actions fail) until onServiceConnected runs again. */
    fun onSensorInterrupted() {
        synchronized(this) {
            sensorDegraded = true
            refreshGateFlag()
            updateState { it.copy(sensorDegraded = true) }
        }
    }

    private fun refreshGateFlag() {
        isBridgeConsumerActive = enabled && sensor != null && !sensorDegraded && disclaimer.isAcknowledged()
    }

    /**
     * Called from the accessibility callback thread: primitives only, no window
     * traversal, no socket I/O, no JSON. The cheap volatile gate answers before
     * any work, preserving the issue #33 invariant.
     */
    fun onBridgeEvent(windowTitle: String?) {
        if (!isBridgeConsumerActive) return
        if (windowTitle != null) lastWindowTitle = windowTitle
        eventsMarked++
        markDirty(immediate = false)
    }

    private fun markDirty(immediate: Boolean) {
        val now = clock()
        synchronized(coalescer) { coalescer.markDirty(now) }
        if (immediate) immediateRebuild = true
    }

    // ------------------------------------------------------------------
    // BridgeSessionHost
    // ------------------------------------------------------------------

    override fun onSessionSubscribeRequest(session: BridgeSession, subscribe: SubscribeMessage): Boolean {
        if (!controlAllowed(session.peer.fingerprint)) return false
        synchronized(this) {
            val current = subscribedSession
            if (current != null && current !== session) return false
            subscribedSession = session
            return true
        }
    }

    override fun onSessionSubscribed(session: BridgeSession, subscribe: SubscribeMessage) {
        lastSnapshotPackage = null
        lastWindowTitle = null
        lastStreamSlotAt = 0L
        lastStreamFingerprint = 0L
        lastStreamFingerprintValid = false
        updateState { it.copy(connectedPeerName = session.peer.name) }
        markDirty(immediate = true)
    }

    override fun onSessionClosed(session: BridgeSession) {
        sessions.remove(session)
        val wasSubscribed = synchronized(this) {
            if (subscribedSession === session) {
                subscribedSession = null
                true
            } else {
                false
            }
        }
        if (wasSubscribed) {
            lastStreamSlotAt = 0L
            lastStreamFingerprint = 0L
            lastStreamFingerprintValid = false
            updateState { it.copy(connectedPeerName = null) }
        }
        refreshControllingState()
        dropInactiveQueuedWork()
    }

    override fun onSessionAction(session: BridgeSession, action: ActionMessage): Boolean {
        if (!session.isActive || !controlAllowed(session.peer.fingerprint)) return false
        return actionQueue.offer(PendingAction(session, action))
    }

    override fun onSessionActionRefused(session: BridgeSession, action: ActionMessage, code: String, reason: String) {
        // Only the closed action name and code are recorded: never typed text.
        appendAudit(action.action, session.peer.name, "denied", code)
    }

    override fun onSessionCapture(session: BridgeSession, captureId: String?) {
        if (!session.isActive || !controlAllowed(session.peer.fingerprint)) return
        // Captures queue in arrival order: a second request never overwrites an
        // earlier one, so every id gets its own answer (screenshot or error).
        val pending = PendingCapture(session, captureId, monotonicClock())
        if (!captureQueue.offer(pending)) {
            session.answerCaptureFailure(captureId, BridgeErrorCodes.BUSY, "the capture queue is full")
        }
    }

    override fun onSessionError(session: BridgeSession, code: String, message: String) {
        onLog("Agent Bridge session error $code")
    }

    private fun closeAllSessions(code: String?, message: String?) {
        for (session in sessions.concurrentSnapshot()) {
            try {
                if (code != null && message != null) {
                    // Stop queued work before the final error frame leaves.
                    session.revokeWithError(code, message)
                } else {
                    session.shutdown()
                }
            } catch (_: Exception) {
                // ignore
            }
        }
        sessions.clear()
        dropInactiveQueuedWork()
        refreshControllingState()
    }

    // ------------------------------------------------------------------
    // Workers: one snapshot, one action, one screenshot (design section 3.2)
    // ------------------------------------------------------------------

    private fun startWorkers() {
        if (workersRunning) return
        workersRunning = true
        val generation = workerGeneration.incrementAndGet()
        // kotlin.concurrent.thread returns an already-started thread.
        snapshotThread = thread(name = "clopsie-bridge-snapshot", isDaemon = true) {
            runWorkerLoop(generation) { pumpSnapshot() }
        }
        actionThread = thread(name = "clopsie-bridge-action", isDaemon = true) {
            runActionWorker(generation)
        }
        screenshotThread = thread(name = "clopsie-bridge-shot", isDaemon = true) {
            runWorkerLoop(generation) { pumpScreenshots() }
        }
    }

    private fun stopWorkers() {
        if (!workersRunning) return
        workersRunning = false
        // Invalidate the running workers before the next start can set
        // workersRunning true again: a worker that resumes from a blocked read
        // sees the stale generation and exits instead of pumping twice.
        workerGeneration.incrementAndGet()
        for (worker in listOf(snapshotThread, actionThread, screenshotThread)) {
            try {
                worker?.interrupt()
            } catch (_: Exception) {
                // ignore
            }
        }
        snapshotThread = null
        actionThread = null
        screenshotThread = null
        actionQueue.clear()
    }

    private fun runWorkerLoop(generation: Int, body: () -> Unit) {
        while (isCurrentWorker(generation)) {
            try {
                Thread.sleep(WORKER_TICK_MS)
                body()
            } catch (_: InterruptedException) {
                break
            } catch (_: Exception) {
                // Keep the worker alive; failures are counted, never fatal.
            }
        }
    }

    private fun runActionWorker(generation: Int) {
        while (isCurrentWorker(generation)) {
            try {
                val pending = actionQueue.poll(1L, TimeUnit.SECONDS) ?: continue
                executeAction(pending)
            } catch (_: InterruptedException) {
                break
            } catch (_: Exception) {
                // Keep the worker alive.
            }
        }
    }

    private fun isCurrentWorker(generation: Int): Boolean =
        workersRunning && workerGeneration.get() == generation

    /**
     * One snapshot pass: coalesced dirtiness, build-time backpressure, the
     * oversize rebuild guard (the #44 deferral: rebuild and resend a smaller
     * tree rather than sending an oversize frame), and package-change window
     * events. Tests drive this directly.
     */
    fun pumpSnapshot() {
        if (!enabled || sensorDegraded || !disclaimer.isAcknowledged()) return
        val currentSensor = sensor ?: return
        val session = subscribedSession ?: return
        val now = clock()
        val immediate = immediateRebuild
        val shouldBuild = synchronized(coalescer) {
            coalescer.hasPending && coalescer.shouldBuild(now, session.hasOutboundRoom())
        }
        if (!immediate && !shouldBuild) return
        if (!session.hasOutboundRoom()) return

        val ownPackage = currentSensor.ownPackage
        val built = buildTree(currentSensor.windowSource, ownPackage)
        if (built == null) {
            // A build that could not complete is skipped and replaced by the next build.
            synchronized(coalescer) { coalescer.onBuilt(now) }
            immediateRebuild = false
            timeoutSkips++
            return
        }
        var tree: SnapshotTree = built
        var outcome = session.publishTree(tree, now)
        var attempt = 0
        while (outcome == BridgePublishOutcome.OVERSIZE && attempt < MAX_OVERSIZE_ATTEMPTS) {
            attempt++
            val smaller = rebuildSmaller(currentSensor.windowSource, tree, attempt, ownPackage) ?: break
            tree = smaller
            outcome = session.publishTree(tree, now)
        }
        when (outcome) {
            BridgePublishOutcome.EMITTED -> {
                snapshotsEmitted++
                maybePublishWindowEvent(session, tree, now)
            }
            BridgePublishOutcome.IDENTICAL -> identicalSkips++
            BridgePublishOutcome.OVERSIZE -> {
                // Still oversize after every rebuild: skip this snapshot; the next
                // dirty build replaces it (design section 2.2 rule 6).
                oversizeSkips++
            }
            else -> Unit
        }
        if (outcome == BridgePublishOutcome.EMITTED ||
            outcome == BridgePublishOutcome.IDENTICAL ||
            outcome == BridgePublishOutcome.OVERSIZE
        ) {
            synchronized(coalescer) { coalescer.onBuilt(now) }
            immediateRebuild = false
        }
    }

    private fun buildTree(source: BridgeWindowSource, ownPackage: String): SnapshotTree? {
        val read = try {
            source.readWindows(SNAPSHOT_READ_BUDGET_MS)
        } catch (_: Exception) {
            null
        }
        val windows = when (read) {
            is BridgeWindowRead.Ok -> read.windows
            else -> return null // TimedOut / Unavailable: skip this build, keep the next dirty
        }
        return try {
            SnapshotBuilder.build(
                windows,
                source.screen(),
                SnapshotOptions(ownPackage = ownPackage, lockedSecure = source.isKeyguardLockedSecure()),
            )
        } catch (_: Exception) {
            null
        }
    }

    /**
     * The oversize rebuild guard: first without any text (both `text` and
     * `label`, because for most nodes the label is derived from the same node
     * text and clearing only `text` leaves the payload at full size), then with
     * a lower node cap so whole subtrees drop (prefix-closed) and `truncated`
     * reports it.
     */
    private fun rebuildSmaller(
        source: BridgeWindowSource,
        previous: SnapshotTree,
        attempt: Int,
        ownPackage: String,
    ): SnapshotTree? {
        if (attempt == 1) {
            return previous.copy(nodes = previous.nodes.map { it.copy(label = null, text = null) })
        }
        val read = try {
            source.readWindows(SNAPSHOT_READ_BUDGET_MS)
        } catch (_: Exception) {
            return null
        }
        val windows = (read as? BridgeWindowRead.Ok)?.windows ?: return null
        val screen = try {
            source.screen()
        } catch (_: Exception) {
            return null
        }
        val cap = (BridgeProtocol.PHONE_MAX_NODES ushr (attempt - 1)).coerceAtLeast(MIN_REBUILD_NODE_CAP)
        return try {
            SnapshotBuilder.build(
                windows,
                screen,
                SnapshotOptions(
                    ownPackage = ownPackage,
                    nodeCap = cap,
                    lockedSecure = source.isKeyguardLockedSecure(),
                ),
            )
        } catch (_: Exception) {
            null
        }
    }

    private fun maybePublishWindowEvent(session: BridgeSession, tree: SnapshotTree, now: Long) {
        val packageName = tree.packageName
        val previousPackage = lastSnapshotPackage
        lastSnapshotPackage = packageName
        if (previousPackage == packageName) return // phase 2 emits window events on package change
        val title = SnapshotBuilder.sanitize(lastWindowTitle, MAX_WINDOW_TITLE_CHARS) ?: packageName
        if (session.publishWindowEvent(packageName, title, now)) {
            eventsEmitted++
        }
    }

    private fun executeAction(pending: PendingAction) {
        val session = pending.session
        if (!session.isActive) {
            // The peer was forgotten or the session closed while this action
            // waited: never drive the phone for a revoked peer, and there is no
            // live socket to deliver a result to.
            appendAudit(pending.action.action, session.peer.name, "failed", "session_closed")
            actionsFailed++
            return
        }
        val currentSensor = sensor
        if (!enabled || currentSensor == null || sensorDegraded) {
            // Revocation is immediate: the action fails with the accessibility
            // permission state instead of queueing behind a dead sensor. The
            // contract code enum has no permission_denied; `failed` carries it
            // in the human-readable error.
            appendAudit(pending.action.action, session.peer.name, "failed", BridgeActionCodes.FAILED)
            session.deliverActionResult(
                pending.action.id,
                false,
                "the Clopsie accessibility service is interrupted or disconnected",
                BridgeActionCodes.FAILED,
                null,
            )
            actionsFailed++
            return
        }
        val started = clock()
        val outcome = try {
            val engine = BridgeActionEngine(
                currentSensor.windowSource,
                ownPackage = currentSensor.ownPackage,
                sensitivePackages = BridgeActionEngine.SENSITIVE_PACKAGES,
                appLauncher = currentSensor.appLauncher,
            )
            engine.execute(pending.action, session)
        } catch (error: Exception) {
            BridgeActionOutcome(false, error.message ?: error.javaClass.simpleName, BridgeActionCodes.FAILED)
        }
        val elapsed = (clock() - started).coerceAtLeast(0L)
        // Audit only the closed action name, peer, result and code: never
        // pending.action.text, node labels, or password values.
        appendAudit(
            pending.action.action,
            session.peer.name,
            if (outcome.ok) "ok" else "failed",
            outcome.code,
        )
        session.deliverActionResult(pending.action.id, outcome.ok, outcome.error, outcome.code, elapsed)
        if (outcome.ok) {
            actionsOk++
            // The result goes out first; then an immediate (non-coalesced) rebuild so
            // the PC settle sees the change as early as the tree allows (design 2.4).
            markDirty(immediate = true)
        } else {
            actionsFailed++
        }
    }

    /** One screenshot pass: queued captures first, then fps-clamped change streaming. */
    fun pumpScreenshots() {
        if (!enabled || sensorDegraded || !disclaimer.isAcknowledged()) {
            drainCaptures(BridgeErrorCodes.UNAVAILABLE, "the accessibility service is interrupted or disconnected")
            return
        }
        val currentSensor = sensor ?: run {
            drainCaptures(BridgeErrorCodes.UNAVAILABLE, "the accessibility service is disconnected")
            return
        }
        val frameSource = currentSensor.frameSource
        // The capture stays queued until it is answered: a platform throttle
        // (RetryLater) must never turn into a failed capture.
        val capture = captureQueue.peek()
        if (capture != null) {
            if (!capture.session.isActive) {
                captureQueue.remove(capture)
                return
            }
            if (!frameSource.supported) {
                captureQueue.remove(capture)
                capture.session.answerCaptureFailure(
                    capture.captureId,
                    BridgeErrorCodes.UNAVAILABLE,
                    "screenshots require Android 11 or newer",
                )
                return
            }
            // An answer past the PC's capture timeout is worse than none: the waiter
            // is gone, and the PC treats an unknown capture id as capture_id_mismatch,
            // which closes the bridge. Answer busy with the id instead of grabbing.
            if (isCaptureAnswerStale(capture)) {
                captureQueue.remove(capture)
                answerCaptureStale(capture)
                return
            }
            val grab = grabFrame(frameSource)
            if (grab == BridgeGrabResult.RetryLater) {
                // A persistent platform throttle must not block the capture queue
                // (and the stream behind it) forever: bound the retry per capture,
                // then answer the correlated id and move on. Stream grabs keep
                // retrying on later passes.
                val now = monotonicClock()
                if (capture.retryStartedAt < 0L) {
                    capture.retryStartedAt = now
                    return
                }
                if (now - capture.retryStartedAt < CAPTURE_RETRY_DEADLINE_MS) return
                captureQueue.remove(capture)
                capture.session.answerCaptureFailure(
                    capture.captureId,
                    BridgeErrorCodes.BUSY,
                    "no screenshot slot became available within $CAPTURE_RETRY_DEADLINE_MS ms",
                )
                return
            }
            captureQueue.remove(capture)
            fulfilCapture(capture, frameSource, grab)
            return
        }
        if (!frameSource.supported) return
        val session = subscribedSession ?: return
        val subscribe = session.subscribeMessageOrNull ?: return
        if (!subscribe.includeScreenshots) return
        // The fps slot uses the monotonic clock for the same reason the grab spacing
        // does: a backward NTP correction must not stall streaming until the wall
        // clock catches up. Frame timestamps on the wire stay wall clock.
        val now = monotonicClock()
        val fps = BridgeScreenshotLadder.effectiveStreamFps(subscribe.maxFps)
        val minIntervalMs = 1000L / fps.coerceAtLeast(1)
        if (lastStreamSlotAt != 0L && now - lastStreamSlotAt < minIntervalMs) return
        // The fps slot is time-based, not event-gated: video, games, canvas and
        // WebView animation change pixels without any accessibility event.
        lastStreamSlotAt = now
        val grab = grabFrame(frameSource)
        when (grab) {
            is BridgeGrabResult.Success -> {
                if (captureQueue.isNotEmpty()) {
                    // A capture arrived while this expendable stream frame was
                    // grabbed: release it and let the capture use the next allowed
                    // grab instead of spending the shared interval on a frame the
                    // PC does not need.
                    releaseHandle(frameSource, grab.handle)
                    return
                }
                val encoded = encodeGrab(grab, frameSource)
                if (encoded == null) {
                    screenshotsDropped++
                    return
                }
                // Change detection on the encoded frame: unchanged frames are
                // grabbed at the fps slot but never resent, so a static screen
                // does not spam duplicates while animation still flows.
                val fingerprint = FrameFingerprint.of(encoded.bytes)
                if (lastStreamFingerprintValid && fingerprint == lastStreamFingerprint) {
                    streamUnchangedSkips++
                    return
                }
                // Record the fingerprint only when the frame was accepted: a
                // dropped frame must not suppress the next identical one forever.
                if (session.offerScreenshot(encoded.bytes, encoded.width, encoded.height, null)) {
                    lastStreamFingerprint = fingerprint
                    lastStreamFingerprintValid = true
                    screenshotsSent++
                } else {
                    screenshotsDropped++
                }
            }
            is BridgeGrabResult.SecureWindow -> secureWindowSkips++
            is BridgeGrabResult.Unavailable -> screenshotsDropped++
            BridgeGrabResult.RetryLater -> Unit
        }
    }

    /** Answers every queued capture when the sensor cannot serve them, then clears the queue. */
    private fun drainCaptures(code: String, message: String) {
        while (true) {
            val capture = captureQueue.poll() ?: return
            if (!capture.session.isActive) continue
            capture.session.answerCaptureFailure(capture.captureId, code, message)
        }
    }

    /**
     * The one place the platform frame source is grabbed, shared by captures and
     * the stream. `takeScreenshot` allows one request at a time, so grabs are
     * spaced by [MIN_GRAB_INTERVAL_MS]; a request inside the window is retried on
     * a later pass instead of failing.
     */
    private fun grabFrame(frameSource: BridgeFrameSource): BridgeGrabResult {
        val now = monotonicClock()
        if (hasGrabbed && now - lastGrabAt < minGrabIntervalMs) return BridgeGrabResult.RetryLater
        val result = try {
            frameSource.grab()
        } catch (_: Exception) {
            BridgeGrabResult.Unavailable("the frame source failed")
        }
        // Stamp after the platform call: the platform measures its interval from
        // the completed request, so the next grab keeps the full spacing.
        lastGrabAt = monotonicClock()
        hasGrabbed = true
        return result
    }

    private fun releaseHandle(frameSource: BridgeFrameSource, handle: Any?) {
        try {
            frameSource.release(handle)
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun fulfilCapture(capture: PendingCapture, frameSource: BridgeFrameSource, grab: BridgeGrabResult) {
        when (grab) {
            is BridgeGrabResult.Success -> {
                val encoded = encodeGrab(grab, frameSource)
                // Encoding counts against the answer budget: a slow JPEG on a loaded
                // phone must not turn a question into a stale frame whose PC waiter is
                // already gone.
                if (isCaptureAnswerStale(capture)) {
                    answerCaptureStale(capture)
                    return
                }
                if (encoded != null) {
                    val accepted = capture.session.offerScreenshot(
                        encoded.bytes,
                        encoded.width,
                        encoded.height,
                        capture.captureId,
                    )
                    if (accepted) {
                        screenshotsSent++
                    } else {
                        screenshotsDropped++
                        capture.session.answerCaptureFailure(
                            capture.captureId,
                            BridgeErrorCodes.BUSY,
                            "the screenshot answer queue is full",
                        )
                    }
                } else {
                    screenshotsDropped++
                    capture.session.answerCaptureFailure(
                        capture.captureId,
                        BridgeErrorCodes.UNAVAILABLE,
                        "the screenshot could not be encoded within the frame limit",
                    )
                }
            }
            is BridgeGrabResult.SecureWindow -> {
                secureWindowSkips++
                capture.session.answerCaptureFailure(
                    capture.captureId,
                    BridgeErrorCodes.SECURE_WINDOW,
                    "the current window blocks screenshots",
                )
            }
            is BridgeGrabResult.Unavailable -> {
                capture.session.answerCaptureFailure(capture.captureId, BridgeErrorCodes.UNAVAILABLE, grab.message)
            }
            BridgeGrabResult.RetryLater -> Unit
        }
    }

    /**
     * Age of the capture on the monotonic clock. Wall-clock jumps must never make
     * a fresh capture look stale or a stale one look fresh.
     */
    private fun captureAgeMs(capture: PendingCapture): Long =
        (monotonicClock() - capture.enqueuedAt).coerceAtLeast(0L)

    /**
     * True when the answer would reach the PC after its capture timeout. The PC's
     * waiter is gone by then, and an unknown capture id is fatal there
     * (`capture_id_mismatch` closes the bridge), so the frame must not be sent.
     */
    private fun isCaptureAnswerStale(capture: PendingCapture): Boolean =
        captureAgeMs(capture) >= CAPTURE_ANSWER_MAX_AGE_MS

    /** Refuses one capture as too old, keeping the id so the PC can match it. */
    private fun answerCaptureStale(capture: PendingCapture) {
        capture.session.answerCaptureFailure(
            capture.captureId,
            BridgeErrorCodes.BUSY,
            "the answer would arrive ${captureAgeMs(capture)} ms after the capture, " +
                "past the $CAPTURE_ANSWER_MAX_AGE_MS ms bound",
        )
    }

    private fun encodeGrab(grab: BridgeGrabResult.Success, frameSource: BridgeFrameSource): EncodedJpeg? {
        val encoded = try {
            jpegEncoder?.let { BridgeJpegLadder(it).encode(grab) }
        } catch (_: Exception) {
            null
        }
        releaseHandle(frameSource, grab.handle)
        return encoded
    }

    private fun updateState(transform: (BridgeUiState) -> BridgeUiState) {
        synchronized(stateLock) {
            _state.value = transform(_state.value)
        }
    }

    companion object {
        private const val WORKER_TICK_MS = 20L
        private const val SNAPSHOT_READ_BUDGET_MS = 1_000L
        private const val MAX_OVERSIZE_ATTEMPTS = 5
        private const val MIN_REBUILD_NODE_CAP = 64
        private const val MAX_WINDOW_TITLE_CHARS = 256
        private const val MAX_PENDING_ACTIONS = 8
        private const val MAX_PENDING_CAPTURES = 8

        /**
         * Minimum spacing between platform screenshot grabs. Android's
         * takeScreenshot refuses a request that comes too soon after the last
         * one (ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT, floor 333 ms); 400 ms
         * keeps a margin above the floor instead of the old 17 ms. Shared by
         * captures and the stream, measured on the monotonic clock.
         */
        private const val MIN_GRAB_INTERVAL_MS = 400L

        /**
         * Per-capture retry budget for a persistently throttled platform grab.
         * After this the capture is answered busy and the queue advances;
         * stream grabs keep retrying because nothing is waiting on them.
         */
        private const val CAPTURE_RETRY_DEADLINE_MS = 2_000L

        /**
         * How long a capture answer stays useful. The PC gives a capture 5 s; after
         * this bound the waiter is gone and an unknown capture id is fatal there
         * (`capture_id_mismatch` closes the bridge), so the answer is refused busy
         * instead. One second of margin absorbs the answer's own enqueue path.
         */
        private const val CAPTURE_ANSWER_MAX_AGE_MS = 4_000L

        /** One daemon worker serializes teardown so revocations never overlap. */
        private val TEARDOWN_EXECUTOR: Executor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "clopsie-bridge-teardown").apply { isDaemon = true }
        }
    }
}