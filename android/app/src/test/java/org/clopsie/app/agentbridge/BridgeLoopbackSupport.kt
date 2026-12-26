package org.clopsie.app.agentbridge

import java.io.InputStream
import java.io.OutputStream
import java.security.PrivateKey
import java.security.Principal
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager
import org.clopsie.app.link.LinkCrypto
import org.clopsie.app.link.LocalLinkIdentity
import org.clopsie.app.link.PairedPeer
import kotlin.concurrent.thread

/**
 * Shared JVM fixtures for the Agent Bridge phase 2 loopback tests: in-memory
 * stream pipes, a scripted fake PC that validates phone frames with the same
 * strict validators the real PC uses, fake window/frame sources with tree
 * semantics, and fake trust/encoder seams. TLS itself is exercised by the real
 * socket loopback tests; these seams keep the protocol logic JVM-only.
 */

/**
 * A blocking byte pipe with close semantics; the loopback transport behind the
 * session. InputStream and OutputStream are both abstract classes, so the pipe
 * core stands alone and hands out the two stream views. The lock is a
 * java.lang.Object so wait/notify resolve on the Kotlin side.
 */
class BytePipe {
    private val lock = Object()
    private val data = ArrayList<Byte>()
    private var writerClosed = false
    private var readerClosed = false

    @Volatile
    private var paused = false
    private var pausedWriters = 0

    /** Blocks writers until [resume]; used to test build-time backpressure deterministically. */
    fun pause() = synchronized(lock) {
        paused = true
    }

    /**
     * Waits until a writer is actually parked in the paused pipe, so a test
     * knows one frame is in flight and the writer cannot drain the queue until
     * [resume]. Returns false if no writer blocked within [timeoutMs].
     */
    fun awaitPausedWriter(timeoutMs: Long = 5_000L): Boolean {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000L
        synchronized(lock) {
            while (pausedWriters == 0) {
                val remainingMs = (deadline - System.nanoTime()) / 1_000_000L
                if (remainingMs <= 0) return false
                lock.wait(remainingMs)
            }
            return true
        }
    }

    fun resume() = synchronized(lock) {
        paused = false
        lock.notifyAll()
    }

    /** Called under [lock]; signals the test and waits for [resume]. */
    private fun awaitResume() {
        pausedWriters++
        lock.notifyAll()
        try {
            lock.wait()
        } finally {
            pausedWriters--
        }
    }

    fun closeWrite() = synchronized(lock) {
        writerClosed = true
        lock.notifyAll()
    }

    fun closeRead() = synchronized(lock) {
        readerClosed = true
        lock.notifyAll()
    }

    fun closeBoth() {
        closeWrite()
        closeRead()
    }

