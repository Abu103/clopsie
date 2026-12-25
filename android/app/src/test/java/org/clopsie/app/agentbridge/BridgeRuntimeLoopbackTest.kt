package org.clopsie.app.agentbridge

import java.net.InetSocketAddress
import java.net.Socket
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLSocket
import org.clopsie.app.link.LinkConnection
import org.clopsie.app.link.LinkCrypto
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * End-to-end loopback over real TLS 1.3 on 127.0.0.1: the runtime owns the
 * server, workers, and sensor gate; a fake paired PC speaks the wire protocol
 * with the same strict validators. Covers the server loop, TLS rejection of
 * unpaired peers, capability negotiation, actions, captureId, connection
 * bounds, revocation, and the oversize rebuild guard.
 */
/** Top level so the nested [BridgeRuntimeLoopbackTest.Harness] can resolve it. */
private fun LinkConnection.send(message: BridgeMessage) {
    BridgeFrames.writeJsonFrame(output, BridgeMessageEncoder.encode(message))
}

class BridgeRuntimeLoopbackTest {

    private sealed interface ClientRead {
        data class Message(val message: BridgeMessage) : ClientRead
        data object Eof : ClientRead
        data object Timeout : ClientRead
    }

    private class Harness(
        /**
         * Teardown executor for the runtime. Inline by default so the loopback
         * tests keep the synchronous close path; a test that proves the
         * off-caller dispatch passes a recording executor instead.
         */
        teardown: Executor = Executor { it.run() },
        /** Encoded JPEG size per encode call; changing values simulate changing pixels. */
        encodedSize: () -> Int = { 100_000 },
        /** Drives the monotonic spacing clock separately from the wall clock. */
        separateMonotonicClock: Boolean = false,
        /** Frame source seam: `FakeFrameSource(supported = false)` models Android below 11. */
        frameSource: FakeFrameSource = FakeFrameSource(),
        /** Existing tests model a peer the user already allowed; #60 tests pass false for default deny. */
        autoAllowControl: Boolean = true,
        /** Existing tests model an acknowledged misuse disclaimer; task 3 tests pass false for the default. */
        autoAcknowledgeDisclaimer: Boolean = true,
        auditMaxEntries: Int = InMemoryBridgeAudit.DEFAULT_MAX_ENTRIES,
        /** Sensor-advertised v1.2 capabilities; omit ime-action to model Android below API 30. */
        sensorCapabilities: Set<String> = FakeSensor.DEFAULT_CAPABILITIES,
        sensorOwnPackage: String = BridgeActionEngine.DEFAULT_OWN_PACKAGE,
        sensorLauncher: FakeAppLauncher = FakeAppLauncher(),
    ) {
        val phoneIdentity = testIdentity("phone")
        val pcIdentity = testIdentity("pc")
        val trust = FakeTrust(phoneIdentity)
        val windows = FakeWindowSource()
        val frames = frameSource
        val appLauncher = sensorLauncher
        val sensor = FakeSensor(windows, frames, appLauncher, sensorOwnPackage, sensorCapabilities)
        val peer = pairedPeerFor(pcIdentity)
        val consent = InMemoryBridgeControlConsent()
        val disclaimer = InMemoryBridgeDisclaimerAcknowledgement(autoAcknowledgeDisclaimer)
        val audit = InMemoryBridgeAudit(auditMaxEntries)

        @Volatile
        var now = 1_000_000L

        /** Only used when [separateMonotonicClock] is set. */
        @Volatile
        var monotonicNow = 1_000_000L

        val encoder = FakeJpegEncoder { _, _ -> encodedSize() }

        val runtime = BridgeRuntime(
            trust,
            encoder,
            { now },
            teardownExecutor = teardown,
            monotonicClock = { if (separateMonotonicClock) monotonicNow else now },
            consent = consent,
            audit = audit,
            disclaimer = disclaimer,
        )
        var port = 0
            private set

        init {
            trust.pair(peer)
            if (autoAllowControl) consent.setAllowed(peer.fingerprint, true)
        }

        fun start(): Int {
            runtime.setSettingEnabled(true)
            runtime.onSensorConnected(sensor)
            assertTrue(runtime.startListening(0))
            port = runtime.state.value.port
            assertTrue("ephemeral port expected", port > 0)
            return port
        }

        fun stop() {
            runtime.shutdown()
        }

        fun connect(port: Int = this.port): LinkConnection = LinkConnection.connectTls(
            host = "127.0.0.1",
            port = port,
            identity = pcIdentity.identity,
            expectedServerFingerprints = setOf(phoneIdentity.identity.fingerprint),
        ).also { it.socket.soTimeout = 250 }

        fun readFrame(client: LinkConnection): ClientRead = try {
            val obj = BridgeFrames.readJsonFrame(client.input) ?: return ClientRead.Eof
            ClientRead.Message(BridgeValidation.validate(obj, PHONE_CAPABILITIES.toSet()))
        } catch (_: java.net.SocketTimeoutException) {
            ClientRead.Timeout
        } catch (_: java.io.IOException) {
            ClientRead.Eof
        }

        fun readMatching(client: LinkConnection, timeoutMs: Long = 5_000, predicate: (BridgeMessage) -> Boolean): BridgeMessage? {
            val deadline = System.nanoTime() + timeoutMs * 1_000_000L
            while (System.nanoTime() < deadline) {
                when (val read = readFrame(client)) {
                    is ClientRead.Message -> if (predicate(read.message)) return read.message
                    is ClientRead.Eof -> return null
                    is ClientRead.Timeout -> Unit
                }
            }
            return null
        }

        /**
         * Asserts the server closed the connection (EOF, not a protocol error).
         * Reads until EOF because the close races the socket read timeout.
         */
        fun assertClosed(client: LinkConnection, timeoutMs: Long = 5_000) {
            val deadline = System.nanoTime() + timeoutMs * 1_000_000L
            while (System.nanoTime() < deadline) {
                if (readFrame(client) is ClientRead.Eof) return
            }
            throw AssertionError("expected the connection closed within $timeoutMs ms")
        }

        /**
         * Completes the hello exchange and subscribe; returns the first snapshot.
         * [readPhoneHello] is false when the caller already consumed the phone
         * hello (the phone sends exactly one). [awaitSnapshot] false only sends
         * the subscribe, for tests that hold the worker before the first build.
         */
        fun subscribe(
            client: LinkConnection,
            includeScreenshots: Boolean = false,
            readPhoneHello: Boolean = true,
            awaitSnapshot: Boolean = true,
        ): SnapshotMessage? {
            if (readPhoneHello) {
                val hello = readMatching(client) { it is HelloMessage } as? HelloMessage
                assertNotNull("phone hello", hello)
            }
            client.send(
                HelloMessage(
                    protocol = BridgeProtocol.VERSION,
                    device = BridgeDevice(pcIdentity.deviceId, "Test PC", "windows", "0.1.0"),
                    capabilities = FakePc.PC_CAPABILITIES.toList(),
                ),
            )
            client.send(SubscribeMessage(includeScreenshots = includeScreenshots, maxFps = 5, maxEvents = 500))
            if (!awaitSnapshot) return null
            return readMatching(client) { it is SnapshotMessage } as? SnapshotMessage
        }
    }

    @Test
    fun pairedPcGetsHelloSnapshotActionResultAndCapture() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            val hello = harness.readMatching(client) { it is HelloMessage } as? HelloMessage
            assertNotNull("phone hello arrives right after the pair check", hello)
            assertEquals(harness.phoneIdentity.deviceId, hello!!.device.id)
            assertEquals("android", hello.device.platform)
            assertTrue(
                "capabilities: ${hello.capabilities}",
                hello.capabilities.containsAll(
                    listOf("snapshot", "diff", "events", "screenshot", "actions", "scroll", "focus", "capture-id"),
                ),
            )

            val snapshot = harness.subscribe(client, readPhoneHello = false)
            assertNotNull("first full snapshot after subscribe", snapshot)
            assertEquals(1L, snapshot!!.seq)
            assertEquals("com.example.app", snapshot.packageName)
            assertTrue(snapshot.nodes.isNotEmpty())

            // Serialized action with a correlated result.
            client.send(ActionMessage("a1", "tap", x = 100, y = 200))
            val result = harness.readMatching(client) { it is ActionResultMessage && it.id == "a1" } as? ActionResultMessage
            assertNotNull("action.result", result)
            assertTrue("action failed: ${result!!.error}", result.ok)
            assertEquals(1, harness.runtime.counters().actionsOk)

