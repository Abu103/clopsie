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
            override fun indexEntries(): Collection<RefIndexEntry> = allocator.entries()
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
    fun labelChangedSamePathNodeIsStaleRef() {
        val windows = FakeWindowSource(defaultWindows())
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        // The button is renamed Save -> Done: same path, same role, but the
        // ref identity no longer matches, so the action must fail stale_ref.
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
        assertFalse("label change must be stale: ${outcome.error}", outcome.ok)
        assertEquals(BridgeActionCodes.STALE_REF, outcome.code)
        assertEquals(0, windows.performCalls.size)
        assertEquals(0, windows.pressCalls.size)
    }

    @Test
    fun textChangedSamePathNodeIsStaleRef() {
        fun textWindows(value: String) = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(
                    packageName = "com.example.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.TextView",
                            text = value,
                            bounds = BridgeBounds(0, 100, 200, 200),
                        ),
                    ),
                ),
            ),
        )
        val windows = FakeWindowSource(textWindows("Before"))
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        windows.windows = textWindows("After")
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("a1", "tap", ref = "n2"), resolver.resolver)
        assertFalse("text change must be stale: ${outcome.error}", outcome.ok)
        assertEquals(BridgeActionCodes.STALE_REF, outcome.code)
        assertEquals(0, windows.performCalls.size)
    }

    @Test
    fun reorderedSiblingsFailStaleRefInsteadOfRebinding() {
        fun settingsWindow(children: List<RawNode>) = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(packageName = "com.example.app", children = children),
            ),
        )
        val wifi = rawNode(
            className = "android.widget.Button",
            text = "Wi-Fi",
            clickable = true,
            bounds = BridgeBounds(0, 100, 200, 200),
        )
        val bluetooth = rawNode(
            className = "android.widget.Button",
            text = "Bluetooth",
            clickable = true,
            bounds = BridgeBounds(0, 200, 200, 300),
        )
        val windows = FakeWindowSource(settingsWindow(listOf(wifi, bluetooth)))
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        // Insert Airplane mode at the top: path 0/0 now holds a different button.
        val airplane = rawNode(
            className = "android.widget.Button",
            text = "Airplane mode",
            clickable = true,
            bounds = BridgeBounds(0, 100, 200, 200),
        )
        windows.windows = settingsWindow(listOf(airplane, bluetooth, wifi))
        val engine = BridgeActionEngine(windows)
        val rebound = engine.execute(ActionMessage("a1", "tap", ref = "n2"), resolver.resolver)
        assertFalse("reorder must not rebind n2 to Airplane mode: ${rebound.error}", rebound.ok)
        assertEquals(BridgeActionCodes.STALE_REF, rebound.code)
        assertEquals(0, windows.performCalls.size)
        assertEquals(0, windows.pressCalls.size)

        // The unchanged sibling still resolves: same path, role, label and text.
        val unchanged = engine.execute(ActionMessage("a2", "tap", ref = "n3"), resolver.resolver)
        assertTrue("unchanged sibling must still resolve: ${unchanged.error}", unchanged.ok)
        assertEquals(BridgeNodeOp.CLICK, windows.performCalls.last().second)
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
    fun coordinateOverPasswordIsRefused() {
        val passwordWindows = listOf(
            rawWindow(
                packageName = "com.example.app",
                root = rawNode(
                    packageName = "com.example.app",
                    children = listOf(
                        rawNode(
                            className = "android.widget.Button",
                            text = "Safe",
                            clickable = true,
                            bounds = BridgeBounds(0, 0, 200, 100),
                        ),
                        rawNode(
                            className = "android.widget.EditText",
                            editable = true,
                            password = true,
                            bounds = BridgeBounds(0, 100, 400, 200),
                        ),
                    ),
                ),
            ),
        )
        val windows = FakeWindowSource(passwordWindows)
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        val tap = engine.execute(ActionMessage("a1", "tap", x = 100, y = 150), resolver.resolver)
        assertFalse(tap.ok)
        assertEquals(BridgeActionCodes.PASSWORD_REFUSED, tap.code)
        val longPress = engine.execute(ActionMessage("a2", "longPress", x = 100, y = 150), resolver.resolver)
        assertFalse(longPress.ok)
        assertEquals(BridgeActionCodes.PASSWORD_REFUSED, longPress.code)
        assertEquals(0, windows.pressCalls.size)

        // A coordinate tap on a safe node still works.
        val safe = engine.execute(ActionMessage("a3", "tap", x = 100, y = 50), resolver.resolver)
        assertTrue("safe coordinate tap must still work: ${safe.error}", safe.ok)
        assertEquals(1, windows.pressCalls.size)
    }

    @Test
    fun swipeEndpointsOverPasswordAreRefused() {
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
                            bounds = BridgeBounds(0, 100, 400, 200),
                        ),
                    ),
                ),
            ),
        )
        val windows = FakeWindowSource(passwordWindows)
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        val startsOnPassword = engine.execute(
            ActionMessage("s1", "swipe", x = 100, y = 150, x2 = 100, y2 = 800),
            resolver.resolver,
        )
        assertFalse(startsOnPassword.ok)
        assertEquals(BridgeActionCodes.PASSWORD_REFUSED, startsOnPassword.code)
        val endsOnPassword = engine.execute(
            ActionMessage("s2", "swipe", x = 100, y = 800, x2 = 100, y2 = 150),
            resolver.resolver,
        )
        assertFalse(endsOnPassword.ok)
        assertEquals(BridgeActionCodes.PASSWORD_REFUSED, endsOnPassword.code)
        assertEquals(0, windows.swipeCalls.size)

        // A swipe whose endpoints are both on safe nodes still works.
        val safe = engine.execute(
            ActionMessage("s3", "swipe", x = 10, y = 500, x2 = 10, y2 = 900),
            resolver.resolver,
        )
        assertTrue("safe swipe must still work: ${safe.error}", safe.ok)
        assertEquals(1, windows.swipeCalls.size)
    }

    @Test
    fun coordinateActionsOverSecureWindowAreRefused() {
        val windows = FakeWindowSource(defaultWindows())
        windows.secureWindow = true
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        val tap = engine.execute(ActionMessage("a1", "tap", x = 10, y = 10), resolver.resolver)
        assertFalse(tap.ok)
        assertEquals(BridgeActionCodes.SECURE_WINDOW, tap.code)
        val longPress = engine.execute(ActionMessage("a2", "longPress", x = 10, y = 10), resolver.resolver)
        assertFalse(longPress.ok)
        assertEquals(BridgeActionCodes.SECURE_WINDOW, longPress.code)
        val swipe = engine.execute(ActionMessage("a3", "swipe", x = 10, y = 10, x2 = 10, y2 = 800), resolver.resolver)
        assertFalse(swipe.ok)
        assertEquals(BridgeActionCodes.SECURE_WINDOW, swipe.code)
        assertEquals(0, windows.pressCalls.size)
        assertEquals(0, windows.swipeCalls.size)
    }

    @Test
    fun sensitivePackageDenylistIsOptIn() {
        val sensitiveWindows = listOf(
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
        assertTrue(
            "the opt-in list covers Settings, package installer and permission controller",
            BridgeActionEngine.SENSITIVE_PACKAGES.containsAll(
                listOf(
                    "com.android.settings",
                    "com.android.packageinstaller",
                    "com.android.permissioncontroller",
                ),
            ),
        )

        // Default engine: the denylist is off, so coordinate taps still work.
        val defaultWindows = FakeWindowSource(sensitiveWindows)
        val defaultResolver = ResolverFixture().also { it.commit(defaultWindows.windows) }
        val defaultEngine = BridgeActionEngine(defaultWindows)
        val allowed = defaultEngine.execute(ActionMessage("a1", "tap", x = 100, y = 150), defaultResolver.resolver)
        assertTrue("denylist must be opt-in: ${allowed.error}", allowed.ok)

        // Opted in: coordinate and ref actions are refused, navigation keys stay allowed.
        val windows = FakeWindowSource(sensitiveWindows)
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows, sensitivePackages = BridgeActionEngine.SENSITIVE_PACKAGES)
        val coordinate = engine.execute(ActionMessage("a2", "tap", x = 100, y = 150), resolver.resolver)
        assertFalse(coordinate.ok)
        assertEquals(BridgeActionCodes.FAILED, coordinate.code)
        val byRef = engine.execute(ActionMessage("a3", "tap", ref = "n2"), resolver.resolver)
        assertFalse(byRef.ok)
        assertEquals(BridgeActionCodes.FAILED, byRef.code)
        val back = engine.execute(ActionMessage("a4", "back"), resolver.resolver)
        assertTrue("navigation must remain available: ${back.error}", back.ok)
        assertEquals(0, windows.pressCalls.size)
        assertEquals(0, windows.performCalls.size)
    }

    @Test
    fun ownAppGuardFailsClosedWhenForegroundIsUnknown() {
        assertTrue(BridgeForegroundGuard.isOwnAppForeground("org.clopsie.app") { null })
        assertTrue(BridgeForegroundGuard.isOwnAppForeground("org.clopsie.app") { "  " })
        assertTrue(BridgeForegroundGuard.isOwnAppForeground("org.clopsie.app") { "org.clopsie.app" })
        assertTrue(
            BridgeForegroundGuard.isOwnAppForeground("org.clopsie.app") {
                throw IllegalStateException("window read failed")
            },
        )
        assertFalse(BridgeForegroundGuard.isOwnAppForeground("org.clopsie.app") { "com.example.app" })
    }

    @Test
    fun ownAppGuardExceptionRefusesTheAction() {
        val windows = FakeWindowSource(defaultWindows())
        windows.ownAppForegroundThrows = true
        val resolver = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)
        val outcome = engine.execute(ActionMessage("a1", "tap", x = 10, y = 10), resolver.resolver)
        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.OWN_APP_REFUSED, outcome.code)
        assertEquals(0, windows.pressCalls.size)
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

    private fun v12ActionMessages(): List<ActionMessage> = listOf(
        ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
        ActionMessage("a2", "openUrl", url = "https://example.com/"),
        ActionMessage("a3", "notificationShade", mode = "open"),
        ActionMessage("a4", "imeAction"),
    )

    @Test
    fun v12ActionsRefuseLockedFirstAndThenOwnAppForeground() {
        val windows = FakeWindowSource(defaultWindows())
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows, appLauncher = launcher)
        windows.lockedSecure = true
        windows.ownAppForeground = true
        for (action in v12ActionMessages()) {
            val locked = engine.execute(action, fixture.resolver)
            assertFalse("${action.action} must be refused while locked", locked.ok)
            assertEquals(BridgeActionCodes.LOCKED, locked.code)
        }
        windows.lockedSecure = false
        for (action in v12ActionMessages()) {
            val refused = engine.execute(action, fixture.resolver)
            assertFalse("${action.action} must be refused while Clopsie is foreground", refused.ok)
            assertEquals(BridgeActionCodes.OWN_APP_REFUSED, refused.code)
        }
        assertEquals(0, windows.imeCalls)
        assertTrue(launcher.launchedPackages.isEmpty())
        assertTrue(launcher.openedUrls.isEmpty())
        assertTrue(launcher.shadeModes.isEmpty())
    }

    @Test
    fun launchAppRefusesOwnPackageAndMapsLauncherOutcomes() {
        val windows = FakeWindowSource(defaultWindows())
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val ownPackage = "org.clopsie.app.proof"
        val engine = BridgeActionEngine(windows, ownPackage = ownPackage, appLauncher = launcher)

        val own = engine.execute(ActionMessage("a1", "launchApp", packageName = ownPackage), fixture.resolver)
        assertFalse(own.ok)
        assertEquals(BridgeActionCodes.OWN_APP_REFUSED, own.code)
        assertTrue("the launcher must not be called for the own package", launcher.launchedPackages.isEmpty())

        val ok = engine.execute(
            ActionMessage("a2", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )
        assertTrue("launch failed: ${ok.error}", ok.ok)
        assertEquals(listOf("com.android.settings"), launcher.launchedPackages)

        launcher.launchResult = BridgeAppResult.APP_NOT_FOUND
        val missing = engine.execute(ActionMessage("a3", "launchApp", packageName = "com.missing.app"), fixture.resolver)
        assertFalse(missing.ok)
        assertEquals(BridgeActionCodes.APP_NOT_FOUND, missing.code)

        launcher.launchResult = BridgeAppResult.NOT_LAUNCHABLE
        val notLaunchable = engine.execute(
            ActionMessage("a4", "launchApp", packageName = "com.example.service"),
            fixture.resolver,
        )
        assertFalse(notLaunchable.ok)
        assertEquals(BridgeActionCodes.NOT_LAUNCHABLE, notLaunchable.code)

        launcher.launchResult = BridgeAppResult.OWN_APP_REFUSED
        val resolvedOwn = engine.execute(
            ActionMessage("a5", "launchApp", packageName = "com.example.app"),
            fixture.resolver,
        )
        assertFalse(resolvedOwn.ok)
        assertEquals(BridgeActionCodes.OWN_APP_REFUSED, resolvedOwn.code)

        launcher.launchResult = BridgeAppResult.FAILED
        val failed = engine.execute(ActionMessage("a6", "launchApp", packageName = "com.example.app"), fixture.resolver)
        assertFalse(failed.ok)
        assertEquals(BridgeActionCodes.FAILED, failed.code)

        val beforeInvalid = launcher.launchedPackages.size
        val invalid = engine.execute(ActionMessage("a7", "launchApp", packageName = "settings"), fixture.resolver)
        assertFalse(invalid.ok)
        assertEquals(BridgeActionCodes.FAILED, invalid.code)
        assertEquals("invalid package names must not reach the launcher", beforeInvalid, launcher.launchedPackages.size)

        val noLauncher = BridgeActionEngine(windows)
        val unavailable = noLauncher.execute(
            ActionMessage("a8", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )
        assertFalse(unavailable.ok)
        assertEquals(BridgeActionCodes.FAILED, unavailable.code)
    }

    @Test
    fun openUrlValidatesPolicyAndMapsLauncherOutcomes() {
        val windows = FakeWindowSource(defaultWindows())
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows, appLauncher = launcher)

        val ok = engine.execute(
            ActionMessage("u1", "openUrl", url = "HTTP://example.com:8080/x"),
            fixture.resolver,
        )
        assertTrue("openUrl failed: ${ok.error}", ok.ok)
        assertEquals(listOf("http://example.com:8080/x"), launcher.openedUrls)

        launcher.openUrlResult = BridgeAppResult.NO_HANDLER
        val noHandler = engine.execute(
            ActionMessage("u2", "openUrl", url = "https://example.com/x"),
            fixture.resolver,
        )
        assertFalse(noHandler.ok)
        assertEquals(BridgeActionCodes.NO_HANDLER, noHandler.code)

        launcher.openUrlResult = BridgeAppResult.INVALID_URL
        val invalidFromPlatform = engine.execute(
            ActionMessage("u3", "openUrl", url = "https://example.com/x"),
            fixture.resolver,
        )
        assertFalse(invalidFromPlatform.ok)
        assertEquals(BridgeActionCodes.INVALID_URL, invalidFromPlatform.code)

        launcher.openUrlResult = BridgeAppResult.OWN_APP_REFUSED
        val own = engine.execute(ActionMessage("u4", "openUrl", url = "https://example.com/x"), fixture.resolver)
        assertFalse(own.ok)
        assertEquals(BridgeActionCodes.OWN_APP_REFUSED, own.code)

        launcher.openUrlResult = BridgeAppResult.FAILED
        val failed = engine.execute(ActionMessage("u5", "openUrl", url = "https://example.com/x"), fixture.resolver)
        assertFalse(failed.ok)
        assertEquals(BridgeActionCodes.FAILED, failed.code)

        // Defense in depth: a URL that bypassed wire validation never reaches the launcher.
        val before = launcher.openedUrls.size
        for (bad in listOf("javascript:alert(1)", "http://user:pass@example.com", "file:///sdcard/x")) {
            val refused = engine.execute(ActionMessage("bad", "openUrl", url = bad), fixture.resolver)
            assertFalse(refused.ok)
            assertEquals(BridgeActionCodes.INVALID_URL, refused.code)
        }
        assertEquals(before, launcher.openedUrls.size)
    }

    @Test
    fun notificationShadeMapsModesAndUnsupportedBelowApi31() {
        val windows = FakeWindowSource(defaultWindows())
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows, appLauncher = launcher)

        val open = engine.execute(ActionMessage("n1", "notificationShade", mode = "open"), fixture.resolver)
        assertTrue("shade open failed: ${open.error}", open.ok)
        val dismiss = engine.execute(ActionMessage("n2", "notificationShade", mode = "dismiss"), fixture.resolver)
        assertTrue("shade dismiss failed: ${dismiss.error}", dismiss.ok)
        assertEquals(listOf("open", "dismiss"), launcher.shadeModes)

        launcher.shadeResult = BridgeAppResult.UNSUPPORTED
        val unsupported = engine.execute(ActionMessage("n3", "notificationShade", mode = "dismiss"), fixture.resolver)
        assertFalse(unsupported.ok)
        assertEquals(BridgeActionCodes.UNSUPPORTED, unsupported.code)
        assertTrue(
            "the unsupported message must name the API floor: ${unsupported.error}",
            unsupported.error?.contains("Android 12") == true,
        )

        launcher.shadeResult = BridgeAppResult.FAILED
        val failed = engine.execute(ActionMessage("n4", "notificationShade", mode = "open"), fixture.resolver)
        assertFalse(failed.ok)
        assertEquals(BridgeActionCodes.FAILED, failed.code)

        val before = launcher.shadeModes.size
        val invalidMode = engine.execute(ActionMessage("n5", "notificationShade", mode = "close"), fixture.resolver)
        assertFalse(invalidMode.ok)
        assertEquals("invalid modes must not reach the launcher", before, launcher.shadeModes.size)
    }

    @Test
    fun imeActionMapsFocusedEditorOutcomes() {
        val windows = FakeWindowSource(defaultWindows())
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val engine = BridgeActionEngine(windows)

        windows.imeResult = BridgeImeResult.DONE
        val done = engine.execute(ActionMessage("i1", "imeAction"), fixture.resolver)
        assertTrue("imeAction failed: ${done.error}", done.ok)
        assertEquals(1, windows.imeCalls)

        windows.imeResult = BridgeImeResult.NO_TARGET
        val noTarget = engine.execute(ActionMessage("i2", "imeAction"), fixture.resolver)
        assertFalse(noTarget.ok)
        assertEquals(BridgeActionCodes.NO_IME_TARGET, noTarget.code)
        assertTrue(noTarget.error?.contains("focused editable") == true)

        windows.imeResult = BridgeImeResult.UNSUPPORTED
        val unsupported = engine.execute(ActionMessage("i3", "imeAction"), fixture.resolver)
        assertFalse(unsupported.ok)
        assertEquals(BridgeActionCodes.UNSUPPORTED, unsupported.code)
        assertTrue(unsupported.error?.contains("Android 11") == true)

        windows.imeResult = BridgeImeResult.FAILED
        val failed = engine.execute(ActionMessage("i4", "imeAction"), fixture.resolver)
        assertFalse(failed.ok)
        assertEquals(BridgeActionCodes.FAILED, failed.code)
        assertEquals(4, windows.imeCalls)
    }

    private class FakeClock {
        var nowMs = 0L
        val sleeps = mutableListOf<Long>()

        fun sleep(delayMs: Long) {
            sleeps.add(delayMs)
            nowMs += delayMs
        }
    }

    private fun engineWithClock(
        windows: BridgeWindowSource,
        appLauncher: BridgeAppLauncher? = null,
        clock: FakeClock,
        ownPackage: String = BridgeActionEngine.DEFAULT_OWN_PACKAGE,
    ): BridgeActionEngine = BridgeActionEngine(
        windows,
        ownPackage = ownPackage,
        appLauncher = appLauncher,
        foregroundWaitMs = 2_000L,
        foregroundPollMs = 50L,
        nowMs = { clock.nowMs },
        sleepMs = { delayMs -> clock.sleep(delayMs) },
    )

    @Test
    fun launchAppWithUnknownForegroundResolvingToAnotherAppWithin2sProceeds() {
        val windows = FakeWindowSource(defaultWindows())
        windows.foregroundSequence.add(BridgeForegroundState.UNKNOWN)
        windows.foregroundSequence.add(BridgeForegroundState.UNKNOWN)
        windows.foregroundSequence.add(BridgeForegroundState.OTHER_APP)
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        val outcome = engine.execute(
            ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )

        assertTrue("launchApp must proceed once another app gains the foreground: ${outcome.error}", outcome.ok)
        assertEquals(listOf("com.android.settings"), launcher.launchedPackages)
        assertEquals(listOf(50L, 50L), clock.sleeps)
        assertEquals(100L, clock.nowMs)
    }

    @Test
    fun launchAppWithUnknownForegroundResolvingToOwnAppIsRefusedAsOwnApp() {
        val windows = FakeWindowSource(defaultWindows())
        windows.foregroundSequence.add(BridgeForegroundState.UNKNOWN)
        windows.foregroundSequence.add(BridgeForegroundState.OWN_APP)
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        val outcome = engine.execute(
            ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )

        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.OWN_APP_REFUSED, outcome.code)
        assertTrue(launcher.launchedPackages.isEmpty())
        assertEquals(listOf(50L), clock.sleeps)
        assertEquals(50L, clock.nowMs)
    }

    @Test
    fun launchAppWithOwnAppForegroundRefusesImmediatelyWithoutWaiting() {
        val windows = FakeWindowSource(defaultWindows())
        windows.foreground = BridgeForegroundState.OWN_APP
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        val outcome = engine.execute(
            ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )

        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.OWN_APP_REFUSED, outcome.code)
        assertEquals("Clopsie is in the foreground; the bridge does not drive its own UI", outcome.error)
        assertTrue(launcher.launchedPackages.isEmpty())
        assertTrue("own-app foreground must not wait or poll: ${clock.sleeps}", clock.sleeps.isEmpty())
        assertEquals(0L, clock.nowMs)
    }

    @Test
    fun launchAppWithUnknownForegroundForFullTwoSecondsRefusesForegroundUnknown() {
        val windows = FakeWindowSource(defaultWindows())
        windows.foreground = BridgeForegroundState.UNKNOWN
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        val outcome = engine.execute(
            ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )

        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.FOREGROUND_UNKNOWN, outcome.code)
        assertTrue(launcher.launchedPackages.isEmpty())
        assertEquals(2_000L, clock.nowMs)
        assertEquals(2_000L, clock.sleeps.sum())
        assertTrue("poll interval must stay bounded: ${clock.sleeps}", clock.sleeps.all { it == 50L })
        assertTrue(
            "message must state the foreground could not be determined: ${outcome.error}",
            outcome.error?.contains("foreground window could not be determined") == true,
        )
        assertFalse(
            "message must not claim Clopsie is in the foreground: ${outcome.error}",
            outcome.error?.contains("Clopsie is in the foreground") == true,
        )
    }

    @Test
    fun launchAppWithUnreadableForegroundWaitsThenRefusesForegroundUnknown() {
        val windows = FakeWindowSource(defaultWindows())
        windows.ownAppForegroundThrows = true
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        val outcome = engine.execute(
            ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )

        assertFalse(outcome.ok)
        assertEquals(BridgeActionCodes.FOREGROUND_UNKNOWN, outcome.code)
        assertTrue(launcher.launchedPackages.isEmpty())
        assertEquals(2_000L, clock.nowMs)
    }

    @Test
    fun launchAppWithOtherAppForegroundProceedsWithoutWaiting() {
        val windows = FakeWindowSource(defaultWindows())
        windows.foreground = BridgeForegroundState.OTHER_APP
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        val outcome = engine.execute(
            ActionMessage("a1", "launchApp", packageName = "com.android.settings"),
            fixture.resolver,
        )

        assertTrue("launchApp failed: ${outcome.error}", outcome.ok)
        assertEquals(listOf("com.android.settings"), launcher.launchedPackages)
        assertTrue("known foreground must not wait: ${clock.sleeps}", clock.sleeps.isEmpty())
        assertEquals(0L, clock.nowMs)
    }

    @Test
    fun otherActionsStayFailClosedImmediatelyWhenForegroundIsUnknown() {
        val windows = FakeWindowSource(defaultWindows())
        windows.foreground = BridgeForegroundState.UNKNOWN
        val launcher = FakeAppLauncher()
        val fixture = ResolverFixture().also { it.commit(windows.windows) }
        val clock = FakeClock()
        val engine = engineWithClock(windows, launcher, clock)

        for (action in listOf(
            ActionMessage("a1", "tap", x = 10, y = 10),
            ActionMessage("a2", "back"),
            ActionMessage("a3", "openUrl", url = "https://example.com/"),
            ActionMessage("a4", "notificationShade", mode = "open"),
            ActionMessage("a5", "imeAction"),
        )) {
            val outcome = engine.execute(action, fixture.resolver)
            assertFalse("${action.action} must stay refused while foreground is unknown", outcome.ok)
            assertEquals(BridgeActionCodes.OWN_APP_REFUSED, outcome.code)
        }

        assertTrue("only launchApp may poll the foreground: ${clock.sleeps}", clock.sleeps.isEmpty())
        assertEquals(0L, clock.nowMs)
        assertEquals(0, windows.pressCalls.size)
        assertEquals(0, windows.globalCalls.size)
        assertEquals(0, windows.imeCalls)
        assertTrue(launcher.openedUrls.isEmpty())
        assertTrue(launcher.shadeModes.isEmpty())
    }
}