    fun inputStream(): InputStream = object : InputStream() {
        override fun read(): Int = synchronized(lock) {
            while (data.isEmpty() && !writerClosed) {
                lock.wait()
            }
            if (data.isEmpty()) return -1
            data.removeAt(0).toInt() and 0xFF
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int = synchronized(lock) {
            while (data.isEmpty() && !writerClosed) {
                lock.wait()
            }
            if (data.isEmpty()) return -1
            val count = minOf(len, data.size)
            for (index in 0 until count) {
                b[off + index] = data.removeAt(0)
            }
            return count
        }
    }

    fun outputStream(): OutputStream = object : OutputStream() {
        override fun write(value: Int) = synchronized(lock) {
            ensureWritable()
            while (paused && !readerClosed) {
                awaitResume()
            }
            ensureWritable()
            data.add(value.toByte())
            lock.notifyAll()
        }

        override fun write(b: ByteArray, off: Int, len: Int) = synchronized(lock) {
            ensureWritable()
            while (paused && !readerClosed) {
                awaitResume()
            }
            ensureWritable()
            repeat(len) { index -> data.add(b[off + index]) }
            lock.notifyAll()
        }
    }

    private fun ensureWritable() {
        if (readerClosed) throw java.io.IOException("pipe reader closed")
    }
}

/** A scripted fake PC: validates every phone frame with the strict PC-side rules. */
class FakePc(
    readFrom: BytePipe,
    writeTo: BytePipe,
    private val peerCapabilities: Set<String> = PC_CAPABILITIES,
) {
    private val inbound = readFrom.inputStream()
    private val outbound = writeTo.outputStream()
    val received = LinkedBlockingQueue<BridgeMessage>()
    val validationErrors = mutableListOf<String>()

    @Volatile
    private var closed = false

    init {
        thread(name = "fake-pc", isDaemon = true) { readLoop() }
    }

    private fun readLoop() {
        try {
            while (!closed) {
                val obj = BridgeFrames.readJsonFrame(inbound) ?: break
                try {
                    received.add(BridgeValidation.validate(obj, peerCapabilities))
                } catch (error: BridgeProtocolException) {
                    // A phone frame the PC validator would reject: record and keep reading.
                    validationErrors.add(error.message ?: "invalid frame")
                }
            }
        } catch (_: Exception) {
            // Pipe closed; the test is finishing.
        }
    }

    fun send(message: BridgeMessage) {
        BridgeFrames.writeJsonFrame(outbound, BridgeMessageEncoder.encode(message))
    }

    fun next(timeoutMs: Long = DEFAULT_TIMEOUT_MS): BridgeMessage? =
        received.poll(timeoutMs, TimeUnit.MILLISECONDS)

    fun nextHello(timeoutMs: Long = DEFAULT_TIMEOUT_MS): HelloMessage? = next(timeoutMs) as? HelloMessage

    fun nextSnapshot(timeoutMs: Long = DEFAULT_TIMEOUT_MS): SnapshotMessage? = next(timeoutMs) as? SnapshotMessage

    fun nextScreenshot(timeoutMs: Long = DEFAULT_TIMEOUT_MS): ScreenshotMessage? = next(timeoutMs) as? ScreenshotMessage

    fun nextResult(timeoutMs: Long = DEFAULT_TIMEOUT_MS): ActionResultMessage? = next(timeoutMs) as? ActionResultMessage

    fun nextError(timeoutMs: Long = DEFAULT_TIMEOUT_MS): ErrorMessage? = next(timeoutMs) as? ErrorMessage

    /** Reads until [predicate] matches, ignoring other frame types; null on timeout. */
    fun nextMatching(timeoutMs: Long = DEFAULT_TIMEOUT_MS, predicate: (BridgeMessage) -> Boolean): BridgeMessage? {
        val deadline = System.nanoTime() + timeoutMs * 1_000_000L
        while (System.nanoTime() < deadline) {
            val remaining = (deadline - System.nanoTime()) / 1_000_000L
            if (remaining <= 0) break
            val message = next(remaining) ?: continue
            if (predicate(message)) return message
        }
        return null
    }

    /** Stops the reader; the owning fixture closes the pipes so blocked reads end. */
    fun close() {
        closed = true
    }

    companion object {
        const val DEFAULT_TIMEOUT_MS = 3_000L
        val PC_CAPABILITIES: Set<String> = (
            BridgeProtocol.BASE_CAPABILITIES +
                listOf("capture-id", "node-package", "snapshot-truncated", "action-error-code")
            ).toSet()
        val V1_0_CAPABILITIES: Set<String> = BridgeProtocol.BASE_CAPABILITIES.toSet()
    }
}

/** Records host callbacks; the subscribe decision and action queue are test-controlled. */
class RecordingHost : BridgeSessionHost {
    var subscribeDecision = true
    val subscribeRequests = mutableListOf<Pair<BridgeSession, SubscribeMessage>>()
    val subscribed = mutableListOf<Pair<BridgeSession, SubscribeMessage>>()
    val actions = LinkedBlockingQueue<Pair<BridgeSession, ActionMessage>>()
    val captures = LinkedBlockingQueue<Pair<BridgeSession, String?>>()
    val closed = mutableListOf<BridgeSession>()
    val errors = mutableListOf<Pair<String, String>>()

    override fun onSessionSubscribeRequest(session: BridgeSession, subscribe: SubscribeMessage): Boolean {
        subscribeRequests.add(session to subscribe)
        return subscribeDecision
    }

    override fun onSessionSubscribed(session: BridgeSession, subscribe: SubscribeMessage) {
        subscribed.add(session to subscribe)
    }

    override fun onSessionClosed(session: BridgeSession) {
        closed.add(session)
    }

    override fun onSessionAction(session: BridgeSession, action: ActionMessage): Boolean =
        actions.offer(session to action)