            // On-demand capture answers with exactly one screenshot carrying the captureId.
            client.send(CaptureMessage("cap-1"))
            val shot = harness.readMatching(client) { it is ScreenshotMessage && it.captureId == "cap-1" } as? ScreenshotMessage
            assertNotNull("capture answer with captureId", shot)
            assertEquals("cap-1", shot!!.captureId)
            assertEquals(720, shot.width)
            assertEquals(1_600, shot.height)
            assertEquals(1, harness.frames.grabCount)
            assertTrue(harness.runtime.counters().screenshotsSent >= 1)
            assertTrue(harness.frames.released.contains("handle"))
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun unpairedPeerGetsErrorUnpairedBeforeAnyFrameAndIsClosed() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            val stranger = testIdentity("stranger")
            client = LinkConnection.connectTls(
                host = "127.0.0.1",
                port = harness.port,
                identity = stranger.identity,
                expectedServerFingerprints = setOf(harness.phoneIdentity.identity.fingerprint),
            ).also { it.socket.soTimeout = 1_000 }
            val first = harness.readFrame(client)
            val message = (first as? ClientRead.Message)?.message
            assertTrue("expected error unpaired, got $message", message is ErrorMessage)
            assertEquals(BridgeErrorCodes.UNPAIRED, (message as ErrorMessage).code)
            // The connection is closed right after the rejection.
            harness.assertClosed(client)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun peerWithoutAClientCertificateFailsTheTlsHandshake() {
        val harness = Harness()
        var ssl: SSLSocket? = null
        try {
            harness.start()
            val raw = Socket().apply { connect(InetSocketAddress("127.0.0.1", harness.port), 5_000) }
            ssl = (NoClientCertTls.context().socketFactory.createSocket(raw, "127.0.0.1", harness.port, true) as SSLSocket).also {
                it.soTimeout = 2_000
            }
            ssl.enabledProtocols = arrayOf(LinkCrypto.TLS_PROTOCOL)
            // TLS 1.3 may surface the missing-client-cert rejection at startHandshake
            // or at the first read; either way the connection must not carry data.
            val rejected = try {
                ssl.startHandshake()
                try {
                    ssl.inputStream.read()
                    false
                } catch (_: Exception) {
                    true
                }
            } catch (_: Exception) {
                true
            }
            assertTrue("a peer without a client certificate must be rejected", rejected)
        } finally {
            try {
                ssl?.close()
            } catch (_: Exception) {
                // ignore
            }
            harness.stop()
        }
    }

    @Test
    fun secondSubscribeWhileOneSessionIsSubscribedIsBusyAndClosed() {
        val harness = Harness()
        var first: LinkConnection? = null
        var second: LinkConnection? = null
        try {
            harness.start()
            first = harness.connect()
            val snapshot = harness.subscribe(first)
            assertNotNull("first session subscribes", snapshot)

            second = harness.connect()
            val secondHello = harness.readMatching(second) { it is HelloMessage } as? HelloMessage
            assertNotNull(secondHello)
            second.send(
                HelloMessage(
                    protocol = BridgeProtocol.VERSION,
                    device = BridgeDevice(harness.pcIdentity.deviceId, "Test PC", "windows", "0.1.0"),
                    capabilities = FakePc.PC_CAPABILITIES.toList(),
                ),
            )
            second.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            val busy = harness.readMatching(second, 3_000) { it is ErrorMessage && it.code == BridgeErrorCodes.BUSY }
            assertNotNull("second subscribe must be refused busy", busy)
            harness.assertClosed(second)

            // The first subscribed session keeps working.
            first.send(ActionMessage("a1", "tap", x = 10, y = 10))
            val result = harness.readMatching(first) { it is ActionResultMessage && it.id == "a1" } as? ActionResultMessage
            assertNotNull("first session still works", result)
            assertTrue(result!!.ok)
        } finally {
            second?.close()
            first?.close()
            harness.stop()
        }
    }

    @Test
    fun sensorDisconnectClosesLiveSessionsWithPermissionDenied() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            harness.runtime.onSensorDisconnected()
            val error = harness.readMatching(client, 3_000) { it is ErrorMessage && it.code == BridgeErrorCodes.PERMISSION_DENIED } as? ErrorMessage
            assertNotNull("session must receive permission_denied", error)
            harness.assertClosed(client)
            assertFalse(harness.runtime.state.value.sensorConnected)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun turningTheSettingOffRevokesImmediately() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            harness.runtime.setSettingEnabled(false)
            val error = harness.readMatching(client, 3_000) { it is ErrorMessage && it.code == BridgeErrorCodes.PERMISSION_DENIED } as? ErrorMessage
            assertNotNull("revocation must close the session with permission_denied", error)
            harness.assertClosed(client)
            assertFalse(harness.runtime.state.value.listening)
            assertFalse(harness.runtime.state.value.enabled)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun turningTheSettingOffHandsTheSessionCloseToTheTeardownExecutor() {
        // Issue #53 finding 1: the close joins each session sender (up to 3 s per
        // session) and the Settings toggle calls it on the main thread. The
        // caller must return after handing the work off, never after closing.
        val queued = LinkedBlockingQueue<Runnable>()
        val harness = Harness(teardown = Executor { queued.add(it) })
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            harness.runtime.setSettingEnabled(false)
            // The caller already returned: nothing was sent on the caller thread.
            assertNull(
                "the session close must not run on the caller thread",
                harness.readMatching(client, 400) { it is ErrorMessage },
            )
            val task = queued.poll(1, TimeUnit.SECONDS)
            assertNotNull("the session close must be queued on the teardown executor", task)
            task!!.run()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.code == BridgeErrorCodes.PERMISSION_DENIED
            } as? ErrorMessage
            assertNotNull("running the queued teardown still revokes the session", error)
            harness.assertClosed(client)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun rapidStopStartDoesNotResurrectTheOrphanSnapshotWorker() {
        // Issue #53 finding 2: stopWorkers does not join, so a worker blocked in a
        // slow accessibility read resumed after a quick restart used to keep
        // pumping beside the new one. The generation counter must retire it.
        val harness = Harness()
        var first: LinkConnection? = null
        var second: LinkConnection? = null
        val blocked = CountDownLatch(1)
        val release = CountDownLatch(1)
        val firstRead = AtomicBoolean(true)
        val baseline = liveSnapshotThreads()
        try {
            harness.start()
            harness.windows.beforeRead = {
                if (firstRead.compareAndSet(true, false)) {
                    blocked.countDown()
                    // A slow accessibility read ignores interrupts: only the
                    // generation check may retire this worker after the restart.
                    while (release.count > 0) {
                        try {
                            release.await(1, TimeUnit.SECONDS)
                        } catch (_: InterruptedException) {
                            // keep waiting, like a blocked source read
                        }
                    }
                }
            }
            first = harness.connect()
            harness.subscribe(first, awaitSnapshot = false)
            assertTrue("the snapshot worker must reach the gated read", blocked.await(5, TimeUnit.SECONDS))

            // Rapid off/on while the first worker is still blocked in the read.
            harness.runtime.stopListening()
            assertTrue(harness.runtime.startListening(0))
            second = harness.connect(harness.runtime.state.value.port)
            assertNotNull(harness.subscribe(second))

            release.countDown()
            val settled = waitUntil(5_000) { liveSnapshotThreads() - baseline == 1 }
            assertTrue(
                "a rapid restart must leave exactly one snapshot worker, saw ${liveSnapshotThreads() - baseline}",
                settled,
            )
        } finally {
            release.countDown()
            first?.close()
            second?.close()
            harness.stop()
        }
    }

