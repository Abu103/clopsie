package org.clopsie.app.agentbridge

import java.util.concurrent.TimeUnit
import org.clopsie.app.core.JsonValue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.concurrent.thread

/**
 * Loopback tests for the protocol session over in-memory pipes with a scripted
 * fake PC that validates every phone frame with the strict PC-side rules:
 * hello negotiation, subscribe including repeats, ping watchdog, sequenced
 * outbound FIFO, screenshot slot with captureId, action serialization and
 * refusal codes, connection-level bounds, and the oversize guard.
 */
class BridgeSessionLoopbackTest {

    private class ClockBox(@Volatile var now: Long = 1_000_000L) {
        fun advance(ms: Long) {
            now += ms
        }
    }

    private class ActionPump(
        val host: RecordingHost,
        val windows: FakeWindowSource,
        val launcher: BridgeAppLauncher? = null,
        val ownPackage: String = BridgeActionEngine.DEFAULT_OWN_PACKAGE,
    ) {
        @Volatile
        var stopped = false
        val thread = Thread(
            {
                while (!stopped) {
                    val item = host.actions.poll(50, TimeUnit.MILLISECONDS) ?: continue
                    val (session, action) = item
                    val engine = BridgeActionEngine(windows, ownPackage = ownPackage, appLauncher = launcher)
                    val outcome = engine.execute(action, session)
                    session.deliverActionResult(action.id, outcome.ok, outcome.error, outcome.code, 7L)
                }
            },
            "test-action-pump",
        ).apply {
            isDaemon = true
            start()
        }

        fun stop() {
            stopped = true
            thread.join(1_000)
        }
    }

    private fun treeWithButtons(
        count: Int,
        screen: BridgeScreen = BridgeScreen(720, 1600),
        nodeCap: Int = BridgeProtocol.PHONE_MAX_NODES,
    ): SnapshotTree {
        val children = (0 until count).map { index ->
            rawNode(
                className = "android.widget.Button",
                text = "Button $index",
                clickable = true,
                bounds = BridgeBounds(0, index * 50, 200, index * 50 + 50),
            )
        }
        val root = rawNode(className = "android.widget.FrameLayout", children = children)
        return SnapshotBuilder.build(
            listOf(rawWindow(root = root)),
            screen,
            SnapshotOptions(nodeCap = nodeCap),
        )
    }

    private fun subscribedFixture(clock: ClockBox? = null): Pair<SessionFixture, RecordingHost> {
        val host = RecordingHost()
        val fixture = SessionFixture(
            host = host,
            clock = clock?.let { box -> { box.now } } ?: { System.currentTimeMillis() },
        )
        fixture.start()
        fixture.exchangeHello()
        fixture.pc.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
        assertTrue("subscribe was not accepted", waitUntil { host.subscribed.isNotEmpty() })
        return fixture to host
    }