    override fun onSessionCapture(session: BridgeSession, captureId: String?) {
        captures.offer(session to captureId)
    }

    override fun onSessionError(session: BridgeSession, code: String, message: String) {
        errors.add(code to message)
    }
}

/** Session fixture wiring two pipes, a fake PC, and a session under test. */
class SessionFixture(
    val host: RecordingHost = RecordingHost(),
    advertised: List<String> = PHONE_CAPABILITIES,
    pcCapabilities: Set<String> = FakePc.PC_CAPABILITIES,
    clock: () -> Long = { System.currentTimeMillis() },
    val peer: PairedPeer = testPeer(),
) {
    val phoneToPc = BytePipe()
    val pcToPhone = BytePipe()
    val pc = FakePc(phoneToPc, pcToPhone, pcCapabilities)
    val session = BridgeSession(
        input = pcToPhone.inputStream(),
        output = phoneToPc.outputStream(),
        peer = peer,
        localDevice = testPhoneDevice(),
        advertisedCapabilities = advertised,
        host = host,
        control = null,
        clock = clock,
    )

    fun start() {
        session.start()
    }

    /** Completes the hello exchange: expects the phone hello, answers with the PC hello. */
    fun exchangeHello(pc: FakePc = this.pc, deviceId: String? = null, capabilities: List<String>? = null) {
        val phoneHello = pc.nextHello()
            ?: throw AssertionError("phone hello never arrived; validation errors: ${pc.validationErrors}")
        org.junit.Assert.assertEquals(BridgeProtocol.VERSION, phoneHello.protocol)
        org.junit.Assert.assertEquals("android", phoneHello.device.platform)
        pc.send(
            HelloMessage(
                protocol = BridgeProtocol.VERSION,
                device = BridgeDevice(deviceId ?: peer.id, "Test PC", "windows", "0.1.0"),
                capabilities = capabilities ?: FakePc.PC_CAPABILITIES.toList(),
            ),
        )
    }

    fun close() {
        session.shutdown()
        pc.close()
        phoneToPc.closeBoth()
        pcToPhone.closeBoth()
    }
}

fun testPeer(id: String = "pc-device-id"): PairedPeer = PairedPeer(
    id = id,
    name = "Test PC",
    platform = "windows",
    version = "0.1.0",
    fingerprint = "a".repeat(64),
)

fun testPhoneDevice(id: String = "phone-device-id"): BridgeDevice = BridgeDevice(
    id = id,
    name = "Test Phone",
    platform = "android",
    version = "0.1.0",
)

val PHONE_CAPABILITIES: List<String> = BridgeProtocol.BASE_CAPABILITIES +
    listOf(
        "scroll", "focus", "capture-id", "node-package", "snapshot-truncated", "action-error-code",
        "launch-app", "open-url", "notification-shade", "ime-action",
    )

/**
 * Fake window source with real tree semantics for path navigation, the scroll
 * ancestor walk, and focused-editable lookup, so resolver tests exercise the
 * engine rather than the fake.
 */
class FakeWindowSource(
    initialWindows: List<RawWindow> = listOf(
        rawWindow(
            packageName = "com.example.app",
            root = rawNode(
                packageName = "com.example.app",
                children = listOf(
                    rawNode(className = "android.widget.Button", text = "Save", clickable = true, bounds = BridgeBounds(0, 100, 200, 200)),
                    rawNode(
                        className = "android.widget.EditText",
                        editable = true,
                        focused = true,
                        hintText = "Search",
                        bounds = BridgeBounds(0, 200, 400, 300),
                    ),
                ),
            ),
        ),
    ),
) : BridgeWindowSource {
    var windows: List<RawWindow> = initialWindows
    var screen = BridgeScreen(720, 1600)
    var ownAppForeground = false
    var ownAppForegroundThrows = false
    /** Fixed tri-state foreground when set; null falls back to [ownAppForeground]. */
    var foreground: BridgeForegroundState? = null
    /** One-shot foreground states consumed before falling back to [foreground]. */
    val foregroundSequence = java.util.ArrayDeque<BridgeForegroundState>()
    var lockedSecure = false
    var secureWindow = false

    /** Non-null overrides the read result (timeout / unavailable / custom windows). */
    var readOverride: BridgeWindowRead? = null
    var readCount = 0

    /** When set, reads after this many calls return a timeout (exercises rebuild failure paths). */
    var readFailAfter: Int? = null

    /** Runs before a press is recorded; a test can hold the action worker at a known point. */
    var beforePress: (() -> Unit)? = null

    /** Runs before each window read; a test can hold the snapshot worker at a known point. */
    var beforeRead: (() -> Unit)? = null

    /** Non-null overrides every performByPath outcome. */
    var performOverride: BridgeNodeOpResult? = null
    val performCalls = mutableListOf<Triple<String, BridgeNodeOp, String?>>()

    var focusedTarget = BridgeFocusedTarget.NONE
    var focusedSetTextResult = BridgeNodeOpResult.DONE
    var imeResult: BridgeImeResult = BridgeImeResult.DONE
    var imeCalls = 0
    var scrollFromPointResult: BridgeNodeOpResult? = null
    var scrollFromFocusedResult: BridgeNodeOpResult? = null

    var globalResult = true
    var pressResult = true
    var swipeResult = true
    val pressCalls = mutableListOf<Pair<Int, Int>>()
    val pressDurations = mutableListOf<Int>()
    val swipeCalls = mutableListOf<IntArray>()
    val swipeDurations = mutableListOf<Int>()
    val globalCalls = mutableListOf<BridgeGlobalAction>()

    override fun screen(): BridgeScreen = screen

    override fun isOwnAppForeground(): Boolean {
        if (ownAppForegroundThrows) throw IllegalStateException("window read failed")
        return ownAppForeground
    }

    override fun foregroundState(): BridgeForegroundState {
        if (ownAppForegroundThrows) throw IllegalStateException("window read failed")
        foregroundSequence.pollFirst()?.let { return it }
        foreground?.let { return it }
        return if (ownAppForeground) BridgeForegroundState.OWN_APP else BridgeForegroundState.OTHER_APP
    }

    override fun isKeyguardLockedSecure(): Boolean = lockedSecure

    override fun isSecureWindow(): Boolean = secureWindow

    override fun readWindows(budgetMs: Long): BridgeWindowRead {
        readCount++
        beforeRead?.invoke()
        val failAfter = readFailAfter
        if (failAfter != null && readCount > failAfter) return BridgeWindowRead.TimedOut
        return readOverride ?: BridgeWindowRead.Ok(windows)
    }

    override fun performByPath(path: String, op: BridgeNodeOp, text: String?): BridgeNodeOpResult {
        performCalls.add(Triple(path, op, text))
        performOverride?.let { return it }
        val segments = parsePath(path) ?: return BridgeNodeOpResult.PATH_GONE
        return navigate(segments) { target, ancestors ->
            when (op) {
                BridgeNodeOp.CLICK -> if (target.clickable) BridgeNodeOpResult.DONE else BridgeNodeOpResult.NOT_OFFERED
                BridgeNodeOp.LONG_CLICK -> if (target.longClickable) BridgeNodeOpResult.DONE else BridgeNodeOpResult.NOT_OFFERED
                BridgeNodeOp.FOCUS -> if (target.focusable) BridgeNodeOpResult.DONE else BridgeNodeOpResult.NOT_OFFERED
                BridgeNodeOp.SET_TEXT -> when {
                    target.password -> BridgeNodeOpResult.PASSWORD
                    target.editable -> BridgeNodeOpResult.DONE
                    else -> BridgeNodeOpResult.NOT_OFFERED
                }
                else -> scrollOp(target, ancestors, op)
            }
        }
    }

    override fun focusedEditableTarget(): BridgeFocusedTarget = focusedTarget

    override fun performFocusedSetText(text: String): BridgeNodeOpResult = when (focusedTarget) {
        BridgeFocusedTarget.NONE -> BridgeNodeOpResult.NOT_OFFERED
        BridgeFocusedTarget.PASSWORD -> BridgeNodeOpResult.PASSWORD
        BridgeFocusedTarget.EDITABLE -> focusedSetTextResult
    }

    override fun performImeEnter(): BridgeImeResult {
        imeCalls++
        return imeResult
    }

    override fun performScrollFromPoint(x: Int, y: Int, op: BridgeNodeOp): BridgeNodeOpResult {
        scrollFromPointResult?.let { return it }
        // Deepest node containing the anchor wins.
        var best: Pair<RawNode, List<RawNode>>? = null
        visitAllWithAncestors { node, ancestors ->
            if (node.bounds.left <= x && x < node.bounds.right && node.bounds.top <= y && y < node.bounds.bottom) {
                val depth = ancestors.size
                if (best == null || depth > best!!.second.size) {
                    best = node to ancestors
                }
            }
        }
        val located = best ?: return BridgeNodeOpResult.NOT_OFFERED
        return scrollOp(located.first, located.second, op)
    }

    override fun performScrollFromFocused(op: BridgeNodeOp): BridgeNodeOpResult {
        scrollFromFocusedResult?.let { return it }
        var target: Pair<RawNode, List<RawNode>>? = null
        visitAllWithAncestors { node, ancestors ->
            if (target == null && (node.focused || node.accessibilityFocused)) {
                target = node to ancestors
            }
        }
        val located = target ?: return BridgeNodeOpResult.NOT_OFFERED
        return scrollOp(located.first, located.second, op)
    }

    override fun performGlobal(action: BridgeGlobalAction): Boolean {
        globalCalls.add(action)
        return globalResult
    }

    override fun dispatchPress(x: Int, y: Int, durationMs: Int): Boolean {
        beforePress?.invoke()
        pressCalls.add(x to y)
        pressDurations.add(durationMs)
        return pressResult
    }

    override fun dispatchSwipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): Boolean {
        swipeCalls.add(intArrayOf(x1, y1, x2, y2))
        swipeDurations.add(durationMs)
        return swipeResult
    }

