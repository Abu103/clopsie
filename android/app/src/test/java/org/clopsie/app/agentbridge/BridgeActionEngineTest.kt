package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Action resolver tests with a fake window source (design section 7): stale
 * refs, label-changed same-path nodes, password/editable refusals, own-app and
 * locked refusals, the scroll ancestor walk, focus refusal, coordinate bounds
 * re-checks, duration caps, and gesture failure mapping.
 */
class BridgeActionEngineTest {

    /** Real RefAllocator behind the resolver interface, mirroring the session wiring. */
    private class ResolverFixture {
        val allocator = RefAllocator()
        val resolver = object : BridgeRefResolver {
            override fun indexEntry(ref: String): RefIndexEntry? = allocator.index(ref)
            override fun assignForResolution(tree: SnapshotTree): AssignedSnapshot = allocator.assign(tree)
        }

        fun commit(windows: List<RawWindow>, screen: BridgeScreen = BridgeScreen(720, 1600)) {
            val tree = SnapshotBuilder.build(windows, screen, SnapshotOptions())
            val assigned = allocator.assign(tree)
            allocator.commit(assigned, 1L)
        }
    }

    private fun defaultWindows(): List<RawWindow> = listOf(
        rawWindow(
            packageName = "com.example.app",
            root = rawNode(
                packageName = "com.example.app",
                children = listOf(
                    rawNode(
                        className = "android.widget.Button",
                        text = "Save",
                        clickable = true,
                        bounds = BridgeBounds(0, 100, 200, 200),
                    ),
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
    )

    @Test
    fun absentRefIsStaleRef() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("a1", "tap", ref = "n99"), resolver.resolver)
        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.STALE_REF, outcome.code)
        assertEquals(0, windows.readCount)
    }