    @Test
    fun forgottenPeerHasItsBridgeSessionsClosed() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            harness.trust.forget(harness.peer.fingerprint)
            harness.runtime.closePeerConnections(harness.peer.fingerprint)
            // The socket goes away; reads end without a protocol error.
            harness.assertClosed(client)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun oversizeSnapshotIsRebuiltSmallerInsteadOfSentOversize() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.windows.windows = listOf(hugeWindowTree(2_000))
            harness.start()
            client = harness.connect()
            val snapshot = harness.subscribe(client)
            assertNotNull("the oversize tree must be rebuilt and delivered", snapshot)
            // The first rebuild is free (no re-traversal) and now also drops the
            // label, which duplicated the text: it fits without truncation.
            assertFalse("rebuilt snapshot must not need truncation", snapshot!!.truncated)
            assertEquals(2_000, snapshot.nodes.size)
            assertEquals("the first rebuild must not re-traverse", 1, harness.windows.readCount)
            assertEquals(0, harness.runtime.counters().oversizeSkips)
            assertEquals(1, harness.runtime.counters().snapshotsEmitted)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun oversizeTreeThatStaysOversizeAfterTextDropsIsTruncatedByTheCapLadder() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.windows.windows = listOf(maximalWindowTree(2_000))
            harness.start()
            client = harness.connect()
            val snapshot = harness.subscribe(client)
            assertNotNull("the capped rebuild must deliver", snapshot)
            assertTrue("the capped rebuild must report truncation", snapshot!!.truncated)
            assertTrue("the cap ladder must drop nodes: ${snapshot.nodes.size}", snapshot.nodes.size < 2_000)
            assertTrue("the ladder must re-traverse", harness.windows.readCount >= 2)
            assertEquals(1, harness.runtime.counters().snapshotsEmitted)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun oversizeRebuildReadFailureSkipsTheSnapshotAndCountsIt() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.windows.windows = listOf(maximalWindowTree(2_000))
            // The initial build reads; the rebuild's re-traversal fails.
            harness.windows.readFailAfter = 1
            harness.start()
            client = harness.connect()
            assertNotNull(harness.readMatching(client) { it is HelloMessage })
            client.send(
                HelloMessage(
                    protocol = BridgeProtocol.VERSION,
                    device = BridgeDevice(harness.pcIdentity.deviceId, "Test PC", "windows", "0.1.0"),
                    capabilities = FakePc.PC_CAPABILITIES.toList(),
                ),
            )
            client.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            assertTrue(
                "the failed rebuild must count an oversize skip",
                waitUntil(5_000) { harness.runtime.counters().oversizeSkips == 1 },
            )
            assertEquals(0, harness.runtime.counters().snapshotsEmitted)
            assertEquals(2, harness.windows.readCount)
            assertNull("no snapshot after a failed rebuild", harness.readMatching(client, 600) { it is SnapshotMessage })
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun forgottenPeerQueuedActionsNeverExecute() {
        val harness = Harness()
        var client: LinkConnection? = null
        val executing = CountDownLatch(1)
        val release = CountDownLatch(1)
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            harness.windows.beforePress = {
                executing.countDown()
                release.await(5, TimeUnit.SECONDS)
            }
            client.send(ActionMessage("a1", "tap", x = 10, y = 10))
            assertTrue("the first action starts", executing.await(2, TimeUnit.SECONDS))
            harness.now += 150
            client.send(ActionMessage("a2", "tap", x = 20, y = 20))
            harness.now += 150
            client.send(ActionMessage("a3", "tap", x = 30, y = 30))
            // Let the read thread enqueue a2/a3 behind the blocked a1.
            Thread.sleep(500)
            harness.trust.forget(harness.peer.fingerprint)
            harness.runtime.closePeerConnections(harness.peer.fingerprint)
            release.countDown()
            // a1 (already executing) completes; a2/a3 must be dropped, not run.
            assertTrue("a1 completes", waitUntil(5_000) { harness.runtime.counters().actionsOk >= 1 })
            Thread.sleep(300)
            assertEquals("only a1 may execute", 1, harness.runtime.counters().actionsOk)
            assertEquals(listOf(10 to 10), harness.windows.pressCalls)
        } finally {
            release.countDown()
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun notificationDetailNamesTheRealRestartPath() {
        val runtime = BridgeRuntime(FakeTrust(testIdentity("phone")))
        try {
            val detail = runtime.notificationDetail()
            assertTrue("the copy must say where to restart: $detail", detail.contains("Clopsie Settings"))
            assertTrue("the copy must say the user can start it again: $detail", detail.contains("start it again"))
            assertFalse("nothing prompts the user automatically: $detail", detail.contains("asks you"))
        } finally {
            runtime.shutdown()
        }
    }

    @Test
    fun aThrottledCaptureIsRetriedInsteadOfFailed() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            harness.frames.resultProvider = { BridgeGrabResult.RetryLater }
            client.send(CaptureMessage("cap-throttled"))
            // The platform throttle leaves the capture queued: no error frame.
            assertNull("a throttled capture must not fail", harness.readMatching(client, 400) { it is ErrorMessage })
            harness.frames.resultProvider = { BridgeGrabResult.Success("handle", 720, 1_600) }
            harness.now += 400
            val shot = harness.readMatching(client, 3_000) {
                it is ScreenshotMessage && it.captureId == "cap-throttled"
            } as? ScreenshotMessage
            assertNotNull("a throttled capture must be retried and answered", shot)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aCaptureThrottledPastTheDeadlineIsAnsweredAndTheQueueAdvances() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            harness.frames.resultProvider = { BridgeGrabResult.RetryLater }
            harness.runtime.onSessionCapture(session, "cap-stuck")
            // First platform grab is throttled; the capture starts its retry budget.
            harness.now += 400
            val beforeFirst = harness.frames.grabCount
            harness.runtime.pumpScreenshots()
            assertEquals("the capture must try the platform", beforeFirst + 1, harness.frames.grabCount)
            val retryStart = harness.now
            // Still inside the 2 s budget: another throttle retry, no error yet.
            harness.now += 400
            harness.runtime.pumpScreenshots()
            assertEquals("the capture must keep retrying", beforeFirst + 2, harness.frames.grabCount)
            assertNull(
                "a throttled capture must not fail before the deadline",
                harness.readMatching(client, 300) { it is ErrorMessage },
            )
            // Past the retry deadline the capture is answered and the queue advances.
            harness.now = retryStart + 2_100
            harness.runtime.pumpScreenshots()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.message.contains("cap-stuck")
            } as? ErrorMessage
            assertNotNull("a capture throttled past the deadline must be answered", error)
            assertEquals(BridgeErrorCodes.BUSY, error!!.code)