    private fun scrollOp(target: RawNode, ancestors: List<RawNode>, op: BridgeNodeOp): BridgeNodeOpResult {
        val chain = listOf(target) + ancestors.asReversed()
        for (node in chain) {
            if (node.scrollable) return BridgeNodeOpResult.DONE
        }
        return BridgeNodeOpResult.NOT_OFFERED
    }

    private fun parsePath(path: String): List<Int>? {
        val segments = path.split('/').filter { it.isNotEmpty() }.mapNotNull { it.toIntOrNull() }
        if (segments.isEmpty() || segments[0] != 0) return null
        return segments
    }

    /**
     * Navigates the merged tree exactly like [RefAllocator.assign] addresses it:
     * a single window makes its root the tree root ("0/..."), several windows sit
     * under the synthetic root ("0/<window>/...").
     */
    private fun navigate(segments: List<Int>, block: (RawNode, List<RawNode>) -> BridgeNodeOpResult): BridgeNodeOpResult {
        val applicationWindows = windows
        if (applicationWindows.isEmpty()) return BridgeNodeOpResult.PATH_GONE
        if (applicationWindows.size == 1) {
            if (segments.size < 2) {
                // The root itself: exists in the tree but offers no live node action.
                return BridgeNodeOpResult.NOT_OFFERED
            }
            var current: RawNode? = applicationWindows[0].root
            val ancestors = mutableListOf<RawNode>()
            for (index in 1 until segments.size) {
                val node = current ?: return BridgeNodeOpResult.PATH_GONE
                val childIndex = segments[index]
                if (childIndex < 0 || childIndex >= node.children.size) return BridgeNodeOpResult.PATH_GONE
                ancestors.add(node)
                current = node.children[childIndex]
            }
            val target = current ?: return BridgeNodeOpResult.PATH_GONE
            return block(target, ancestors)
        }
        if (segments.size < 3) {
            // The synthetic root itself (or a window root with no live node).
            return BridgeNodeOpResult.NOT_OFFERED
        }
        val windowIndex = segments[1]
        if (windowIndex < 0 || windowIndex >= applicationWindows.size) return BridgeNodeOpResult.PATH_GONE
        var current: RawNode? = applicationWindows[windowIndex].root
        val ancestors = mutableListOf<RawNode>()
        for (index in 2 until segments.size) {
            val node = current ?: return BridgeNodeOpResult.PATH_GONE
            val childIndex = segments[index]
            if (childIndex < 0 || childIndex >= node.children.size) return BridgeNodeOpResult.PATH_GONE
            ancestors.add(node)
            current = node.children[childIndex]
        }
        val target = current ?: return BridgeNodeOpResult.PATH_GONE
        return block(target, ancestors)
    }