    @Test
    fun labelChangedSamePathNodeStillResolves() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        // The button is renamed Save -> Done: same path, same role, still that button.
        windows.windows = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(
                    packageName = "com.example.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.Button",
                            text = "Done",
                            clickable = true,
                            bounds = BridgeBounds(0, 100, 200, 200),
                        ),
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
        )
        val engine = BridgeActionEngine(windows)
        // n2 is the first button child (path 0/0) of the committed tree.
        val outcome = engine.execute(ActionMessage("a1", "tap", ref = "n2"), resolver.resolver)
        assertTrue("label change must not break the ref: ${outcome.error}", outcome.ok)
        assertTrue(windows.performCalls.any { it.second == BridgeNodeOp.CLICK })
        assertEquals(0, windows.pressCalls.size)
    }

    @Test
    fun roleChangeIsStaleRef() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        // The same path now holds a TextView: the role no longer matches, and no
        // structural key carries the old ref either.
        windows.windows = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(
                    packageName = "com.example.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.TextView",
                            text = "Save",
                            bounds = BridgeBounds(0, 100, 200, 200),
                        ),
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
        )
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("a1", "tap", ref = "n2"), resolver.resolver)
        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.STALE_REF, outcome.code)
    }

    @Test
    fun packageChangeIsStaleRef() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        windows.windows = listOf(
            rawWindow(
                packageName = "com.other.app",
                root = rawNode(
                    packageName = "com.other.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.Button",
                            packageName = "com.other.app",
                            text = "Save",
                            clickable = true,
                            bounds = BridgeBounds(0, 100, 200, 200),
                        ),
                        rawNode(
                            className = "android.widget.EditText",
                            packageName = "com.other.app",
                            editable = true,
                            focused = true,
                            hintText = "Search",
                            bounds = BridgeBounds(0, 200, 400, 300),
                        ),
                    ),
                ),
            ),
        )
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("a1", "tap", ref = "n2"), resolver.resolver)
        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.STALE_REF, outcome.code)
    }

    @Test
    fun passwordTypeIsRefusedWithTheContractCode() {
        val passwordWindows = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(
                    packageName = "com.example.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.EditText",
                            editable = true,
                            password = true,
                            focused = true,
                            bounds = BridgeBounds(0, 100, 400, 200),
                        ),
                    ),
                ),
            ),
        )
        val windows = FakeWindowSource(passwordWindows)
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        windows.focusedTarget = BridgeFocusedTarget.PASSWORD
        val engine = BridgeActionEngine(windows)

        // Without a ref: the focused target is a password field.
        val noRef = engine.execute(ActionMessage("t1", "type", text = "hunter2"), resolver.resolver)
        assertFalse(noRef.ok)
        assertEquals(BridgeActionCodes.PASSWORD_REFUSED, noRef.code)

        // With a ref: the resolved node carries the password flag.
        val withRef = engine.execute(ActionMessage("t2", "type", ref = "n2", text = "hunter2"), resolver.resolver)
        assertFalse(withRef.ok)
        assertEquals(BridgeActionCodes.PASSWORD_REFUSED, withRef.code)
        assertEquals(0, windows.performCalls.size)
    }

    @Test
    fun nonEditableTypeIsRefused() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("t1", "type", ref = "n2", text = "hello"), resolver.resolver)
        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.FAILED, outcome.code)
        assertTrue(outcome.error?.contains("not editable") == true)
    }

    @Test
    fun typeOnEditableRefSetsText() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("t1", "type", ref = "n3", text = "hello"), resolver.resolver)
        assertTrue("type failed: ${outcome.error}", outcome.ok)
        val setText = windows.performCalls.firstOrNull { it.second == BridgeNodeOp.SET_TEXT }
        assertEquals("hello", setText?.third)
    }

    @Test
    fun typeWithoutRefNeedsAFocusedEditableTarget() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        windows.focusedTarget = BridgeFocusedTarget.NONE
        val none = engine.execute(ActionMessage("t1", "type", text = "x"), resolver.resolver)
        assertFalse(none.ok)
        assertTrue(none.error?.contains("no focused editable field") == true)

        windows.focusedTarget = BridgeFocusedTarget.EDITABLE
        windows.focusedSetTextResult = BridgeNodeOpResult.FAILED
        val failed = engine.execute(ActionMessage("t2", "type", text = "x"), resolver.resolver)
        assertFalse(failed.ok)

        windows.focusedSetTextResult = BridgeNodeOpResult.DONE
        val ok = engine.execute(ActionMessage("t3", "type", text = "x"), resolver.resolver)
        assertTrue(ok.ok)
    }

    @Test
    fun typeTextByteCapIsRecheckedPhoneSide() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val oversized = "x".repeat(BridgeProtocol.MAX_ACTION_TEXT_BYTES + 1)
        val outcome = engine.execute(ActionMessage("t1", "type", ref = "n3", text = oversized), resolver.resolver)
        assertFalse(outcome.ok)
        assertTrue(outcome.error?.contains("bytes UTF-8") == true)
    }

    @Test
    fun ownAppForegroundIsRefusedForEveryAction() {
        val windows = FakeWindowSource(defaultWindows())
        windows.ownAppForeground = true
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        for (action in listOf(
            ActionMessage("a1", "tap", x = 10, y = 10),
            ActionMessage("a2", "back"),
            ActionMessage("a3", "type", ref = "n3", text = "x"),
        )) {
            val outcome = engine.execute(action, resolver.resolver)
            assertFalse("${action.action} must be refused", outcome.ok)
            assertEquals(BridgeActionCodes.OWN_APP_REFUSED, outcome.code)
        }
        assertEquals(0, windows.pressCalls.size)
        assertEquals(0, windows.globalCalls.size)
    }

    @Test
    fun lockedScreenIsRefusedForEveryAction() {
        val windows = FakeWindowSource(defaultWindows())
        windows.lockedSecure = true
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        for (action in listOf(
            ActionMessage("a1", "tap", x = 10, y = 10),
            ActionMessage("a2", "home"),
        )) {
            val outcome = engine.execute(action, resolver.resolver)
            assertFalse("${action.action} must be refused", outcome.ok)
            assertEquals(BridgeActionCodes.LOCKED, outcome.code)
        }
    }

    @Test
    fun scrollWalksUpToTheFirstScrollableAncestor() {
        fun scrollWindows(scrollable: Boolean) = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(
                    packageName = "com.example.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.FrameLayout",
                            scrollable = scrollable,
                            bounds = BridgeBounds(0, 0, 720, 1600),
                            children = listOf(
                                rawNode(
                                    className = "android.widget.Button",
                                    text = "Inner",
                                    clickable = true,
                                    bounds = BridgeBounds(0, 100, 200, 200),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
        )

        val windows = FakeWindowSource(scrollWindows(scrollable = true))
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        // n3 is the inner button (path 0/0/0); its parent container is scrollable.
        val outcome = engine.execute(
            ActionMessage("s1", "scroll", ref = "n3", direction = "forward"),
            resolver.resolver,
        )
        assertTrue("scroll failed: ${outcome.error}", outcome.ok)
        assertTrue(windows.performCalls.any { it.second == BridgeNodeOp.SCROLL_FORWARD })

        // No scrollable ancestor anywhere: deterministic failure, no swipe fallback.
        val plain = FakeWindowSource(scrollWindows(scrollable = false))
        val plainResolver = ResolverFixture().also { it.commit(plain.windows) }
        val plainEngine = BridgeActionEngine(plain)
        val noScroll = plainEngine.execute(
            ActionMessage("s2", "scroll", ref = "n3", direction = "backward"),
            plainResolver.resolver,
        )
        assertFalse(noScroll.ok)
        assertEquals(BridgeActionCodes.FAILED, noScroll.code)
        assertTrue(noScroll.error?.contains("no scrollable ancestor") == true)
    }

    @Test
    fun scrollWithoutTargetFallsBackToTheFocusedNode() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        windows.scrollFromFocusedResult = BridgeNodeOpResult.NOT_OFFERED
        val none = engine.execute(ActionMessage("s1", "scroll", direction = "left"), resolver.resolver)
        assertFalse(none.ok)
        assertTrue(none.error?.contains("no focused scrollable node") == true)

        windows.scrollFromFocusedResult = BridgeNodeOpResult.DONE
        val ok = engine.execute(ActionMessage("s2", "scroll", direction = "left"), resolver.resolver)
        assertTrue(ok.ok)
    }

    @Test
    fun scrollAnchorOutsideScreenIsRefused() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("s1", "scroll", x = 99_999, y = 10, direction = "forward"), resolver.resolver)
        assertFalse(outcome.ok)
        assertTrue(outcome.error?.contains("outside the screen") == true)
        assertEquals(0, windows.performCalls.size)
    }

    @Test
    fun focusOnNonFocusableNodeIsRefused() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        // n2 is the Save button: not focusable.
        val outcome = engine.execute(ActionMessage("f1", "focus", ref = "n2"), resolver.resolver)
        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.FAILED, outcome.code)
        assertTrue(outcome.error?.contains("does not offer focus") == true)
    }

    @Test
    fun coordinateBoundsAreRecheckedOnThePhone() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        val tapOutside = engine.execute(ActionMessage("a1", "tap", x = 720, y = 10), resolver.resolver)
        assertFalse(tapOutside.ok)
        assertTrue(tapOutside.error?.contains("outside the screen") == true)
        assertEquals(0, windows.pressCalls.size)

        val swipeOutside = engine.execute(
            ActionMessage("a2", "swipe", x = 10, y = 10, x2 = 99_999, y2 = 20),
            resolver.resolver,
        )
        assertFalse(swipeOutside.ok)
        assertEquals(0, windows.swipeCalls.size)

        val tapInside = engine.execute(ActionMessage("a3", "tap", x = 719, y = 1_599), resolver.resolver)
        assertTrue(tapInside.ok)
    }

    @Test
    fun durationOverThePhoneCapIsRejectedNotClamped() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(
            ActionMessage("l1", "longPress", ref = "n2", durationMs = 10_001),
            resolver.resolver,
        )
        assertFalse(outcome.ok)
        assertTrue(outcome.error?.contains("10000") == true)
        assertEquals(0, windows.performCalls.size)
        assertEquals(0, windows.pressCalls.size)
    }

    @Test
    fun gestureDurationsFollowTheDesignDefaults() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        // Tap: 100 ms stroke.
        engine.execute(ActionMessage("a1", "tap", x = 10, y = 10), resolver.resolver)
        assertEquals(100, windows.pressDurations.last())

        // Long press without durationMs: 500 ms hold; the node action is preferred first.
        engine.execute(ActionMessage("a2", "longPress", ref = "n2"), resolver.resolver)
        assertEquals(500, windows.pressDurations.last())

        // Long press with an explicit duration within the cap.
        engine.execute(ActionMessage("a3", "longPress", x = 10, y = 10, durationMs = 800), resolver.resolver)
        assertEquals(800, windows.pressDurations.last())

        // Swipe default 300 ms, explicit 450 ms.
        engine.execute(ActionMessage("s1", "swipe", x = 10, y = 100, x2 = 10, y2 = 800), resolver.resolver)
        assertEquals(300, windows.swipeDurations.last())
        engine.execute(ActionMessage("s2", "swipe", x = 10, y = 100, x2 = 10, y2 = 800, durationMs = 450), resolver.resolver)
        assertEquals(450, windows.swipeDurations.last())
    }

    @Test
    fun gestureFailureFailsTheAction() {
        val windows = FakeWindowSource(defaultWindows())
        windows.pressResult = false
        windows.swipeResult = false
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        val tap = engine.execute(ActionMessage("a1", "tap", x = 10, y = 10), resolver.resolver)
        assertFalse(tap.ok)
        assertTrue(tap.error?.contains("gesture was not completed") == true)

        val swipe = engine.execute(ActionMessage("a2", "swipe", x = 10, y = 10, x2 = 10, y2 = 800), resolver.resolver)
        assertFalse(swipe.ok)
    }

    @Test
    fun resolutionTimeoutAndSensorOutageAreReported() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        windows.readOverride = BridgeWindowRead.TimedOut
        val timeout = engine.execute(ActionMessage("a1", "tap", ref = "n2"), resolver.resolver)
        assertFalse(timeout.ok)
        assertTrue(timeout.error?.contains("timed out") == true)

        windows.readOverride = BridgeWindowRead.Unavailable
        val unavailable = engine.execute(ActionMessage("a2", "tap", ref = "n2"), resolver.resolver)
        assertFalse(unavailable.ok)
        assertTrue(unavailable.error?.contains("unavailable") == true)
    }

    @Test
    fun globalActionsMapAndReport() {
        val windows = FakeWindowSource(defaultWindows())
        val engine = BridgeActionEngine(windows)
        assertTrue(engine.execute(ActionMessage("g1", "back"), resolverWith(windows)).ok)
        assertTrue(engine.execute(ActionMessage("g2", "home"), resolverWith(windows)).ok)
        assertTrue(engine.execute(ActionMessage("g3", "recents"), resolverWith(windows)).ok)
        assertEquals(
            listOf(BridgeGlobalAction.BACK, BridgeGlobalAction.HOME, BridgeGlobalAction.RECENTS),
            windows.globalCalls,
        )

        windows.globalResult = false
        val failed = engine.execute(ActionMessage("g4", "back"), resolverWith(windows))
        assertFalse(failed.ok)
    }

    private fun resolverWith(windows: FakeWindowSource): BridgeRefResolver {
        val fixture = ResolverFixture()
        fixture.commit(windows.windows)
        return fixture.resolver
    }

    @Test
    fun lockedCheckRunsBeforeOwnAppCheck() {
        val windows = FakeWindowSource(defaultWindows())
        windows.lockedSecure = true
        windows.ownAppForeground = true
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("a1", "back"), resolverWith(windows))
        assertEquals(BridgeActionCodes.LOCKED, outcome.code)
    }
}