            // The stuck capture no longer heads the queue: the next one is served.
            harness.frames.resultProvider = { BridgeGrabResult.Success("handle", 720, 1_600) }
            harness.now += 400
            harness.runtime.onSessionCapture(session, "cap-next")
            harness.runtime.pumpScreenshots()
            val shot = harness.readMatching(client, 3_000) {
                it is ScreenshotMessage && it.captureId == "cap-next"
            } as? ScreenshotMessage
            assertNotNull("the queue must advance after the deadline answer", shot)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aCaptureQueuedDuringAStreamGrabSkipsTheStreamEncode() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            // A capture arrives while the stream grab is in flight.
            harness.frames.beforeGrab = {
                harness.frames.beforeGrab = null
                harness.runtime.onSessionCapture(session, "cap-during-stream")
            }
            harness.now += 400
            val encodesBefore = harness.encoder.calls.size
            harness.runtime.pumpScreenshots()
            assertEquals(
                "a stream grab that raced a queued capture must not spend an encode",
                encodesBefore,
                harness.encoder.calls.size,
            )
            harness.now += 400
            harness.runtime.pumpScreenshots()
            val shot = harness.readMatching(client, 3_000) {
                it is ScreenshotMessage && it.captureId == "cap-during-stream"
            } as? ScreenshotMessage
            assertNotNull("the capture is answered by the next grab", shot)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aStreamFrameHeldBehindACaptureAnswerIsStillDelivered() {
        var size = 100_000
        val harness = Harness(encodedSize = { size })
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            val lock = outboundLock(session)
            // A different JPEG guarantees the stream frame below is a change, not
            // a repeat suppressed by an earlier subscribe-time fingerprint.
            size = 120_000
            synchronized(lock) {
                harness.now += 400
                harness.runtime.onSessionCapture(session, "cap-pending")
                harness.runtime.pumpScreenshots() // the capture answer is offered
                harness.now += 400
                harness.runtime.pumpScreenshots() // stream grab while the answer waits
                harness.now += 400
                harness.runtime.pumpScreenshots() // static screen: unchanged frame skipped
                size = 130_000
                harness.now += 400
                harness.runtime.pumpScreenshots() // changed frame replaces the held stream frame
            }
            val capture = harness.readMatching(client, 3_000) {
                it is ScreenshotMessage && it.captureId == "cap-pending"
            }
            assertNotNull("the pending capture answer is delivered", capture)
            val streamed = harness.readMatching(client, 1_500) {
                it is ScreenshotMessage && it.captureId == null
            } as? ScreenshotMessage
            assertNotNull("the stream frame held behind the capture answer must still be sent", streamed)
            assertEquals(
                "a static frame must not suppress the next changed stream frame",
                130_000,
                Base64.getDecoder().decode(streamed!!.data).size,
            )
            assertEquals(1, harness.runtime.counters().streamUnchangedSkips)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun degradingTheSensorAnswersQueuedCapturesInsteadOfLeavingThem() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            harness.frames.resultProvider = { BridgeGrabResult.RetryLater }
            client.send(CaptureMessage("cap-degraded"))
            assertTrue(waitUntil(3_000) { harness.frames.grabCount >= 1 })
            harness.runtime.onSensorInterrupted()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.message.contains("cap-degraded")
            } as? ErrorMessage
            assertNotNull("a degraded sensor must answer queued captures", error)
            assertEquals(BridgeErrorCodes.UNAVAILABLE, error!!.code)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun grabSpacingKeepsAMarginOverThePlatformFloor() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            assertTrue("the stream must grab once", waitUntil(2_000) { harness.frames.grabCount >= 1 })
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            // The platform floors takeScreenshot at 333 ms: 350 ms leaves 17 ms of
            // margin and still hits error 3. 360 ms must be refused, 400 ms allowed.
            harness.now += 360
            val grabs = harness.frames.grabCount
            harness.runtime.pumpScreenshots()
            assertEquals("360 ms is still inside the grab spacing", grabs, harness.frames.grabCount)
            harness.now += 200
            harness.runtime.pumpScreenshots()
            assertTrue("400 ms spacing allows the next grab", harness.frames.grabCount > grabs)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun grabSpacingUsesTheMonotonicClockNotTheWallClock() {
        val harness = Harness(separateMonotonicClock = true)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            assertTrue("the stream must grab once", waitUntil(2_000) { harness.frames.grabCount >= 1 })
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            // The wall clock jumps 10 s (NTP or a manual time change) while the
            // monotonic clock moved 250 ms: past the 200 ms fps slot, still inside
            // the 400 ms platform spacing.
            harness.now += 10_000
            harness.monotonicNow += 250
            val grabs = harness.frames.grabCount
            harness.runtime.pumpScreenshots()
            assertEquals("a wall-clock jump must not shorten the grab spacing", grabs, harness.frames.grabCount)
            // Once the monotonic interval passes, the grab is allowed again. The
            // fps slot shares the monotonic clock, so no wall-clock bump is needed.
            harness.monotonicNow += 400
            harness.runtime.pumpScreenshots()
            assertTrue("the monotonic interval allows the next grab", harness.frames.grabCount > grabs)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun theFpsSlotUsesTheMonotonicClockNotTheWallClock() {
        val harness = Harness(separateMonotonicClock = true)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            assertTrue("the stream must grab once", waitUntil(2_000) { harness.frames.grabCount >= 1 })
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val grabs = harness.frames.grabCount
            // A backward NTP correction puts the wall clock 30 s behind the last
            // fps slot. A wall-clock slot would refuse frames until the wall clock
            // caught up again; the monotonic slot keeps streaming.
            harness.now -= 30_000
            harness.monotonicNow += 400
            harness.runtime.pumpScreenshots()
            assertTrue(
                "a backward wall-clock jump must not stall the fps slot",
                harness.frames.grabCount > grabs,
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun secureWindowCaptureAnswersWithTheContractCode() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.frames.resultProvider = { BridgeGrabResult.SecureWindow("the window blocks screenshots") }
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            client.send(CaptureMessage("cap-sec"))
            val error = harness.readMatching(client, 3_000) { it is ErrorMessage && it.code == BridgeErrorCodes.SECURE_WINDOW } as? ErrorMessage
            assertNotNull("secure window must answer secure_window", error)
            assertTrue("the failure must carry the capture id: ${error?.message}", error?.message?.contains("cap-sec") == true)
            assertEquals(1, harness.runtime.counters().secureWindowSkips)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun degradedSensorFailsActionsUntilItReconnects() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            harness.runtime.onSensorInterrupted()
            client.send(ActionMessage("a1", "tap", x = 10, y = 10))
            val result = harness.readMatching(client, 3_000) { it is ActionResultMessage && it.id == "a1" } as? ActionResultMessage
            assertNotNull(result)
            assertFalse(result!!.ok)
            assertEquals(BridgeActionCodes.FAILED, result.code)
            assertTrue("error must name the accessibility service: ${result.error}", result.error?.contains("accessibility") == true)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun runtimeRefusesActionsInSensitivePackagesByDefault() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.windows.windows = listOf(
                rawWindow(
                    packageName = "com.android.settings",
                    root = rawNode(
                        packageName = "com.android.settings",
                        children = listOf(
                            rawNode(
                                className = "android.widget.Button",
                                packageName = "com.android.settings",
                                text = "Uninstall",
                                clickable = true,
                                bounds = BridgeBounds(0, 100, 200, 200),
                            ),
                        ),
                    ),
                ),
            )
            harness.start()
            client = harness.connect()
            val snapshot = harness.subscribe(client)
            assertNotNull("first snapshot", snapshot)
            assertEquals("com.android.settings", snapshot!!.packageName)

            client.send(ActionMessage("a1", "tap", x = 100, y = 150))
            val result = harness.readMatching(client, 3_000) {
                it is ActionResultMessage && it.id == "a1"
            } as? ActionResultMessage
            assertNotNull("action.result", result)
            assertFalse("sensitive package action must be refused", result!!.ok)
            assertEquals(BridgeActionCodes.FAILED, result.code)
            assertTrue(
                "error must name the sensitive-package denylist: ${result.error}",
                result.error?.contains("sensitive-package denylist") == true,
            )
            assertEquals(0, harness.runtime.counters().actionsOk)
            assertEquals(1, harness.runtime.counters().actionsFailed)
            assertEquals(0, harness.windows.pressCalls.size)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun streamingFramesCarryNoCaptureIdAndUnchangedFramesAreNotResent() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            // The first streamed frame can reach the wire before the subscribe
            // snapshot, so collect both in whatever order they arrive instead of
            // letting the snapshot read swallow the frame.
            harness.subscribe(client, includeScreenshots = true, awaitSnapshot = false)
            var snapshot: SnapshotMessage? = null
            var streamed: ScreenshotMessage? = null
            val deadline = System.nanoTime() + 5_000_000_000L
            while (System.nanoTime() < deadline && (snapshot == null || streamed == null)) {
                when (val read = harness.readFrame(client)) {
                    is ClientRead.Message -> when (val message = read.message) {
                        is SnapshotMessage -> if (snapshot == null) snapshot = message
                        is ScreenshotMessage -> if (streamed == null) streamed = message
                        else -> Unit
                    }
                    is ClientRead.Eof -> break
                    is ClientRead.Timeout -> Unit
                }
            }
            assertNotNull("subscribe snapshot", snapshot)
            assertNotNull("a streamed frame on change", streamed)
            assertNull("a streamed frame carries no capture id", streamed!!.captureId)
            val grabsAfterFirst = harness.frames.grabCount
            // Time passes and an accessibility event arrives, but the pixels are
            // unchanged: the fps slot grabs again, the frame is not resent.
            harness.now += 1_000
            harness.runtime.onBridgeEvent(null)
            assertTrue(
                "the fps slot must still grab to detect change",
                waitUntil(2_000) { harness.frames.grabCount > grabsAfterFirst },
            )
            assertTrue(
                "the unchanged frame must be fingerprinted and skipped",
                waitUntil(2_000) { harness.runtime.counters().streamUnchangedSkips == 1 },
            )
            assertNull(
                "unchanged frames are not resent",
                harness.readMatching(client, 300) { it is ScreenshotMessage },
            )
            assertEquals(1, harness.runtime.counters().streamUnchangedSkips)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun eventlessChangingFramesStreamAtTheEffectiveFps() {
        // Each encode returns a different JPEG: the pixels keep changing even
        // though no accessibility event ever fires (video, games, canvas).
        var encodes = 0
        val harness = Harness(encodedSize = { 100_000 + (encodes++ % 2) })
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            val baseline = harness.frames.grabCount
            val delivered = mutableListOf<ScreenshotMessage>()
            // Four fps slots. The screenshot slot is latest-wins by design, so
            // a slow runner may replace one frame; the stream must still flow.
            repeat(4) { index ->
                harness.now += 400 // one stream slot (200 ms) plus the shared grab interval
                assertTrue(
                    "the fps slot must grab without any accessibility event (step $index)",
                    waitUntil(2_000) { harness.frames.grabCount > baseline + index },
                )
                val frame = harness.readMatching(client, 500) { it is ScreenshotMessage } as? ScreenshotMessage
                if (frame != null) delivered.add(frame)
            }
            assertTrue("eventless changing frames must stream: delivered ${delivered.size}", delivered.size >= 2)
            assertTrue(
                "every grab must be offered to the stream: ${harness.runtime.counters().screenshotsSent}",
                waitUntil(2_000) { harness.runtime.counters().screenshotsSent >= 4 },
            )
            assertEquals(0, harness.runtime.counters().eventsMarked)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun captureRoundTripStaysWellUnderTheOldSenderPoll() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            val startedAt = System.nanoTime()
            client.send(CaptureMessage("cap-latency"))
            val shot = harness.readMatching(client, 3_000) {
                it is ScreenshotMessage && it.captureId == "cap-latency"
            } as? ScreenshotMessage
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L
            assertNotNull(shot)
            // Design p95 budget is 400 ms; the loopback bound is looser only to
            // absorb CI scheduling, and is still far below the old 1 s poll path.
            assertTrue("capture round trip took ${elapsedMs}ms", elapsedMs < 750)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun unsubscribedSecondSessionCaptureIsRefusedBusyWithItsId() {
        val harness = Harness()
        var first: LinkConnection? = null
        var second: LinkConnection? = null
        try {
            harness.start()
            first = harness.connect()
            assertNotNull(harness.subscribe(first))
            second = harness.connect()
            assertNotNull(harness.readMatching(second) { it is HelloMessage })
            second.send(
                HelloMessage(
                    protocol = BridgeProtocol.VERSION,
                    device = BridgeDevice(harness.pcIdentity.deviceId, "Test PC", "windows", "0.1.0"),
                    capabilities = FakePc.PC_CAPABILITIES.toList(),
                ),
            )
            second.send(CaptureMessage("cap-second"))
            val error = harness.readMatching(second, 3_000) { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.BUSY, error?.code)
            assertTrue("the refusal must carry the id: ${error?.message}", error?.message?.contains("cap-second") == true)
            assertEquals("an unsubscribed session must not grab frames", 0, harness.frames.grabCount)
        } finally {
            second?.close()
            first?.close()
            harness.stop()
        }
    }

    @Test
    fun overlappingCapturesAreAllAnsweredWithTheirIds() {
        val harness = Harness()
        var client: LinkConnection? = null
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            // The runtime's single subscribed session, reached directly so the
            // overlapping captures do not depend on read-thread timing.
            val field = BridgeRuntime::class.java.getDeclaredField("subscribedSession")
            field.isAccessible = true
            val session = field.get(harness.runtime) as BridgeSession
            // Hold the worker inside the first grab so the next captures queue up.
            harness.frames.resultProvider = {
                if (entered.count > 0) {
                    entered.countDown()
                    release.await(5, TimeUnit.SECONDS)
                }
                BridgeGrabResult.Success("handle", 720, 1_600)
            }
            harness.runtime.onSessionCapture(session, "cap-1")
            assertTrue("the first capture starts", entered.await(5, TimeUnit.SECONDS))
            harness.runtime.onSessionCapture(session, "cap-2")
            harness.runtime.onSessionCapture(session, "cap-3")
            release.countDown()
            val ids = ArrayList<String?>()
            for (index in 1..3) {
                // The platform allows one grab at a time: let the shared
                // interval pass before the next queued capture is retried.
                if (index > 1) harness.now += 400
                val shot = harness.readMatching(client, 3_000) {
                    it is ScreenshotMessage && it.captureId == "cap-$index"
                } as? ScreenshotMessage
                ids.add(shot?.captureId)
            }
            assertEquals("every overlapping capture keeps its correlation", listOf("cap-1", "cap-2", "cap-3"), ids)
            assertEquals(3, harness.frames.grabCount)
        } finally {
            release.countDown()
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aCaptureOlderThanTheAnswerBoundIsAnsweredBusyInsteadOfSentStale() {
        val harness = Harness(separateMonotonicClock = true)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            val grabsBefore = harness.frames.grabCount
            val sentBefore = harness.runtime.counters().screenshotsSent
            // Throttled so a stale path that reached the platform would still
            // send nothing: the answer has to come from the age bound itself.
            harness.frames.resultProvider = { BridgeGrabResult.RetryLater }
            harness.runtime.onSessionCapture(session, "cap-expired")
            // The PC gives a capture 5 s; 4 s is the answer bound. A frame sent
            // after it carries an id whose PC waiter is gone, and the PC treats an
            // unknown capture id as capture_id_mismatch (fatal, closes the bridge).
            harness.monotonicNow += 4_000
            harness.now += 4_000
            harness.runtime.pumpScreenshots()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.message.contains("cap-expired")
            } as? ErrorMessage
            assertNotNull("an expired capture must still be answered with its id", error)
            assertEquals(BridgeErrorCodes.BUSY, error!!.code)
            assertEquals("an expired answer must not spend a platform grab", grabsBefore, harness.frames.grabCount)
            assertEquals(sentBefore, harness.runtime.counters().screenshotsSent)
            assertNull(
                "no frame may carry an expired capture id",
                harness.readMatching(client, 300) {
                    it is ScreenshotMessage && it.captureId == "cap-expired"
                },
            )
            // The queue advanced: the next capture is served normally.
            harness.frames.resultProvider = { BridgeGrabResult.Success("handle", 720, 1_600) }
            harness.monotonicNow += 400
            harness.now += 400
            harness.runtime.onSessionCapture(session, "cap-fresh")
            harness.runtime.pumpScreenshots()
            val shot = harness.readMatching(client, 3_000) {
                it is ScreenshotMessage && it.captureId == "cap-fresh"
            } as? ScreenshotMessage
            assertNotNull("the queue must advance past the expired capture", shot)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aCaptureThatOutlivesTheBoundWhileEncodingIsAnsweredBusy() {
        var created: Harness? = null
        val harness = Harness(
            separateMonotonicClock = true,
            encodedSize = {
                // Encoding alone outlives the 4 s answer bound: the frame must not
                // be offered with an id whose PC waiter is already gone.
                created?.let { it.monotonicNow += 4_100 }
                100_000
            },
        )
        created = harness
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            val sentBefore = harness.runtime.counters().screenshotsSent
            harness.monotonicNow += 400
            harness.now += 400
            harness.runtime.onSessionCapture(session, "cap-slow-encode")
            harness.runtime.pumpScreenshots()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.message.contains("cap-slow-encode")
            } as? ErrorMessage
            assertNotNull("a capture answered past the bound must be refused with its id", error)
            assertEquals(BridgeErrorCodes.BUSY, error!!.code)
            assertEquals("the aged frame must not be offered", sentBefore, harness.runtime.counters().screenshotsSent)
            assertNull(
                "the aged frame must not reach the PC",
                harness.readMatching(client, 300) {
                    it is ScreenshotMessage && it.captureId == "cap-slow-encode"
                },
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aFullCaptureAnswerQueueAnswersBusyAndKeepsTheFirstAnswers() {
        val harness = Harness(separateMonotonicClock = true)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            val sentBefore = harness.runtime.counters().screenshotsSent
            val droppedBefore = harness.runtime.counters().screenshotsDropped
            val accepted = BridgeSession.MAX_PENDING_CAPTURE_ANSWERS
            // One shared grab interval up front so the first fill grab is never
            // throttled by a subscribe-time stream grab.
            harness.monotonicNow += 400
            harness.now += 400
            // Hold the session lock so the sender cannot drain the ordered answer
            // queue while the test fills it one past its bound.
            synchronized(outboundLock(session)) {
                repeat(accepted + 1) { index ->
                    harness.monotonicNow += 400
                    harness.now += 400
                    harness.runtime.onSessionCapture(session, "cap-q$index")
                    harness.runtime.pumpScreenshots()
                }
            }
            val ids = ArrayList<String?>()
            var busy: ErrorMessage? = null
            val refusalId = "cap-q$accepted"
            val deadline = System.nanoTime() + 5_000_000_000L
            while (System.nanoTime() < deadline && (ids.size < accepted || busy == null)) {
                when (val read = harness.readFrame(client)) {
                    is ClientRead.Message -> when (val message = read.message) {
                        // Stream frames carry no capture id and may still be in
                        // flight from subscribe time: only answers count here.
                        is ScreenshotMessage -> message.captureId?.let { ids.add(it) }
                        is ErrorMessage -> if (message.message.contains(refusalId)) busy = message
                        else -> Unit
                    }
                    is ClientRead.Eof -> break
                    is ClientRead.Timeout -> Unit
                }
            }
            assertEquals(
                "the accepted answers keep their arrival order",
                (0 until accepted).map { "cap-q$it" },
                ids,
            )
            assertEquals(BridgeErrorCodes.BUSY, busy?.code)
            assertTrue(
                "the refusal must carry the overflowed id: ${busy?.message}",
                busy?.message?.contains(refusalId) == true,
            )
            assertEquals(sentBefore + accepted, harness.runtime.counters().screenshotsSent)
            assertEquals(droppedBefore + 1, harness.runtime.counters().screenshotsDropped)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun belowApi30ACaptureIsRefusedUnavailableWithoutAGrab() {
        val harness = Harness(frameSource = FakeFrameSource(supported = false))
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            client.send(CaptureMessage("cap-api29"))
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.message.contains("cap-api29")
            } as? ErrorMessage
            assertNotNull("an unsupported frame source must answer the capture", error)
            assertEquals(BridgeErrorCodes.UNAVAILABLE, error!!.code)
            assertTrue(
                "the refusal must name the API floor: ${error.message}",
                error.message.contains("Android 11 or newer"),
            )
            assertEquals("an unsupported frame source must not grab", 0, harness.frames.grabCount)
            assertEquals("an unsupported frame source must not stream", 0, harness.runtime.counters().screenshotsSent)
            assertNull(
                "the refused capture must not be answered twice",
                harness.readMatching(client, 500) { it is ErrorMessage },
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun aDisconnectedSensorDrainsQueuedCapturesWithoutADegrade() {
        val appended = CopyOnWriteArrayList<Runnable>()
        val harness = Harness(teardown = Executor { appended.add(it) })
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client, includeScreenshots = true))
            stopRuntimeWorkers(harness.runtime)
            awaitNoBridgeWorkers()
            val session = subscribedSessionOf(harness.runtime)
            harness.frames.resultProvider = { BridgeGrabResult.RetryLater }
            harness.runtime.onSessionCapture(session, "cap-disconnected")
            val grabsBefore = harness.frames.grabCount
            // The session close is handed to the teardown executor (held here), so
            // the session is still live and the drain runs with sensor == null and
            // the degrade flag clear.
            harness.runtime.onSensorDisconnected()
            assertFalse("the sensor is gone, not degraded", harness.runtime.state.value.sensorDegraded)
            harness.runtime.pumpScreenshots()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.message.contains("cap-disconnected")
            } as? ErrorMessage
            assertNotNull("a missing sensor must answer queued captures", error)
            assertEquals(BridgeErrorCodes.UNAVAILABLE, error!!.code)
            assertTrue(
                "the drain must name the disconnected sensor: ${error.message}",
                error.message.contains("disconnected"),
            )
            assertEquals("a drained capture must not spend a grab", grabsBefore, harness.frames.grabCount)
            harness.runtime.pumpScreenshots()
            assertNull(
                "a drained capture must be answered once",
                harness.readMatching(client, 400) { it is ErrorMessage },
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun consumerGateIsInertWhileTheSettingIsOff() {
        val trust = FakeTrust(testIdentity("phone"))
        val runtime = BridgeRuntime(
            trust,
            FakeJpegEncoder { _, _ -> 100_000 },
            disclaimer = InMemoryBridgeDisclaimerAcknowledgement(true),
        )
        val windows = FakeWindowSource()
        try {
            runtime.onSensorConnected(FakeSensor(windows, FakeFrameSource()))
            // Setting off: the consumer is inert even though the service is connected.
            assertFalse(runtime.isBridgeConsumerActive)
            runtime.onBridgeEvent("Settings")
            runtime.pumpSnapshot()
            assertEquals(0, runtime.counters().eventsMarked)
            assertEquals(0, windows.readCount)

            // Setting on: events pass the gate and mark the snapshot dirty.
            runtime.setSettingEnabled(true)
            assertTrue(runtime.isBridgeConsumerActive)
            runtime.onBridgeEvent(null)
            assertEquals(1, runtime.counters().eventsMarked)

            // An interrupt degrades the consumer until the service reconnects.
            runtime.onSensorInterrupted()
            assertFalse(runtime.isBridgeConsumerActive)
            runtime.onBridgeEvent(null)
            assertEquals(1, runtime.counters().eventsMarked)
        } finally {
            runtime.shutdown()
        }
    }

    @Test
    fun connectionBoundsRefuseMoreThanTwoSocketsPerSource() {
        val harness = Harness()
        val opened = ArrayList<LinkConnection>()
        try {
            harness.start()
            // LinkServer-style admission with bridge-sized numbers: 4 sockets
            // total, 2 per source. From one loopback source the third socket is
            // refused at accept: the server closes it, so the TLS handshake on
            // the client cannot complete.
            repeat(2) {
                opened.add(harness.connect())
            }
            val thirdRefused = try {
                val third = harness.connect()
                opened.add(third)
                // If the connect somehow completed, the server must still drop it.
                Thread.sleep(300)
                harness.readFrame(third) is ClientRead.Eof
            } catch (_: Exception) {
                true
            }
            assertTrue("the per-source limit (2) must refuse the third socket", thirdRefused)
            // The two admitted sockets stay usable.
            val hello = harness.readMatching(opened[0], 3_000) { it is HelloMessage } as? HelloMessage
            assertNotNull("admitted sockets keep their session", hello)
        } finally {
            for (client in opened) {
                try {
                    client.close()
                } catch (_: Exception) {
                    // ignore
                }
            }
            harness.stop()
        }
    }

    @Test
    fun pairedPeerWithoutControlConsentIsRefusedWithControlNotAllowed() {
        // Issue #60: a Link pairing made for file/text transfer must not grant
        // remote control by itself. Default is deny; the phone must answer
        // `error control_not_allowed` before any hello/snapshot/action flows.
        val harness = Harness(autoAllowControl = false)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            val first = harness.readFrame(client)
            val message = (first as? ClientRead.Message)?.message
            assertTrue("expected error control_not_allowed, got $message", message is ErrorMessage)
            assertEquals("control_not_allowed", (message as ErrorMessage).code)
            harness.assertClosed(client)
            assertNull("no session may be created without consent", harness.runtime.state.value.controllingPeerName)
            assertNotNull(
                "Link pairing must remain intact for file and text transfer",
                harness.trust.pairedPeer(harness.peer.fingerprint),
            )
            // The on-phone dialog gets the peer name and fingerprint to ask about.
            val pending = harness.runtime.state.value.pendingControlRequest
            assertNotNull("a denied connection must raise the on-phone consent prompt", pending)
            assertEquals(harness.peer.name, pending!!.peerName)
            assertEquals(LinkCrypto.normalizeFingerprint(harness.peer.fingerprint), pending.fingerprint)
            // The refusal is in the audit with no typed text or error payload.
            val audit = harness.runtime.actionAudit.value
            assertTrue(
                "denied connection must be audited: $audit",
                audit.any {
                    it.action == "control_denied" &&
                        it.peer == harness.peer.name &&
                        it.result == "denied" &&
                        it.code == "control_not_allowed"
                },
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun grantingControlConsentAllowsControlWithoutRepairing() {
        val harness = Harness(autoAllowControl = false)
        var client: LinkConnection? = null
        var second: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            val first = harness.readFrame(client)
            assertEquals("control_not_allowed", ((first as? ClientRead.Message)?.message as? ErrorMessage)?.code)
            harness.assertClosed(client)

            harness.runtime.grantControlConsent(harness.peer.fingerprint)
            assertTrue(harness.runtime.isControlAllowed(harness.peer.fingerprint))
            assertNull("granting clears the prompt", harness.runtime.state.value.pendingControlRequest)

            // Same Link pairing, no re-pair: control now works.
            second = harness.connect()
            val snapshot = harness.subscribe(second)
            assertNotNull("granted peer gets a snapshot", snapshot)
            assertEquals(harness.peer.name, harness.runtime.state.value.controllingPeerName)
            val notification = harness.runtime.notificationText()
            assertTrue("controlling notification names the peer: $notification", notification.contains(harness.peer.name))
            assertTrue("controlling notification says controlling: $notification", notification.contains("controlling"))

            harness.now += 150
            second.send(ActionMessage("a1", "tap", x = 10, y = 10))
            val result = harness.readMatching(second, 3_000) {
                it is ActionResultMessage && it.id == "a1"
            } as? ActionResultMessage
            assertNotNull("granted peer action result", result)
            assertTrue("granted peer action must run", result!!.ok)

            val audit = harness.runtime.actionAudit.value
            assertTrue("grant must be audited", audit.any { it.action == "consent_granted" && it.peer == harness.peer.name })
            assertTrue(
                "action must be audited with peer and result: $audit",
                audit.any { it.action == "tap" && it.peer == harness.peer.name && it.result == "ok" },
            )
        } finally {
            second?.close()
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun revokingControlConsentClosesLiveSessionImmediately() {
        val harness = Harness()
        var client: LinkConnection? = null
        var second: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            assertTrue(harness.runtime.isControlAllowed(harness.peer.fingerprint))

            harness.runtime.revokeControlConsent(harness.peer.fingerprint)
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.code == "control_not_allowed"
            } as? ErrorMessage
            assertNotNull("revocation must tell the peer control_not_allowed", error)
            harness.assertClosed(client)
            assertFalse(harness.runtime.isControlAllowed(harness.peer.fingerprint))
            assertNull(harness.runtime.state.value.controllingPeerName)
            assertTrue(
                "revocation must be audited",
                harness.runtime.actionAudit.value.any {
                    it.action == "consent_revoked" && it.code == "control_not_allowed"
                },
            )

            // Revoked means default deny again: a reconnect is refused.
            second = harness.connect()
            val first = harness.readFrame(second)
            assertEquals("control_not_allowed", ((first as? ClientRead.Message)?.message as? ErrorMessage)?.code)
            harness.assertClosed(second)
        } finally {
            second?.close()
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun stopControlEndsSessionAndTurnsConsentOff() {
        val harness = Harness()
        var client: LinkConnection? = null
        var second: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            assertEquals(harness.peer.name, harness.runtime.state.value.controllingPeerName)

            // The notification Stop action calls stopControl() then stops the listener.
            harness.runtime.stopControl()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.code == "control_not_allowed"
            } as? ErrorMessage
            assertNotNull("Stop must end the live session", error)
            harness.assertClosed(client)
            assertTrue("Stop turns control consent off", harness.runtime.controlConsentAllowed.value.isEmpty())
            assertNull(harness.runtime.state.value.controllingPeerName)
            val notification = harness.runtime.notificationText()
            assertTrue("notification returns to listening: $notification", notification.contains("Listening"))
            assertFalse("notification no longer says controlling: $notification", notification.contains("controlling"))
            assertTrue(
                "Stop must be audited",
                harness.runtime.actionAudit.value.any {
                    it.action == "control_stopped" && it.peer == harness.peer.name
                },
            )

            second = harness.connect()
            val first = harness.readFrame(second)
            assertEquals("control_not_allowed", ((first as? ClientRead.Message)?.message as? ErrorMessage)?.code)
            harness.assertClosed(second)
        } finally {
            second?.close()
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun consentedPeerWithoutDisclaimerAcknowledgementIsRefused() {
        val harness = Harness(autoAllowControl = true, autoAcknowledgeDisclaimer = false)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            val first = harness.readFrame(client)
            val message = (first as? ClientRead.Message)?.message
            assertTrue("expected error control_not_allowed, got $message", message is ErrorMessage)
            assertEquals(BridgeErrorCodes.CONTROL_NOT_ALLOWED, (message as ErrorMessage).code)
            harness.assertClosed(client)
            assertNull("no control session may exist without the disclaimer", harness.runtime.state.value.controllingPeerName)
            assertFalse(
                "per-peer consent alone must not allow control without the disclaimer",
                harness.runtime.isControlAllowed(harness.peer.fingerprint),
            )
            assertTrue(
                "the stored per-peer consent remains, but is gated by the disclaimer",
                harness.runtime.controlConsentAllowed.value.contains(LinkCrypto.normalizeFingerprint(harness.peer.fingerprint)),
            )
            assertNull(
                "a missing disclaimer must not raise the per-peer consent prompt",
                harness.runtime.state.value.pendingControlRequest,
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun grantingControlConsentRequiresAcknowledgedDisclaimer() {
        val harness = Harness(autoAllowControl = false, autoAcknowledgeDisclaimer = false)
        try {
            harness.start()
            assertFalse(
                "consent must not be granted before acknowledgement",
                harness.runtime.grantControlConsent(harness.peer.fingerprint),
            )
            assertFalse(harness.runtime.isControlAllowed(harness.peer.fingerprint))
            assertTrue(harness.runtime.controlConsentAllowed.value.isEmpty())
            assertFalse(
                "the consent prompt must not open before acknowledgement",
                harness.runtime.requestControlConsent(harness.peer.fingerprint),
            )
            assertNull(harness.runtime.state.value.pendingControlRequest)

            assertTrue("acknowledging the disclaimer succeeds", harness.runtime.acknowledgeDisclaimer())
            assertTrue(harness.runtime.disclaimerAcknowledged.value)
            assertTrue(
                "consent can be granted after acknowledgement",
                harness.runtime.grantControlConsent(harness.peer.fingerprint),
            )
            assertTrue(harness.runtime.isControlAllowed(harness.peer.fingerprint))
        } finally {
            harness.stop()
        }
    }

    @Test
    fun withdrawingDisclaimerClosesLiveSessionsImmediately() {
        val harness = Harness()
        var client: LinkConnection? = null
        var second: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            assertEquals(harness.peer.name, harness.runtime.state.value.controllingPeerName)
            assertTrue(harness.runtime.disclaimerAcknowledged.value)

            harness.runtime.withdrawDisclaimer()
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.code == BridgeErrorCodes.CONTROL_NOT_ALLOWED
            } as? ErrorMessage
            assertNotNull("withdrawal must tell the peer control_not_allowed", error)
            harness.assertClosed(client)
            assertFalse(harness.runtime.disclaimerAcknowledged.value)
            assertFalse(harness.runtime.isControlAllowed(harness.peer.fingerprint))
            assertNull("the live session must be gone", harness.runtime.state.value.controllingPeerName)

            // Reconnecting stays refused even though per-peer consent is still stored.
            second = harness.connect()
            val first = harness.readFrame(second)
            assertEquals(
                BridgeErrorCodes.CONTROL_NOT_ALLOWED,
                ((first as? ClientRead.Message)?.message as? ErrorMessage)?.code,
            )
            harness.assertClosed(second)
        } finally {
            second?.close()
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun typedActionTextAndPasswordValuesNeverReachTheAudit() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            val secret = "hunter2-super-secret"
            harness.windows.focusedTarget = BridgeFocusedTarget.EDITABLE
            harness.now += 150
            client.send(ActionMessage("a1", "type", text = secret))
            val typed = harness.readMatching(client, 3_000) {
                it is ActionResultMessage && it.id == "a1"
            } as? ActionResultMessage
            assertNotNull("type result", typed)
            assertTrue("type into editable succeeds: ${typed!!.error}", typed.ok)

            harness.windows.focusedTarget = BridgeFocusedTarget.PASSWORD
            harness.now += 150
            client.send(ActionMessage("a2", "type", text = "pw-$secret"))
            val refused = harness.readMatching(client, 3_000) {
                it is ActionResultMessage && it.id == "a2"
            } as? ActionResultMessage
            assertNotNull("password type result", refused)
            assertFalse("password type is refused", refused!!.ok)
            assertEquals(BridgeActionCodes.PASSWORD_REFUSED, refused.code)

            val entries = harness.runtime.actionAudit.value
            assertTrue("type action audited", entries.any { it.action == "type" && it.result == "ok" })
            assertTrue(
                "password refusal audited by code",
                entries.any { it.action == "type" && it.code == BridgeActionCodes.PASSWORD_REFUSED },
            )
            val dumped = entries.joinToString("\n") { "${it.action}|${it.peer}|${it.result}|${it.code}" }
            assertFalse("typed text must never be audited", dumped.contains(secret))
            assertFalse("password text must never be audited", dumped.contains("pw-$secret"))
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun actionRefusedBeforeSubscribeIsAuditedWithoutText() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.readMatching(client) { it is HelloMessage })
            client.send(
                HelloMessage(
                    protocol = BridgeProtocol.VERSION,
                    device = BridgeDevice(harness.pcIdentity.deviceId, "Test PC", "windows", "0.1.0"),
                    capabilities = FakePc.PC_CAPABILITIES.toList(),
                ),
            )
            val secret = "pre-subscribe-secret"
            client.send(ActionMessage("a1", "type", text = secret))
            val result = harness.readMatching(client, 3_000) {
                it is ActionResultMessage && it.id == "a1"
            } as? ActionResultMessage
            assertNotNull(result)
            assertFalse(result!!.ok)
            assertEquals(BridgeActionCodes.BUSY, result.code)
            val entries = harness.runtime.actionAudit.value
            assertTrue(
                "refused action must be audited: $entries",
                entries.any {
                    it.action == "type" &&
                        it.peer == harness.peer.name &&
                        it.result == "denied" &&
                        it.code == BridgeActionCodes.BUSY
                },
            )
            assertFalse(
                "refused action text must never be audited",
                entries.joinToString("\n") { "${it.action}|${it.peer}|${it.result}|${it.code}" }.contains(secret),
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun runtimeAuditIsBounded() {
        val harness = Harness(auditMaxEntries = 3)
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            val stamps = mutableListOf<Long>()
            repeat(5) { index ->
                harness.now += 150
                stamps.add(harness.now)
                client.send(ActionMessage("a$index", "tap", x = 10, y = 10))
                val result = harness.readMatching(client, 3_000) {
                    it is ActionResultMessage && it.id == "a$index"
                } as? ActionResultMessage
                assertNotNull("action $index result", result)
            }
            val entries = harness.runtime.actionAudit.value
            assertEquals(3, entries.size)
            assertEquals(stamps.takeLast(3), entries.map { it.timestampMs })
            assertTrue(entries.all { it.action == "tap" && it.peer == harness.peer.name && it.result == "ok" })
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun forgettingPeerAlsoClearsStoredConsent() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            assertTrue(harness.runtime.isControlAllowed(harness.peer.fingerprint))
            harness.trust.forget(harness.peer.fingerprint)
            harness.runtime.closePeerConnections(harness.peer.fingerprint)
            harness.assertClosed(client)
            assertFalse(
                "forgetting a peer must clear its stored consent",
                harness.runtime.isControlAllowed(harness.peer.fingerprint),
            )
            assertTrue(
                "cleared consent must be audited",
                harness.runtime.actionAudit.value.any { it.action == "consent_revoked" },
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun helloAdvertisesV12CapabilitiesFromTheSensor() {
        val harness = Harness()
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            val hello = harness.readMatching(client) { it is HelloMessage } as? HelloMessage
            assertNotNull("phone hello", hello)
            assertTrue(
                "hello must include the sensor's v1.2 capabilities: ${hello!!.capabilities}",
                hello.capabilities.containsAll(
                    listOf("launch-app", "open-url", "notification-shade", "ime-action"),
                ),
            )
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun helloOmitsImeActionWhenTheSensorDoesNotAdvertiseIt() {
        val harness = Harness(
            sensorCapabilities = setOf("launch-app", "open-url", "notification-shade"),
        )
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            val hello = harness.readMatching(client) { it is HelloMessage } as? HelloMessage
            assertNotNull("phone hello", hello)
            assertTrue(
                "the always-on v1.2 capabilities remain: ${hello!!.capabilities}",
                hello.capabilities.containsAll(listOf("launch-app", "open-url", "notification-shade")),
            )
            assertFalse("ime-action must be omitted below API 30: ${hello.capabilities}", "ime-action" in hello.capabilities)
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun v12ActionsRunThroughTheRuntimeWithTheSensorLauncherAndCodes() {
        val harness = Harness(sensorOwnPackage = "org.clopsie.app.proof")
        var client: LinkConnection? = null
        try {
            harness.start()
            val connection = harness.connect()
            client = connection
            assertNotNull(harness.subscribe(connection))

            fun sendAndAwait(action: ActionMessage): ActionResultMessage {
                harness.now += 150
                connection.send(action)
                return harness.readMatching(connection) { it is ActionResultMessage && it.id == action.id }
                    as? ActionResultMessage
                    ?: throw AssertionError("missing action result ${action.id}")
            }

            val own = sendAndAwait(ActionMessage("own", "launchApp", packageName = "org.clopsie.app.proof"))
            assertFalse(own.ok)
            assertEquals(BridgeActionCodes.OWN_APP_REFUSED, own.code)
            assertTrue("the launcher must not be called for the sensor's own package", harness.appLauncher.launchedPackages.isEmpty())

            val launched = sendAndAwait(ActionMessage("launch", "launchApp", packageName = "com.android.settings"))
            assertTrue("launchApp failed: ${launched.error}", launched.ok)
            assertEquals(listOf("com.android.settings"), harness.appLauncher.launchedPackages)

            harness.appLauncher.launchResult = BridgeAppResult.APP_NOT_FOUND
            val missing = sendAndAwait(ActionMessage("missing", "launchApp", packageName = "com.missing.app"))
            assertFalse(missing.ok)
            assertEquals(BridgeActionCodes.APP_NOT_FOUND, missing.code)

            harness.appLauncher.openUrlResult = BridgeAppResult.NO_HANDLER
            val secretUrl = "https://example.com/secret?token=abc"
            val noHandler = sendAndAwait(ActionMessage("url", "openUrl", url = secretUrl))
            assertFalse(noHandler.ok)
            assertEquals(BridgeActionCodes.NO_HANDLER, noHandler.code)
            assertEquals(listOf(secretUrl), harness.appLauncher.openedUrls)

            harness.appLauncher.shadeResult = BridgeAppResult.UNSUPPORTED
            val shade = sendAndAwait(ActionMessage("shade", "notificationShade", mode = "dismiss"))
            assertFalse(shade.ok)
            assertEquals(BridgeActionCodes.UNSUPPORTED, shade.code)

            harness.windows.imeResult = BridgeImeResult.NO_TARGET
            val ime = sendAndAwait(ActionMessage("ime", "imeAction"))
            assertFalse(ime.ok)
            assertEquals(BridgeActionCodes.NO_IME_TARGET, ime.code)

            val auditDump = harness.runtime.actionAudit.value.joinToString("\n") {
                "${it.action}|${it.peer}|${it.result}|${it.code}"
            }
            assertTrue("openUrl must be audited by action name: $auditDump", auditDump.contains("openUrl|"))
            assertFalse("the URL must never reach the audit: $auditDump", auditDump.contains("example.com"))
            assertFalse("the URL path must never reach the audit: $auditDump", auditDump.contains("secret"))
        } finally {
            client?.close()
            harness.stop()
        }
    }

    @Test
    fun imeActionIsRefusedWhenTheSensorDoesNotAdvertiseIt() {
        val harness = Harness(
            sensorCapabilities = setOf("launch-app", "open-url", "notification-shade"),
        )
        var client: LinkConnection? = null
        try {
            harness.start()
            client = harness.connect()
            assertNotNull(harness.subscribe(client))
            client.send(ActionMessage("ime", "imeAction"))
            val error = harness.readMatching(client, 3_000) {
                it is ErrorMessage && it.code == BridgeErrorCodes.PROTOCOL_ERROR
            } as? ErrorMessage
            assertNotNull("an unadvertised imeAction must be a protocol error", error)
            assertTrue(
                "the protocol error must name the capability: ${error!!.message}",
                error.message.contains("ime-action"),
            )
            harness.assertClosed(client)
            assertTrue(harness.appLauncher.launchedPackages.isEmpty())
            assertTrue(harness.appLauncher.openedUrls.isEmpty())
            assertTrue(harness.appLauncher.shadeModes.isEmpty())
        } finally {
            client?.close()
            harness.stop()
        }
    }

    /** Workers stopped by [stopRuntimeWorkers], awaited by [awaitNoBridgeWorkers]. */
    private var stoppingWorkers: List<Thread> = emptyList()

    /** Live threads named for the snapshot worker; the generation test counts survivors. */
    private fun liveSnapshotThreads(): Int =
        Thread.getAllStackTraces().keys.count { it.isAlive && it.name == "clopsie-bridge-snapshot" }

    /**
     * Stops the runtime's background workers and remembers exactly those threads,
     * so [awaitNoBridgeWorkers] waits for this runtime and not for every thread in
     * the JVM. A worker leaked by another test in the same JVM must not fail this
     * one (the old name-based wait turned one teardown hiccup into a cascade).
     */
    private fun stopRuntimeWorkers(runtime: BridgeRuntime) {
        stoppingWorkers = workerThreadsOf(runtime)
        val method = BridgeRuntime::class.java.getDeclaredMethod("stopWorkers")
        method.isAccessible = true
        method.invoke(runtime)
    }

    private fun workerThreadsOf(runtime: BridgeRuntime): List<Thread> =
        listOf("snapshotThread", "actionThread", "screenshotThread").mapNotNull { name ->
            BridgeRuntime::class.java.getDeclaredField(name).let { field ->
                field.isAccessible = true
                field.get(runtime) as Thread?
            }
        }

    /** Waits, bounded, for the workers [stopRuntimeWorkers] stopped to die. */
    private fun awaitNoBridgeWorkers() {
        val workers = stoppingWorkers
        stoppingWorkers = emptyList()
        for (worker in workers) {
            worker.join(5_000)
            assertTrue(
                "the bridge worker ${worker.name} must stop before the test drives the pump",
                !worker.isAlive,
            )
        }
    }

    private fun subscribedSessionOf(runtime: BridgeRuntime): BridgeSession {
        val field = BridgeRuntime::class.java.getDeclaredField("subscribedSession")
        field.isAccessible = true
        return field.get(runtime) as BridgeSession
    }

    private fun outboundLock(session: BridgeSession): Any {
        val field = BridgeSession::class.java.getDeclaredField("lock")
        field.isAccessible = true
        return field.get(session) ?: error("session lock is missing")
    }
}