    private fun visitAll(visitor: (RawNode) -> Unit) {
        visitAllWithAncestors { node, _ -> visitor(node) }
    }

    private fun visitAllWithAncestors(visitor: (RawNode, List<RawNode>) -> Unit) {
        fun walk(node: RawNode, ancestors: List<RawNode>) {
            visitor(node, ancestors)
            for (child in node.children) {
                walk(child, ancestors + node)
            }
        }
        for (window in windows) {
            walk(window.root, emptyList())
        }
    }
}

/** Fake frame source and JPEG encoder with deterministic, configurable sizes. */
class FakeFrameSource(
    override val supported: Boolean = true,
    var resultProvider: () -> BridgeGrabResult = { BridgeGrabResult.Success("handle", 720, 1600) },
) : BridgeFrameSource {
    var grabCount = 0
    val released = mutableListOf<Any?>()

    /** Runs at the start of a grab; a test can enqueue work while the grab is in flight. */
    var beforeGrab: (() -> Unit)? = null

    override fun grab(): BridgeGrabResult {
        grabCount++
        beforeGrab?.invoke()
        return resultProvider()
    }

    override fun release(handle: Any?) {
        released.add(handle)
    }
}

class FakeJpegEncoder(private val sizeFor: (maxWidth: Int?, quality: Int) -> Int) : BridgeJpegEncoder {
    val calls = mutableListOf<Pair<Int?, Int>>()

