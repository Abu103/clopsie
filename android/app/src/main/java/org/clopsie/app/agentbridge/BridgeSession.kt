package org.clopsie.app.agentbridge

import java.io.InputStream
import java.io.OutputStream
import java.util.Base64
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.link.PairedPeer
import kotlin.concurrent.thread

/**
 * One Agent Bridge protocol session over an established, pair-checked TLS
 * connection, following `docs/design/agent-bridge-android.md` sections 1 and 3.
 *
 * Transport-agnostic on purpose: the server passes SSL socket streams, loopback
 * tests pass in-memory pipes, so the whole protocol loop (hello negotiation,
 * subscribe including repeats, ping watchdog, sequenced outbound FIFO, screenshot
 * slot, action enqueue, refusal codes) is unit-testable on the JVM. TLS itself is
 * covered by the device proof, matching the phase 1 test plan.
 *
 * Threading: one read thread decodes and validates frames and only enqueues;
 * one send thread is the single socket writer and owns seq allocation and the
 * outbound FIFO under [lock], so wire order equals seq order equals diff-base
 * order. Sequence numbers are per connection, start at 1, and are shared across
 * snapshot/event/screenshot.
 */

/** Runtime-side callbacks a session needs; [BridgeRuntime] implements it. */
interface BridgeSessionHost {
    /**
     * Claim the single subscription slot. False means another session already
     * holds it: the caller answers `error busy` and closes that socket.
     */
    fun onSessionSubscribeRequest(session: BridgeSession, subscribe: SubscribeMessage): Boolean

    fun onSessionSubscribed(session: BridgeSession, subscribe: SubscribeMessage)
    fun onSessionClosed(session: BridgeSession)

    /** Enqueue for the app-wide action worker; false means the queue is full (answer busy). */
    fun onSessionAction(session: BridgeSession, action: ActionMessage): Boolean

    /** One action refused before the runtime queue; counts/logs only, never typed text. */
    fun onSessionActionRefused(session: BridgeSession, action: ActionMessage, code: String, reason: String) {}

    /** Queue one on-demand capture request (latest wins); the capture worker fulfils it. */
    fun onSessionCapture(session: BridgeSession, captureId: String?)

    /** Counts and logs only; never carries frame content. */
    fun onSessionError(session: BridgeSession, code: String, message: String)
}

/** Socket-level control passed by the server; stream-only loopback tests pass null. */
interface BridgeSessionControl {
    fun setReadTimeout(timeoutMs: Int)
    fun close()
}

/** Recoverable error frame codes (design section 1.1); distinct from action.result codes. */
object BridgeErrorCodes {
    const val UNPAIRED = "unpaired"
    const val PERMISSION_DENIED = "permission_denied"
    const val CONTROL_NOT_ALLOWED = "control_not_allowed"
    const val BUSY = "busy"
    const val SECURE_WINDOW = "secure_window"
    const val UNAVAILABLE = "unavailable"
    const val PROTOCOL_ERROR = "protocol_error"
    const val DEVICE_MISMATCH = "device_mismatch"
}

enum class BridgePublishOutcome {
    /** The snapshot or diff was enqueued. */
    EMITTED,

    /** The tree is identical to the last emitted one: nothing sent, no seq spent. */
    IDENTICAL,

    /** The encoded frame would exceed the limit: the worker must rebuild smaller. */
    OVERSIZE,

    /** The outbound queue has no room: build-time backpressure, nothing was built away. */
    NO_ROOM,
    NOT_SUBSCRIBED,
    CLOSED,
}