    @Test
    fun phoneHelloIsFirstFrameAndCarriesCapabilities() {
        val fixture = SessionFixture()
        try {
            fixture.start()
            val hello = fixture.pc.nextHello() ?: fail("no phone hello arrived")
            assertEquals(BridgeProtocol.VERSION, hello.protocol)
            assertEquals("phone-device-id", hello.device.id)
            assertEquals("android", hello.device.platform)
            assertTrue(
                "phone hello capabilities: ${hello.capabilities}",
                hello.capabilities.containsAll(
                    listOf(
                        "snapshot", "diff", "events", "screenshot", "actions",
                        "scroll", "focus", "capture-id", "node-package",
                        "snapshot-truncated", "action-error-code",
                        "launch-app", "open-url", "notification-shade", "ime-action",
                    ),
                ),
            )
            assertTrue(fixture.pc.validationErrors.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun pcHelloDeviceMismatchIsRefusedAndClosed() {
        val fixture = SessionFixture()
        try {
            fixture.start()
            assertNotNull(fixture.pc.nextHello())
            fixture.pc.send(
                HelloMessage(
                    protocol = BridgeProtocol.VERSION,
                    device = BridgeDevice("wrong-device-id", "Test PC", "windows", "0.1.0"),
                    capabilities = FakePc.PC_CAPABILITIES.toList(),
                ),
            )
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.DEVICE_MISMATCH, error?.code)
            assertTrue("session did not close", waitUntil { fixture.host.closed.contains(fixture.session) })
        } finally {
            fixture.close()
        }
    }

    @Test
    fun nonHelloFirstFrameIsProtocolErrorAndCloses() {
        val fixture = SessionFixture()
        try {
            fixture.start()
            assertNotNull(fixture.pc.nextHello())
            fixture.pc.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.PROTOCOL_ERROR, error?.code)
            assertTrue("session did not close", waitUntil { fixture.host.closed.contains(fixture.session) })
        } finally {
            fixture.close()
        }
    }

    @Test
    fun subscribeEmitsFullSnapshotThenDiffAndRepeatSubscribeRestartsFull() {
        val clock = ClockBox()
        val (fixture, host) = subscribedFixture(clock)
        try {
            val tree = treeWithButtons(3)
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(tree, 1_000L))
            var snapshot = fixture.pc.nextSnapshot()
            assertNotNull("first full snapshot", snapshot)
            assertEquals(1L, snapshot!!.seq)
            assertEquals("com.example.app", snapshot.packageName)
            assertEquals(4, snapshot.nodes.size) // root + 3 buttons
            assertNull(snapshot.diff)
            assertEquals(BridgeScreen(720, 1600), snapshot.screen)

            // One added button: a diff against base seq 1.
            val tree2 = treeWithButtons(4)
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(tree2, 2_000L))
            snapshot = fixture.pc.nextSnapshot()
            assertNotNull("diff snapshot", snapshot)
            assertEquals(2L, snapshot!!.seq)
            assertNotNull(snapshot.diff)
            assertEquals(1L, snapshot.diff!!.baseSeq)
            assertEquals(1, snapshot.nodes.size)

            // Identical tree: nothing emitted, no seq spent.
            assertEquals(BridgePublishOutcome.IDENTICAL, fixture.session.publishTree(tree2, 3_000L))
            assertNull("identical tree must emit nothing", fixture.pc.next(300))

            // Repeat subscribe: fresh full snapshot at the next seq.
            clock.advance(1_500)
            fixture.pc.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            assertTrue("repeat subscribe not applied", waitUntil { host.subscribed.size == 2 })
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(tree2, 4_000L))
            snapshot = fixture.pc.nextSnapshot()
            assertNotNull("fresh full snapshot after repeat subscribe", snapshot)
            assertEquals(3L, snapshot!!.seq)
            assertNull("repeat subscribe must answer with a full snapshot", snapshot.diff)
            assertTrue(fixture.pc.validationErrors.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun windowEventCarriesSeqAndSanitizedTitle() {
        val (fixture, _) = subscribedFixture()
        try {
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(treeWithButtons(1), 1_000L))
            assertNotNull(fixture.pc.nextSnapshot())
            assertTrue(fixture.session.publishWindowEvent("com.example.app", "Settings", 2_000L))
            val event = fixture.pc.nextMatching { it is EventMessage } as? EventMessage
            assertNotNull("window event", event)
            assertEquals(2L, event!!.seq)
            assertEquals("window", event.event)
            assertEquals("com.example.app", event.packageName)
            val title = (event.detail as? JsonValue.Obj)?.fields?.get("title") as? JsonValue.Str
            assertEquals("Settings", title?.value)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun outboundBackpressureStopsBuildingAtTheLimit() {
        val (fixture, _) = subscribedFixture()
        try {
            // Block the writer and park one frame in flight before measuring, so
            // the sender cannot dequeue a queued frame mid-assertion (#72). Without
            // this latch the test races the sender's first poll: the FIFO may hold
            // 32 frames, then the sender takes one into the paused write, leaving
            // 31 queued (plus 1 in flight) and hasOutboundRoom() true.
            fixture.phoneToPc.pause()
            assertEquals(
                BridgePublishOutcome.EMITTED,
                fixture.session.publishTree(treeWithButtons(1), 1_000L),
            )
            assertTrue(
                "the sender never blocked on the paused pipe",
                fixture.phoneToPc.awaitPausedWriter(),
            )
            var emitted = 0
            var noRoom = 0
            var other = 0
            repeat(60) { index ->
                val outcome = fixture.session.publishTree(treeWithButtons(index % 7 + 2), 1_001L + index)
                when (outcome) {
                    BridgePublishOutcome.EMITTED -> emitted++
                    BridgePublishOutcome.NO_ROOM -> noRoom++
                    else -> other++
                }
            }
            // One frame is in flight and the sender is parked writing it, so
            // exactly OUTBOUND_BUILD_LIMIT frames fill the FIFO and every later
            // publish is refused: building never goes past the limit.
            assertEquals("other=$other", 0, other)
            assertEquals(
                "the build limit must be reached exactly",
                BridgeSession.OUTBOUND_BUILD_LIMIT,
                emitted,
            )
            assertEquals("every publish past the limit is refused", 60 - emitted, noRoom)
            assertFalse(fixture.session.hasOutboundRoom())
            assertEquals(
                BridgePublishOutcome.NO_ROOM,
                fixture.session.publishTree(treeWithButtons(2), 9_000L),
            )
            // The refused publishes spent no seq and the queue preserves FIFO
            // order: the 33 frames on the wire are seq 1..33, strictly increasing.
            fixture.phoneToPc.resume()
            val snapshots = (1L..(emitted + 1L)).map { expectedSeq ->
                val snapshot = fixture.pc.nextSnapshot()
                assertNotNull("missing snapshot seq $expectedSeq", snapshot)
                assertEquals("wire order must match seq order", expectedSeq, snapshot!!.seq)
                snapshot
            }
            assertTrue("frames after the drain", snapshots.isNotEmpty())
            assertTrue("PC rejected frames: ${fixture.pc.validationErrors}", fixture.pc.validationErrors.isEmpty())
        } finally {
            fixture.phoneToPc.resume()
            fixture.close()
        }
    }

    @Test
    fun oversizeSnapshotIsRefusedAndSpendsNoSeq() {
        val (fixture, _) = subscribedFixture()
        try {
            val huge = SnapshotBuilder.build(
                listOf(hugeWindowTree(2_000)),
                BridgeScreen(720, 1600),
                SnapshotOptions(),
            )
            assertEquals(BridgePublishOutcome.OVERSIZE, fixture.session.publishTree(huge, 1_000L))
            // The oversize frame was never sent and no seq was spent: the next
            // small snapshot is a fresh full snapshot at seq 1.
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(treeWithButtons(2), 2_000L))
            val snapshot = fixture.pc.nextSnapshot()
            assertNotNull(snapshot)
            assertEquals(1L, snapshot!!.seq)
            assertNull(snapshot.diff)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun pingIsEchoedAndADeadPeerIsClosed() {
        val clock = ClockBox()
        val (fixture, _) = subscribedFixture(clock)
        try {
            fixture.pc.send(PingMessage("n-1"))
            val pong = fixture.pc.nextMatching(2_000) { it is PongMessage && it.nonce == "n-1" } as? PongMessage
            assertNotNull("pong echoes the nonce", pong)

            // 30 s after subscribing the phone pings; no pong within 10 s closes the session.
            clock.advance(30_000)
            val ping = fixture.pc.nextMatching(3_000) { it is PingMessage } as? PingMessage
            assertNotNull("phone pings once subscribed", ping)
            clock.advance(10_001)
            assertTrue("dead peer was not closed", waitUntil(3_000) { fixture.host.closed.contains(fixture.session) })
        } finally {
            fixture.close()
        }
    }

    @Test
    fun pongResetsTheDeadPeerDeadline() {
        val clock = ClockBox()
        val (fixture, _) = subscribedFixture(clock)
        try {
            clock.advance(30_000)
            val ping = fixture.pc.nextMatching(3_000) { it is PingMessage } as? PingMessage
            assertNotNull(ping)
            fixture.pc.send(PongMessage(ping!!.nonce))
            // The read thread handles frames in order, so the pong reply to a
            // probe ping proves the earlier pong was processed. No real-time sleep.
            fixture.pc.send(PingMessage("probe"))
            assertNotNull(
                "the pong must be processed before the clock runs on",
                fixture.pc.nextMatching(3_000) { it is PongMessage && it.nonce == "probe" },
            )
            // A full ping interval later the phone pings again instead of closing:
            // the cleared deadline is the observable effect of the pong.
            clock.advance(30_000)
            assertNotNull("a live peer pings again", fixture.pc.nextMatching(3_000) { it is PingMessage })
            assertFalse("live peer was closed", fixture.host.closed.contains(fixture.session))
        } finally {
            fixture.close()
        }
    }

    @Test
    fun captureIsRateLimitedAndScreenshotCarriesCaptureId() {
        // A controlled clock makes the 2/s capture window deterministic on slow CI.
        val clock = ClockBox()
        val (fixture, host) = subscribedFixture(clock)
        try {
            fixture.pc.send(CaptureMessage("cap-1"))
            val capture = host.captures.poll(2_000, TimeUnit.MILLISECONDS)
            assertNotNull("capture request", capture)
            assertEquals("cap-1", capture!!.second)
            fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, capture.second)
            val shot = fixture.pc.nextScreenshot()
            assertNotNull("screenshot answer", shot)
            assertEquals("cap-1", shot!!.captureId)
            assertEquals(1L, shot.seq) // first sequenced frame on this connection
            assertEquals(720, shot.width)
            assertEquals(1_600, shot.height)

            // A second capture within 500 ms is refused with busy, and the
            // refusal names the refused capture id (the error frame has no
            // captureId field).
            clock.advance(100)
            fixture.pc.send(CaptureMessage("cap-2"))
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.BUSY, error?.code)
            assertTrue("the busy refusal must carry the id: ${error?.message}", error?.message?.contains("cap-2") == true)
            assertTrue(host.captures.isEmpty())

            // After the window passes a capture is accepted again.
            clock.advance(500)
            fixture.pc.send(CaptureMessage("cap-3"))
            val later = host.captures.poll(2_000, TimeUnit.MILLISECONDS)
            assertNotNull("capture after the window", later)
            assertEquals("cap-3", later!!.second)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun v1_0PeerGetsNoGatedFields() {
        val fixture = SessionFixture(pcCapabilities = FakePc.V1_0_CAPABILITIES)
        try {
            fixture.start()
            fixture.exchangeHello(capabilities = BridgeProtocol.BASE_CAPABILITIES)
            fixture.pc.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            assertTrue("subscribe was not accepted", waitUntil { fixture.host.subscribed.isNotEmpty() })

            // A truncated tree: "truncated" must be omitted for a v1.0 peer.
            val truncated = treeWithButtons(5, nodeCap = 3)
            assertTrue(truncated.truncated)
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(truncated, 1_000L))
            val snapshot = fixture.pc.nextSnapshot()
            assertNotNull(snapshot)

            // captureId must be omitted even though the session was given one.
            fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, "cap-1")
            val shot = fixture.pc.nextScreenshot()
            assertNotNull(shot)
            assertNull("captureId must be gated on the peer capability", shot!!.captureId)

            assertTrue("v1.0 peer saw gated fields: ${fixture.pc.validationErrors}", fixture.pc.validationErrors.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun actionsAreSerializedAndCorrelated() {
        val clock = ClockBox()
        val windows = FakeWindowSource()
        val (fixture, host) = subscribedFixture(clock)
        val pump = ActionPump(host, windows)
        try {
            // One action at a time so the 10/s limiter sees a deterministic
            // interval: the clock advances only after the previous result.
            val results = (0 until 3).map { index ->
                clock.advance(150)
                fixture.pc.send(ActionMessage("a$index", "tap", x = 100 + index, y = 200))
                fixture.pc.nextMatching { it is ActionResultMessage && it.id == "a$index" } as? ActionResultMessage
                    ?: fail("missing action result a$index")
            }
            assertEquals(listOf("a0", "a1", "a2"), results.map { it.id })
            assertTrue(results.all { it.ok })
            assertTrue(results.all { it.elapsedMs == 7L })
            assertTrue("presses were not recorded", waitUntil { windows.pressCalls.size == 3 })
            assertEquals(listOf(100 to 200, 101 to 200, 102 to 200), windows.pressCalls)
            assertTrue(fixture.pc.validationErrors.isEmpty())
        } finally {
            pump.stop()
            fixture.close()
        }
    }

    @Test
    fun refActionsResolveAtActTimeAndStaleRefsGetTheContractCode() {
        val clock = ClockBox()
        val windows = FakeWindowSource() // root + Save button (clickable) + Search edit (focused, editable)
        val (fixture, host) = subscribedFixture(clock)
        val pump = ActionPump(host, windows)
        try {
            // Publish the fake's own tree so the ref index matches the live windows.
            val tree = SnapshotBuilder.build(windows.windows, windows.screen(), SnapshotOptions())
            assertEquals(BridgePublishOutcome.EMITTED, fixture.session.publishTree(tree, 1_000L))
            val snapshot = fixture.pc.nextSnapshot()
            assertNotNull(snapshot)
            val buttonRef = snapshot!!.nodes.first { it.role == "button" }.ref
            val editRef = snapshot.nodes.first { it.role == "edit" }.ref

            // Tap the clickable button by ref: node action, no gesture.
            clock.advance(150)
            fixture.pc.send(ActionMessage("t1", "tap", ref = buttonRef))
            val first = fixture.pc.nextResult() ?: fail("missing result t1")
            assertTrue("tap button failed: ${first.error}", first.ok)
            assertEquals(0, windows.pressCalls.size)
            assertTrue(windows.performCalls.any { it.second == BridgeNodeOp.CLICK })

            // Tap the non-clickable edit by ref: gesture fallback at the live centre.
            clock.advance(150)
            fixture.pc.send(ActionMessage("t2", "tap", ref = editRef))
            val second = fixture.pc.nextResult() ?: fail("missing result t2")
            assertTrue("tap edit failed: ${second.error}", second.ok)
            assertEquals(1, windows.pressCalls.size)

            // Unknown ref: stale_ref with the contract code.
            clock.advance(150)
            fixture.pc.send(ActionMessage("t3", "tap", ref = "n99"))
            val third = fixture.pc.nextResult() ?: fail("missing result t3")
            assertFalse(third.ok)
            assertEquals(BridgeActionCodes.STALE_REF, third.code)

            // Package change since the snapshot: stale_ref, never a wrong tap.
            windows.windows = listOf(
                rawWindow(
                    packageName = "com.other.app",
                    root = rawNode(
                        packageName = "com.other.app",
                        children = listOf(
                            rawNode(className = "android.widget.Button", packageName = "com.other.app", text = "Save", clickable = true, bounds = BridgeBounds(0, 100, 200, 200)),
                            rawNode(className = "android.widget.EditText", packageName = "com.other.app", editable = true, focused = true, bounds = BridgeBounds(0, 200, 400, 300)),
                        ),
                    ),
                ),
            )
            clock.advance(150)
            fixture.pc.send(ActionMessage("t4", "tap", ref = buttonRef))
            val fourth = fixture.pc.nextResult() ?: fail("missing result t4")
            assertFalse(fourth.ok)
            assertEquals(BridgeActionCodes.STALE_REF, fourth.code)
            assertTrue(fixture.pc.validationErrors.isEmpty())
        } finally {
            pump.stop()
            fixture.close()
        }
    }

    @Test
    fun secondSubscribeWhileAnotherSessionIsSubscribedIsBusy() {
        val host = RecordingHost().apply { subscribeDecision = false }
        val fixture = SessionFixture(host = host)
        try {
            fixture.start()
            fixture.exchangeHello()
            fixture.pc.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.BUSY, error?.code)
            assertTrue("busy session was not closed", waitUntil { fixture.host.closed.contains(fixture.session) })
        } finally {
            fixture.close()
        }
    }

    @Test
    fun seqRestartsAtOneOnReconnect() {
        val first = subscribedFixture()
        try {
            assertEquals(BridgePublishOutcome.EMITTED, first.first.session.publishTree(treeWithButtons(1), 1_000L))
            assertEquals(1L, first.first.pc.nextSnapshot()?.seq)
        } finally {
            first.first.close()
        }
        val second = subscribedFixture()
        try {
            assertEquals(BridgePublishOutcome.EMITTED, second.first.session.publishTree(treeWithButtons(1), 1_000L))
            assertEquals("sequence numbers restart at 1 on a new connection", 1L, second.first.pc.nextSnapshot()?.seq)
        } finally {
            second.first.close()
        }
    }

    @Test
    fun actionRateLimitIsTenPerSecond() {
        val clock = ClockBox()
        val windows = FakeWindowSource()
        val (fixture, host) = subscribedFixture(clock)
        val pump = ActionPump(host, windows)
        try {
            // First action passes; a second within 100 ms is refused with busy.
            fixture.pc.send(ActionMessage("fast-1", "tap", x = 10, y = 10))
            val ok = fixture.pc.nextResult() ?: fail("missing result fast-1")
            assertTrue(ok.ok)
            fixture.pc.send(ActionMessage("fast-2", "tap", x = 20, y = 20))
            val busy = fixture.pc.nextResult() ?: fail("missing result fast-2")
            assertFalse(busy.ok)
            assertEquals(BridgeActionCodes.BUSY, busy.code)
            // After the window passes, actions run again.
            clock.advance(150)
            fixture.pc.send(ActionMessage("slow-1", "tap", x = 30, y = 30))
            val later = fixture.pc.nextResult() ?: fail("missing result slow-1")
            assertTrue(later.ok)
        } finally {
            pump.stop()
            fixture.close()
        }
    }

    @Test
    fun actionsBeforeSubscribeAreRefusedAndNeverReachTheHost() {
        val fixture = SessionFixture()
        try {
            fixture.start()
            fixture.exchangeHello()
            fixture.pc.send(ActionMessage("early", "tap", x = 10, y = 10))
            val result = fixture.pc.nextMatching { it is ActionResultMessage && it.id == "early" } as? ActionResultMessage
                ?: fail("an action before subscribe must still be answered")
            assertFalse(result.ok)
            assertEquals(BridgeActionCodes.BUSY, result.code)
            assertTrue("an unsubscribed action must not reach the host", fixture.host.actions.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun captureBeforeSubscribeIsRefusedBusyWithItsIdAndNeverReachesTheHost() {
        val fixture = SessionFixture()
        try {
            fixture.start()
            fixture.exchangeHello()
            fixture.pc.send(CaptureMessage("cap-early"))
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
                ?: fail("an unsubscribed capture must still be answered")
            assertEquals(BridgeErrorCodes.BUSY, error.code)
            assertTrue("the refusal must carry the capture id: ${error.message}", error.message.contains("cap-early"))
            assertTrue("an unsubscribed capture must not reach the host", fixture.host.captures.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun captureFailureNamesTheCaptureId() {
        val (fixture, _) = subscribedFixture()
        try {
            fixture.session.answerCaptureFailure("cap-fail", BridgeErrorCodes.UNAVAILABLE, "no frame")
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.UNAVAILABLE, error?.code)
            assertTrue("the failure must carry the id: ${error?.message}", error?.message?.contains("cap-fail") == true)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun screenshotOfferWakesTheIdleSenderWithoutWaitingForTheOldPollTimeout() {
        val (fixture, _) = subscribedFixture()
        try {
            // Let the sender deliver the subscribe-time frames and go idle.
            Thread.sleep(100)
            val startedAt = System.nanoTime()
            fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, null)
            val shot = fixture.pc.nextScreenshot(2_000)
            val elapsedMs = (System.nanoTime() - startedAt) / 1_000_000L
            assertNotNull("the slotted frame is sent", shot)
            assertTrue(
                "a slotted screenshot must not wait out a poll timeout (took ${elapsedMs}ms)",
                elapsedMs < 500,
            )
        } finally {
            fixture.close()
        }
    }

    @Test
    fun concurrentPublishersAndScreenshotOffersKeepSeqOrderAndDiffChain() {
        val (fixture, _) = subscribedFixture()
        try {
            val workers = (0 until 4).map { index ->
                thread(isDaemon = true) {
                    repeat(15) { round ->
                        if (index % 2 == 0) {
                            fixture.session.publishTree(treeWithButtons(round % 5 + 1), 1_000L + round)
                        } else {
                            fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000 + round), 720, 1_600, null)
                        }
                    }
                }
            }
            workers.forEach { it.join(10_000) }
            val frames = mutableListOf<BridgeMessage>()
            while (true) {
                frames.add(fixture.pc.next(500) ?: break)
            }
            assertTrue("frames were emitted", frames.isNotEmpty())
            var lastSeq = 0L
            var lastSnapshotSeq = 0L
            for (frame in frames) {
                val seq = when (frame) {
                    is SnapshotMessage -> frame.seq
                    is ScreenshotMessage -> frame.seq
                    else -> continue
                }
                assertTrue("wire seq must be strictly increasing: $seq after $lastSeq", seq > lastSeq)
                lastSeq = seq
                if (frame is SnapshotMessage) {
                    frame.diff?.let {
                        assertEquals("a diff must chain to the last emitted snapshot", lastSnapshotSeq, it.baseSeq)
                    }
                    lastSnapshotSeq = frame.seq
                }
            }
            assertTrue("PC rejected frames: ${fixture.pc.validationErrors}", fixture.pc.validationErrors.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun aPendingCaptureAnswerIsNeverReplacedByAStreamFrame() {
        val (fixture, _) = subscribedFixture()
        try {
            val lock = outboundLock(fixture.session)
            synchronized(lock) {
                // The sender cannot take the slot here: offer the correlated
                // capture answer, then a stream frame. Latest-wins must not
                // drop the answer the PC is waiting on.
                fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, "cap-keep")
                fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(2_000), 720, 1_600, null)
            }
            val shot = fixture.pc.nextScreenshot()
            assertNotNull("the capture answer is sent", shot)
            assertEquals("the capture answer must survive a stream frame", "cap-keep", shot!!.captureId)
            // The stream frame is held behind the capture answer, not dropped:
            // the PC still receives it once the correlated answer is on the wire.
            val streamed = fixture.pc.nextScreenshot()
            assertNotNull("the stream frame held behind the capture answer is sent", streamed)
            assertNull(streamed!!.captureId)
            assertEquals("nothing was dropped", 0, fixture.session.droppedScreenshots)
        } finally {
            fixture.close()
        }
    }

    @Test
    fun offerScreenshotReportsWhetherTheFrameWasAccepted() {
        val (fixture, _) = subscribedFixture()
        try {
            assertTrue(
                "a frame on a live session is accepted",
                fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, null),
            )
            fixture.session.shutdown()
            assertFalse(
                "a frame on a closed session is refused",
                fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, null),
            )
        } finally {
            fixture.close()
        }
    }

    @Test
    fun captureFailureReportsWhetherTheErrorWasQueued() {
        val (fixture, _) = subscribedFixture()
        try {
            assertTrue(
                fixture.session.answerCaptureFailure("cap-ok", BridgeErrorCodes.UNAVAILABLE, "no frame"),
            )
            assertNotNull(fixture.pc.nextMatching { it is ErrorMessage })
            fixture.session.shutdown()
            assertFalse(
                "a failure on a closed session cannot be queued",
                fixture.session.answerCaptureFailure("cap-late", BridgeErrorCodes.UNAVAILABLE, "no frame"),
            )
        } finally {
            fixture.close()
        }
    }

    @Test
    fun pendingCaptureAnswersAreDeliveredInOrder() {
        val (fixture, _) = subscribedFixture()
        try {
            val lock = outboundLock(fixture.session)
            synchronized(lock) {
                // Two correlated answers wait while the sender is blocked. The
                // second must never replace the first: the PC is waiting on both.
                fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, "cap-1")
                fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(2_000), 720, 1_600, "cap-2")
            }
            val first = fixture.pc.nextScreenshot()
            val second = fixture.pc.nextScreenshot()
            assertEquals("the first capture answer keeps its id", "cap-1", first?.captureId)
            assertEquals("the second capture answer follows it", "cap-2", second?.captureId)
            assertEquals("a capture answer is never dropped for another", 0, fixture.session.droppedScreenshots)
        } finally {
            fixture.close()
        }
    }

    /**
     * The session's private outbound ordering lock. Holding it from the test
     * forces the interleaving where a snapshot is enqueued between the
     * screenshot FIFO check and its seq allocation, which must be impossible.
     */
    private fun outboundLock(session: BridgeSession): Any {
        val field = BridgeSession::class.java.getDeclaredField("lock")
        field.isAccessible = true
        return field.get(session) ?: error("session lock is missing")
    }

    @Test
    fun screenshotSeqIsAllocatedWithTheFifoCheckUnderTheSameLock() {
        val (fixture, _) = subscribedFixture()
        try {
            val lock = outboundLock(fixture.session)
            fixture.session.offerScreenshot(FakeJpegEncoder.jpegBytes(1_000), 720, 1_600, null)
            synchronized(lock) {
                // The sender wakes on the offer and reaches takeScreenshotSlot at
                // once, then blocks on this lock. While this thread holds it, a
                // screenshot that checked the FIFO before locking would take the
                // slot and then wait here.
                Thread.sleep(1_500)
                // Enqueue reentrantly: the snapshot is in the FIFO before the
                // sender can allocate the screenshot seq if the check shares the lock.
                assertEquals(
                    BridgePublishOutcome.EMITTED,
                    fixture.session.publishTree(treeWithButtons(1), 1_000L),
                )
            }
            // Whichever frame went first, the wire seqs must not regress: the
            // buggy interleaving writes screenshot seq 2 before snapshot seq 1.
            fun seqOf(message: BridgeMessage?): Long? = when (message) {
                is SnapshotMessage -> message.seq
                is ScreenshotMessage -> message.seq
                else -> null
            }
            val seqs = listOf(seqOf(fixture.pc.next()), seqOf(fixture.pc.next()))
            assertEquals(listOf(1L, 2L), seqs)
            assertTrue(fixture.pc.validationErrors.isEmpty())
        } finally {
            fixture.close()
        }
    }

    @Test
    fun v12ActionsCrossTheLoopbackSessionAndReturnCodes() {
        val clock = ClockBox()
        val windows = FakeWindowSource()
        val launcher = FakeAppLauncher()
        val (fixture, host) = subscribedFixture(clock)
        val pump = ActionPump(host, windows, launcher)
        try {
            fun sendAndAwait(action: ActionMessage): ActionResultMessage {
                clock.advance(150)
                fixture.pc.send(action)
                return fixture.pc.nextMatching { it is ActionResultMessage && it.id == action.id } as? ActionResultMessage
                    ?: fail("missing action result ${action.id}")
            }

            val launched = sendAndAwait(ActionMessage("a4", "launchApp", packageName = "com.android.settings"))
            assertTrue("launchApp failed: ${launched.error}", launched.ok)
            assertEquals(listOf("com.android.settings"), launcher.launchedPackages)

            val opened = sendAndAwait(ActionMessage("a5", "openUrl", url = "https://example.com/path?q=1"))
            assertTrue("openUrl failed: ${opened.error}", opened.ok)
            assertEquals(listOf("https://example.com/path?q=1"), launcher.openedUrls)

            val shade = sendAndAwait(ActionMessage("a6", "notificationShade", mode = "open"))
            assertTrue("notificationShade failed: ${shade.error}", shade.ok)
            assertEquals(listOf("open"), launcher.shadeModes)

            val ime = sendAndAwait(ActionMessage("a7", "imeAction"))
            assertTrue("imeAction failed: ${ime.error}", ime.ok)
            assertEquals(1, windows.imeCalls)

            launcher.launchResult = BridgeAppResult.APP_NOT_FOUND
            val missing = sendAndAwait(ActionMessage("a8", "launchApp", packageName = "com.missing.app"))
            assertFalse(missing.ok)
            assertEquals(BridgeActionCodes.APP_NOT_FOUND, missing.code)

            launcher.openUrlResult = BridgeAppResult.NO_HANDLER
            val noHandler = sendAndAwait(ActionMessage("a9", "openUrl", url = "https://example.com/x"))
            assertFalse(noHandler.ok)
            assertEquals(BridgeActionCodes.NO_HANDLER, noHandler.code)

            launcher.shadeResult = BridgeAppResult.UNSUPPORTED
            val unsupported = sendAndAwait(ActionMessage("a10", "notificationShade", mode = "dismiss"))
            assertFalse(unsupported.ok)
            assertEquals(BridgeActionCodes.UNSUPPORTED, unsupported.code)

            windows.imeResult = BridgeImeResult.NO_TARGET
            val noTarget = sendAndAwait(ActionMessage("a11", "imeAction"))
            assertFalse(noTarget.ok)
            assertEquals(BridgeActionCodes.NO_IME_TARGET, noTarget.code)

            assertTrue("PC rejected frames: ${fixture.pc.validationErrors}", fixture.pc.validationErrors.isEmpty())
        } finally {
            pump.stop()
            fixture.close()
        }
    }

    @Test
    fun v12ActionNotAdvertisedByThePhoneIsAProtocolError() {
        val advertised = PHONE_CAPABILITIES.filterNot { it == "ime-action" }
        val fixture = SessionFixture(advertised = advertised)
        try {
            fixture.start()
            fixture.exchangeHello()
            fixture.pc.send(SubscribeMessage(includeScreenshots = false, maxFps = 5, maxEvents = 500))
            assertTrue("subscribe was not accepted", waitUntil { fixture.host.subscribed.isNotEmpty() })

            fixture.pc.send(ActionMessage("a1", "imeAction"))
            val error = fixture.pc.nextMatching { it is ErrorMessage } as? ErrorMessage
            assertEquals(BridgeErrorCodes.PROTOCOL_ERROR, error?.code)
            assertTrue(
                "the protocol error must name the capability: ${error?.message}",
                error?.message?.contains("ime-action") == true,
            )
            assertTrue("session did not close", waitUntil { fixture.host.closed.contains(fixture.session) })
            assertTrue("an unadvertised action must never reach the host", fixture.host.actions.isEmpty())
        } finally {
            fixture.close()
        }
    }

    private fun fail(message: String): Nothing = throw AssertionError(message)
}