    override fun encode(handle: Any?, nativeWidth: Int, nativeHeight: Int, maxWidth: Int?, quality: Int): EncodedJpeg? {
        calls.add(maxWidth to quality)
        val size = sizeFor(maxWidth, quality)
        if (size <= 0) return null
        val width = maxWidth ?: nativeWidth
        val height = (nativeHeight.toLong() * width / nativeWidth).toInt().coerceAtLeast(1)
        return EncodedJpeg(jpegBytes(size), width, height)
    }

    companion object {
        /** JPEG magic bytes so the PC-side validator accepts the data. */
        fun jpegBytes(size: Int): ByteArray {
            val bytes = ByteArray(size.coerceAtLeast(4))
            bytes[0] = 0xFF.toByte()
            bytes[1] = 0xD8.toByte()
            bytes[2] = 0xFF.toByte()
            return bytes
        }
    }
}

/** Fake Link trust source: an identity plus a mutable paired-peer set. */
class FakeTrust(
    var identity: LocalLinkIdentity? = null,
) : BridgeTrust {
    private val peers = LinkedHashMap<String, PairedPeer>()

    override fun localIdentity(): LocalLinkIdentity? = identity

    override fun pairedPeer(fingerprint: String): PairedPeer? =
        peers[LinkCrypto.normalizeFingerprint(fingerprint)]

    fun pair(peer: PairedPeer) {
        peers[LinkCrypto.normalizeFingerprint(peer.fingerprint)] = peer
    }

    fun forget(fingerprint: String) {
        peers.remove(LinkCrypto.normalizeFingerprint(fingerprint))
    }
}

fun testIdentity(commonName: String): LocalLinkIdentity =
    LocalLinkIdentity("${commonName}-id-${System.nanoTime()}", commonName, LinkCrypto.generateIdentity("Clopsie $commonName"))

fun pairedPeerFor(identity: LocalLinkIdentity, id: String = identity.deviceId, name: String = identity.deviceName): PairedPeer =
    PairedPeer(
        id = id,
        name = name,
        platform = "windows",
        version = "0.1.0",
        fingerprint = identity.identity.fingerprint,
    )

/** Fake v1.2 launcher seam recording every call and returning a scripted outcome. */
class FakeAppLauncher : BridgeAppLauncher {
    var launchResult: BridgeAppResult = BridgeAppResult.OK
    var openUrlResult: BridgeAppResult = BridgeAppResult.OK
    var shadeResult: BridgeAppResult = BridgeAppResult.OK
    val launchedPackages = mutableListOf<String>()
    val openedUrls = mutableListOf<String>()
    val shadeModes = mutableListOf<String>()

    override fun launchApp(packageName: String): BridgeAppResult {
        launchedPackages += packageName
        return launchResult
    }

    override fun openUrl(url: String): BridgeAppResult {
        openedUrls += url
        return openUrlResult
    }

    override fun notificationShade(mode: String): BridgeAppResult {
        shadeModes += mode
        return shadeResult
    }
}