class BridgeSession(
    private val input: InputStream,
    private val output: OutputStream,
    val peer: PairedPeer,
    private val localDevice: BridgeDevice,
    private val advertisedCapabilities: List<String>,
    private val host: BridgeSessionHost,
    private val control: BridgeSessionControl? = null,
    private val clock: () -> Long = System::currentTimeMillis,
) : BridgeRefResolver {
    private val advertised: Set<String> = advertisedCapabilities.toSet()
    private val lock = Any()
    private val fifo = ArrayBlockingQueue<JsonValue.Obj>(OUTBOUND_QUEUE_CAPACITY)

    /**
     * Wakes the sender when the FIFO or the screenshot slot gains work, so a
     * slotted frame leaves immediately instead of waiting out a poll timeout.
     * Only a hint: the sender re-checks both under [lock], so a lost permit
     * costs one bounded wait, never a dropped frame.
     */
    private val senderWake = Semaphore(0)
    private val seqCounter = AtomicLong(0)
    private val allocator = RefAllocator()
    private val differ = SnapshotDiffer()
    private val peerCapabilities = AtomicReference<Set<String>>(emptySet())
    private val subscribeMessage = AtomicReference<SubscribeMessage?>()
    private val screenshotSlot = AtomicReference<ScreenshotSlot?>()

    /**
     * Correlated capture answers waiting for the sender, in arrival order.
     * Separate from the latest-wins stream slot: a second capture answer must
     * never replace an earlier one the PC is still waiting on.
     */
    private val captureAnswers = ArrayBlockingQueue<ScreenshotSlot>(MAX_PENDING_CAPTURE_ANSWERS)
    private val running = AtomicBoolean(false)
    private val closed = AtomicBoolean(false)
    private val captureLimiter = IntervalRateLimiter(ON_DEMAND_CAPTURE_MIN_INTERVAL_MS)

    @Volatile
    private var subscribed = false

    @Volatile
    private var lastPingAt = 0L

    @Volatile
    private var pingDeadline = 0L

    @Volatile
    private var lastSubscribeAt = 0L

    @Volatile
    private var lastActionAt = 0L

    /** Latest-wins screenshot replacements, incremented from the sender and the offer path. */
    private val droppedScreenshotsCounter = AtomicInteger()

    val droppedScreenshots: Int get() = droppedScreenshotsCounter.get()

    @Volatile
    var droppedEvents = 0
        private set

    private var readThread: Thread? = null
    private var sendThread: Thread? = null

    private class ScreenshotSlot(val bytes: ByteArray, val width: Int, val height: Int, val captureId: String?)

    val subscribeMessageOrNull: SubscribeMessage? get() = subscribeMessage.get()

    /** True until the session starts closing; queued work checks this before running. */
    val isActive: Boolean get() = running.get() && !closed.get()

    /** True while the outbound queue has room for the next sequenced frame (build-time backpressure). */
    fun hasOutboundRoom(): Boolean = fifo.size < OUTBOUND_BUILD_LIMIT

    // ------------------------------------------------------------------
    // Lifecycle
    // ------------------------------------------------------------------

    fun start() {
        if (!running.compareAndSet(false, true)) return
        control?.setReadTimeout(HANDSHAKE_READ_TIMEOUT_MS)
        // The phone hello goes out right after the server's TLS pair check passed;
        // the PC hello is required as the first inbound frame.
        enqueueControl(HelloMessage(BridgeProtocol.VERSION, localDevice, advertisedCapabilities))
        val index = THREAD_COUNTER.incrementAndGet()
        // kotlin.concurrent.thread returns an already-started thread.
        readThread = thread(name = "clopsie-bridge-read-$index", isDaemon = true) { runReadLoop() }
        sendThread = thread(name = "clopsie-bridge-send-$index", isDaemon = true) { runSendLoop() }
    }

    /** Close without an error frame: the listener is stopping or the peer was revoked silently. */
    fun shutdown() {
        closeSession()
    }

    /**
     * Revocation (the pairing was forgotten): refuse all further work immediately
     * without waiting on the writer; the caller closes the transport next. Queued
     * actions for this session are dropped by the runtime instead of executing.
     */
    fun revoke() {
        running.set(false)
    }

    /**
     * Revocation with a final error frame (remote-control consent revoked or
     * stopped): stop queued work first so no waiting action executes, answer
     * [code] so the PC knows why, then close and flush the frame.
     */
    fun revokeWithError(code: String, message: String) {
        running.set(false)
        val encoded = encodeMessage(ErrorMessage(code, message))
        try {
            if (fifo.offer(encoded, CONTROL_ENQUEUE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) wakeSender()
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        closeSession()
    }

    private fun closeSession() {
        if (!closed.compareAndSet(false, true)) return
        running.set(false)
        subscribeMessage.set(null)
        // Capture answers are not control frames: once the session closes there
        // is no sender left to deliver them, so release their buffers now.
        captureAnswers.clear()
        // The send loop flushes everything already queued (a final error or
        // action.result) before it exits. Wait for it, bounded, so the frames go
        // out before the socket closes instead of racing a sleep.
        val sender = sendThread
        if (sender != null && sender !== Thread.currentThread()) {
            sender.interrupt() // wake the poll; the flush still runs
            try {
                sender.join(CLOSE_JOIN_TIMEOUT_MS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        try {
            control?.close()
        } catch (_: Exception) {
            // ignore
        }
        try {
            host.onSessionClosed(this)
        } catch (_: Exception) {
            // ignore
        }
    }

    // ------------------------------------------------------------------
    // Read loop: decode, strict validation, enqueue only
    // ------------------------------------------------------------------

    private fun runReadLoop() {
        try {
            val first = readMessage()
            if (first == null) {
                closeSession()
                return
            }
            if (first !is HelloMessage) {
                sendError(BridgeErrorCodes.PROTOCOL_ERROR, "hello must be the first message")
                closeSession()
                return
            }
            if (first.device.id != peer.id) {
                sendError(BridgeErrorCodes.DEVICE_MISMATCH, "hello device does not match the paired certificate")
                closeSession()
                return
            }
            peerCapabilities.set(first.capabilities.toSet())
            // Unsubscribed sockets keep the 10 s handshake idle deadline; a live
            // subscription extends it and the ping watchdog owns liveness.
            control?.setReadTimeout(HANDSHAKE_READ_TIMEOUT_MS)
            while (running.get()) {
                val message = readMessage() ?: break
                handleMessage(message)
            }
            closeSession()
        } catch (error: BridgeProtocolException) {
            // Framing or validation violations are fatal: answer if the socket
            // still works, then close.
            sendError(BridgeErrorCodes.PROTOCOL_ERROR, error.message ?: "protocol error")
            closeSession()
        } catch (_: java.net.SocketTimeoutException) {
            closeSession()
        } catch (_: java.io.IOException) {
            closeSession()
        } catch (error: Exception) {
            host.onSessionError(this, "internal", error.message ?: error.javaClass.simpleName)
            closeSession()
        }
    }

    private fun readMessage(): BridgeMessage? {
        val obj = BridgeFrames.readJsonFrame(input) ?: return null
        return BridgeValidation.validate(obj, advertised)
    }

    private fun handleMessage(message: BridgeMessage) {
        when (message) {
            is SubscribeMessage -> handleSubscribe(message)
            is CaptureMessage -> handleCapture(message)
            is ActionMessage -> handleAction(message)
            is PingMessage -> enqueueControl(PongMessage(message.nonce))
            is PongMessage -> pingDeadline = 0L
            is ErrorMessage -> host.onSessionError(this, message.code, message.message)
            is HelloMessage -> throw BridgeProtocolException("duplicate hello on an open session")
            is SnapshotMessage, is EventMessage, is ScreenshotMessage, is ActionResultMessage ->
                throw BridgeProtocolException("peer sent a phone-direction message \"${message.type}\"")
        }
    }

    private fun handleSubscribe(subscribe: SubscribeMessage) {
        val now = clock()
        if (subscribed) {
            // Repeat subscribe (eye_start depends on it): apply, reset diff state,
            // answer with a fresh full snapshot at the next seq. Rate-limited to 1/s.
            if (now - lastSubscribeAt < REPEAT_SUBSCRIBE_MIN_INTERVAL_MS) {
                sendError(BridgeErrorCodes.BUSY, "the subscribe rate limit is one per second")
                return
            }
            lastSubscribeAt = now
            applySubscribe(subscribe)
            host.onSessionSubscribed(this, subscribe)
            return
        }
        lastSubscribeAt = now
        if (!host.onSessionSubscribeRequest(this, subscribe)) {
            // The first subscribed session wins; a second subscribe is refused and
            // this socket is closed (design section 3.1).
            sendError(BridgeErrorCodes.BUSY, "another session is already subscribed")
            closeSession()
            return
        }
        subscribed = true
        applySubscribe(subscribe)
        control?.setReadTimeout(IDLE_READ_TIMEOUT_MS)
        host.onSessionSubscribed(this, subscribe)
    }

    private fun applySubscribe(subscribe: SubscribeMessage) {
        subscribeMessage.set(subscribe)
        synchronized(lock) {
            differ.reset()
        }
        lastPingAt = clock()
    }

    private fun handleCapture(capture: CaptureMessage) {
        if (!subscribed) {
            // The subscription is the session's consent to be observed: refuse
            // before the rate limit and before the runtime's capture queue sees
            // it. The correlation id is in the message because the error frame
            // has no captureId field.
            sendError(BridgeErrorCodes.BUSY, "capture ${capture.id} refused: subscribe before sending captures")
            return
        }
        if (!captureLimiter.tryAcquire(clock())) {
            sendError(BridgeErrorCodes.BUSY, "capture ${capture.id} refused: the capture rate limit is two per second")
            return
        }
        // The captureId echo is gated on the peer's capture-id capability by the
        // encoder; the correlation id itself always travels to the worker.
        host.onSessionCapture(this, capture.id)
    }

    private fun handleAction(action: ActionMessage) {
        if (!running.get()) return
        if (!subscribed) {
            // Actions target the last emitted tree and the subscription is the
            // session's consent to be driven: refuse before the rate limit and
            // before the runtime's action queue sees it.
            host.onSessionActionRefused(this, action, BridgeActionCodes.BUSY, "not subscribed")
            deliverActionFailure(action.id, "subscribe before sending actions", BridgeActionCodes.BUSY)
            return
        }
        val now = clock()
        if (now - lastActionAt < ACTION_MIN_INTERVAL_MS) {
            host.onSessionActionRefused(this, action, BridgeActionCodes.BUSY, "rate limited")
            deliverActionFailure(action.id, "the action rate limit is ten per second", BridgeActionCodes.BUSY)
            return
        }
        lastActionAt = now
        if (!host.onSessionAction(this, action)) {
            host.onSessionActionRefused(this, action, BridgeActionCodes.BUSY, "queue full")
            deliverActionFailure(action.id, "the action queue is full", BridgeActionCodes.BUSY)
        }
    }

    // ------------------------------------------------------------------
    // Send loop: single writer, seq allocation, ping watchdog, screenshot slot
    // ------------------------------------------------------------------

    private fun runSendLoop() {
        try {
            while (running.get()) {
                checkPingWatchdog(clock())
                val item = fifo.poll()
                if (item != null) {
                    writeFrame(item)
                    continue
                }
                takeScreenshotSlot()
                // Wait for new outbound work instead of polling: enqueue APIs and
                // offerScreenshot release a permit. The bounded wait keeps the
                // ping watchdog ticking on an idle connection.
                senderWake.tryAcquire(SENDER_WAIT_MS, TimeUnit.MILLISECONDS)
                senderWake.drainPermits()
            }
        } catch (_: java.io.IOException) {
            // The socket is gone; the read loop reports and closes the session.
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (error: Exception) {
            host.onSessionError(this, "internal", error.message ?: error.javaClass.simpleName)
        } finally {
            // Deliver control frames queued just before the close (a final error or
            // action.result) so the peer reads them before the socket goes away.
            val interrupted = Thread.interrupted()
            try {
                while (true) {
                    val item = fifo.poll() ?: break
                    writeFrame(item)
                }
            } catch (_: Exception) {
                // The socket is gone; nothing more can be delivered.
            } finally {
                if (interrupted) Thread.currentThread().interrupt()
            }
        }
    }

    private fun checkPingWatchdog(now: Long) {
        if (!subscribed) return
        val deadline = pingDeadline
        if (deadline != 0L && now > deadline) {
            // No pong within the timeout: the peer is dead, close the session.
            closeSession()
            return
        }
        if (now - lastPingAt >= PING_INTERVAL_MS) {
            lastPingAt = now
            pingDeadline = now + PONG_TIMEOUT_MS
            enqueueControl(PingMessage("ping-$now"))
        }
    }

    /**
     * Screenshots live in a latest-wins slot outside the FIFO; the sender takes
     * the slot only when the FIFO is empty and allocates the seq at that moment,
     * keeping wire order monotonic (design section 3.3). The FIFO check, the slot
     * take, and the seq allocation all happen under [lock], the same lock the
     * enqueue APIs allocate seqs under, so a snapshot enqueued concurrently can
     * never carry a lower seq and land after this screenshot on the wire.
     */
    private fun takeScreenshotSlot() {
        val (slot, seq) = takeSlotAndSeq() ?: return
        val encoded = encodeMessage(
            ScreenshotMessage(
                seq = seq,
                timestamp = clock(),
                width = slot.width,
                height = slot.height,
                data = Base64.getEncoder().encodeToString(slot.bytes),
                captureId = slot.captureId,
            ),
        )
        try {
            writeFrame(encoded)
        } catch (_: Exception) {
            droppedScreenshotsCounter.incrementAndGet()
        }
    }

    /**
     * Under [lock]: take work only when the FIFO is empty, allocating its seq at
     * the same time. Capture answers go before stream frames so a correlated
     * answer is never starved by a continuous stream.
     */
    private fun takeSlotAndSeq(): Pair<ScreenshotSlot, Long>? = synchronized(lock) {
        if (fifo.isNotEmpty()) return@synchronized null
        val capture = captureAnswers.poll()
        if (capture != null) return@synchronized capture to seqCounter.incrementAndGet()
        val slot = screenshotSlot.get() ?: return@synchronized null
        if (!screenshotSlot.compareAndSet(slot, null)) return@synchronized null
        slot to seqCounter.incrementAndGet()
    }

    private fun writeFrame(value: JsonValue.Obj) {
        BridgeFrames.writeJsonFrame(output, value)
    }

    // ------------------------------------------------------------------
    // Outbound enqueue APIs (runtime workers and the action executor)
    // ------------------------------------------------------------------

    /**
     * Publish one built tree: assign refs, decide full/diff/identical against the
     * last emitted snapshot, allocate the seq, and enqueue. Nothing is committed
     * unless the frame is actually enqueued, and an oversize frame is never sent:
     * the caller rebuilds smaller (design section 2.2 rule 6, the #44 guard).
     */
    fun publishTree(tree: SnapshotTree, timestamp: Long): BridgePublishOutcome {
        if (!running.get()) return BridgePublishOutcome.CLOSED
        if (!subscribed) return BridgePublishOutcome.NOT_SUBSCRIBED
        return synchronized(lock) {
            if (!running.get() || !subscribed) return@synchronized BridgePublishOutcome.CLOSED
            if (fifo.size >= OUTBOUND_BUILD_LIMIT) return@synchronized BridgePublishOutcome.NO_ROOM
            val assigned = allocator.assign(tree)
            val seq = seqCounter.get() + 1
            val message = differ.next(assigned, seq, timestamp, peerCapabilities.get())
                ?: return@synchronized BridgePublishOutcome.IDENTICAL
            val encoded = encodeMessage(message)
            val size = Json.stringify(encoded).toByteArray(Charsets.UTF_8).size
            if (size > BridgeProtocol.MAX_JSON_BYTES) {
                // Never emitted: reset the diff state so the rebuilt smaller tree
                // goes out as a fresh full snapshot, and spend no seq.
                differ.reset()
                return@synchronized BridgePublishOutcome.OVERSIZE
            }
            seqCounter.set(seq)
            if (!fifo.offer(encoded)) {
                // Control messages can fill the FIFO between the room check and
                // the offer (they do not take this lock). The frame was never
                // enqueued: reset the diff state so the next build is a fresh
                // full snapshot, and spend no seq.
                differ.reset()
                return@synchronized BridgePublishOutcome.NO_ROOM
            }
            allocator.commit(assigned, seq)
            wakeSender()
            BridgePublishOutcome.EMITTED
        }
    }

    /** Enqueue one window event with the next seq; window events are rare and ride with a snapshot. */
    fun publishWindowEvent(packageName: String, title: String, timestamp: Long): Boolean {
        if (!running.get() || !subscribed) return false
        return synchronized(lock) {
            if (fifo.size >= OUTBOUND_BUILD_LIMIT) {
                droppedEvents++
                return@synchronized false
            }
            val seq = seqCounter.incrementAndGet()
            val detail = buildJson { put("title", title) }
            val encoded = encodeMessage(EventMessage(seq, timestamp, "window", packageName, detail))
            if (fifo.offer(encoded)) {
                wakeSender()
                true
            } else {
                droppedEvents++
                seqCounter.decrementAndGet()
                false
            }
        }
    }

    /**
     * Offers one screenshot frame. Correlated capture answers go to an ordered,
     * bounded queue (never replaced); uncorrelated stream frames use the
     * latest-wins slot. Returns true when the frame was accepted, so the caller
     * records its fingerprint and counters only for frames that can be sent.
     */
    fun offerScreenshot(bytes: ByteArray, width: Int, height: Int, captureId: String?): Boolean {
        if (!running.get()) return false
        val slot = ScreenshotSlot(bytes, width, height, captureId)
        if (captureId != null) {
            if (!captureAnswers.offer(slot)) {
                // The sender is stalled past the bounded answer queue. The PC
                // will time out on this id; count it instead of growing memory.
                droppedScreenshotsCounter.incrementAndGet()
                return false
            }
            // Wake the sender now: the slotted frame must leave without waiting out
            // the sender's bounded idle wait (design section 4 screenshot budget).
            wakeSender()
            return true
        }
        while (true) {
            val current = screenshotSlot.get()
            if (screenshotSlot.compareAndSet(current, slot)) {
                if (current != null) droppedScreenshotsCounter.incrementAndGet()
                wakeSender()
                return true
            }
        }
    }

    private fun wakeSender() {
        senderWake.release()
    }

    /** Deliver one action result (exactly one per action id); control frames are never dropped. */
    fun deliverActionResult(id: String, ok: Boolean, error: String?, code: String?, elapsedMs: Long?) {
        deliverActionOutcome(ActionResultMessage(id, ok, error, code, elapsedMs))
    }

    private fun deliverActionFailure(id: String, error: String, code: String) {
        deliverActionOutcome(ActionResultMessage(id, false, error, code, null))
    }

    private fun deliverActionOutcome(message: ActionResultMessage) {
        if (!enqueueControl(message)) {
            // The writer is stalled past the brief block: close instead of growing
            // memory without bound (write-stall bound, design section 3.3).
            closeSession()
        }
    }

    /**
     * Answer one on-demand capture with an error frame (secure_window,
     * unavailable, busy). Returns false when the frame could not be queued
     * (the session is then closed): the caller must not assume a silent
     * failure reached the PC.
     */
    fun answerCaptureFailure(captureId: String?, code: String, message: String): Boolean {
        // The error frame has no captureId field, so the id goes in the message:
        // the PC can then match the refusal to its in-flight capture.
        val correlated = if (captureId != null) "capture $captureId: $message" else message
        return sendError(code, correlated)
    }

    /**
     * Queues one error frame. A failure means the writer is gone or stalled past
     * the control timeout: close instead of leaving the PC waiting on a frame
     * that will never be delivered.
     */
    private fun sendError(code: String, message: String): Boolean {
        val queued = enqueueControl(ErrorMessage(code, message))
        if (!queued) closeSession()
        return queued
    }

    /** Control messages are never dropped at the producer; a failed offer closes the session. */
    private fun enqueueControl(message: BridgeMessage): Boolean {
        if (!running.get()) return false
        val encoded = encodeMessage(message)
        return try {
            val offered = fifo.offer(encoded, CONTROL_ENQUEUE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            if (offered) wakeSender()
            offered
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
    }

    private fun encodeMessage(message: BridgeMessage): JsonValue.Obj =
        BridgeMessageEncoder.encode(message, peerCapabilities.get())

    // ------------------------------------------------------------------
    // BridgeRefResolver: act-time index access under the session lock
    // ------------------------------------------------------------------

    override fun indexEntry(ref: String): RefIndexEntry? = synchronized(lock) { allocator.index(ref) }

    override fun indexEntries(): Collection<RefIndexEntry> = synchronized(lock) { allocator.entries() }

    override fun assignForResolution(tree: SnapshotTree): AssignedSnapshot = synchronized(lock) { allocator.assign(tree) }

    companion object {
        const val OUTBOUND_QUEUE_CAPACITY = 64
        const val OUTBOUND_BUILD_LIMIT = 32

        /**
         * Bounded capture answers waiting for the sender. The runtime queues at
         * most 8 captures, so a deeper backlog means the PC stalled: dropping
         * past this bound keeps at most 8 frames of memory retained.
         */
        const val MAX_PENDING_CAPTURE_ANSWERS = 8
        const val CONTROL_ENQUEUE_TIMEOUT_MS = 2_000L
        const val HANDSHAKE_READ_TIMEOUT_MS = 10_000
        const val IDLE_READ_TIMEOUT_MS = 10 * 60 * 1000
        const val PING_INTERVAL_MS = 30_000L
        const val PONG_TIMEOUT_MS = 10_000L
        const val REPEAT_SUBSCRIBE_MIN_INTERVAL_MS = 1_000L
        const val ON_DEMAND_CAPTURE_MIN_INTERVAL_MS = 500L
        const val ACTION_MIN_INTERVAL_MS = 100L

        /** Bounded sender wait; also the ping-watchdog tick on an idle connection. */
        const val SENDER_WAIT_MS = 250L
        private const val CLOSE_JOIN_TIMEOUT_MS = 3_000L
        private val THREAD_COUNTER = AtomicInteger()
    }
}