/** Sensor bundling the fake window, frame, and v1.2 app launcher seams. */
class FakeSensor(
    override val windowSource: FakeWindowSource = FakeWindowSource(),
    override val frameSource: FakeFrameSource = FakeFrameSource(),
    override val appLauncher: FakeAppLauncher = FakeAppLauncher(),
    override val ownPackage: String = BridgeActionEngine.DEFAULT_OWN_PACKAGE,
    override val capabilities: Set<String> = DEFAULT_CAPABILITIES,
) : BridgeSensor {
    companion object {
        val DEFAULT_CAPABILITIES: Set<String> =
            BridgeProtocol.v12CapabilitiesForApi(BridgeProtocol.MIN_API_IME_ACTION)
    }
}

/** An SSL context that presents no client certificate (the server must refuse the handshake). */
object NoClientCertTls {
    fun context(): javax.net.ssl.SSLContext {
        val emptyKeyManager = object : X509ExtendedKeyManager() {
            override fun chooseClientAlias(keyType: Array<out String>?, issuers: Array<out Principal>?, socket: java.net.Socket?): String? = null
            // Note the API asymmetry: chooseServerAlias takes a single key type.
            override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: java.net.Socket?): String? = null
            override fun getPrivateKey(alias: String?): PrivateKey? = null
            override fun getCertificateChain(alias: String?): Array<X509Certificate>? = null
            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null
        }
        val trustAll = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        return javax.net.ssl.SSLContext.getInstance(LinkCrypto.TLS_PROTOCOL).apply {
            init(arrayOf(emptyKeyManager), arrayOf(trustAll), SecureRandom())
        }
    }
}

/**
 * Builds a RawWindow tree with [nodeCount] total nodes whose labels and text are
 * long enough that the encoded snapshot exceeds the 1 MiB frame limit (the
 * oversize rebuild guard tests).
 */
fun hugeWindowTree(nodeCount: Int): RawWindow {
    val label = "L".repeat(600)
    val children = ArrayList<RawNode>()
    repeat(nodeCount - 1) { index ->
        children.add(
            rawNode(
                className = "android.widget.TextView",
                text = "T$index-".padEnd(900, 'x'),
                bounds = BridgeBounds(0, index * 2, 100, index * 2 + 2),
            ),
        )
    }
    val root = rawNode(
        className = "android.widget.FrameLayout",
        contentDescription = label,
        children = children,
    )
    return rawWindow(packageName = "com.example.app", root = root)
}

/** Polls [predicate] until it holds or [timeoutMs] passes; returns its final value. */
fun waitUntil(timeoutMs: Long = 3_000, predicate: () -> Boolean): Boolean {
    val deadline = System.nanoTime() + timeoutMs * 1_000_000L
    while (System.nanoTime() < deadline) {
        if (predicate()) return true
        Thread.sleep(20)
    }
    return predicate()
}

/**
 * A [nodeCount]-node tree with maximal per-node wire metadata (long role and
 * package names, every flag) and no text or label at all: it stays over the
 * 1 MiB frame limit even after the text-free rebuild, so the rebuild ladder's
 * later attempts and their failure path are exercised.
 */
fun maximalWindowTree(nodeCount: Int): RawWindow {
    fun node(index: Int): RawNode = rawNode(
        className = "android.widget." + "VeryLongWidgetName".repeat(8),
        packageName = "p".repeat(BridgeProtocol.MAX_PACKAGE_CHARS),
        bounds = BridgeBounds(0, index, 10, index + 1),
        clickable = true,
        longClickable = true,
        focusable = true,
        scrollable = true,
        checkable = true,
        checked = true,
        enabled = true,
        focused = true,
        accessibilityFocused = true,
        selected = true,
        password = true,
        visibleToUser = false,
    )
    val children = ArrayList<RawNode>()
    repeat(nodeCount - 1) { index -> children.add(node(index)) }
    val root = node(nodeCount - 1).copy(className = "android.widget.FrameLayout", children = children)
    return rawWindow(packageName = "com.example.app", root = root)
}

/** Small helper so tests can build trees through the real builder. */
fun buildTestTree(windows: List<RawWindow>, screen: BridgeScreen = BridgeScreen(720, 1600)): SnapshotTree =
    SnapshotBuilder.build(windows, screen, SnapshotOptions())