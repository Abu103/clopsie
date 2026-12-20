package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NodeSnapshotTest {
    private val screen = BridgeScreen(1080, 2400)

    @Test
    fun roleMappingCoversTheContractExceptions() {
        assertEquals("button", SnapshotBuilder.mapRole("android.widget.Button"))
        assertEquals("button", SnapshotBuilder.mapRole("android.widget.ImageButton"))
        assertEquals("edit", SnapshotBuilder.mapRole("android.widget.EditText"))
        assertEquals("edit", SnapshotBuilder.mapRole("android.widget.AutoCompleteTextView"))
        assertEquals("text", SnapshotBuilder.mapRole("android.widget.TextView"))
        assertEquals("image", SnapshotBuilder.mapRole("android.widget.ImageView"))
        assertEquals("checkbox", SnapshotBuilder.mapRole("android.widget.CheckBox"))
        assertEquals("checkbox", SnapshotBuilder.mapRole("android.widget.Switch"))
        assertEquals("checkbox", SnapshotBuilder.mapRole("android.widget.RadioButton"))
        assertEquals("checkbox", SnapshotBuilder.mapRole("android.widget.ToggleButton"))
        assertEquals("recyclerview", SnapshotBuilder.mapRole("androidx.recyclerview.widget.RecyclerView"))
        assertEquals("framelayout", SnapshotBuilder.mapRole("android.widget.FrameLayout"))
    }

    @Test
    fun flagsAreTheExactContractStrings() {
        val all = rawNode(
            clickable = true,
            longClickable = true,
            editable = true,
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
        assertEquals(
            listOf(
                "clickable",
                "long-clickable",
                "editable",
                "focusable",
                "scrollable",
                "checkable",
                "checked",
                "enabled",
                "focused",
                "accessibilityFocused",
                "selected",
                "password",
                "invisible",
            ),
            SnapshotBuilder.mapFlags(all),
        )
        // checked only appears on a checkable node, enabled only when enabled.
        assertEquals(emptyList<String>(), SnapshotBuilder.mapFlags(rawNode(checked = true, enabled = false)))
    }

    @Test
    fun passwordNodesNeverCarryLabelOrText() {
        val tree = SnapshotBuilder.build(
            listOf(
                rawWindow(
                    root = rawNode(
                        password = true,
                        contentDescription = "PIN",
                        hintText = "hint",
                        text = "1234",
                    ),
                ),
            ),
            screen,
        )
        val node = tree.nodes.single()
        assertNull(node.label)
        assertNull(node.text)
        assertTrue("password" in node.flags)
    }

    @Test
    fun editableNodesSendHintNotTheCurrentValue() {
        val tree = SnapshotBuilder.build(
            listOf(
                rawWindow(
                    root = rawNode(
                        editable = true,
                        text = "secret value",
                        hintText = "Search",
                        contentDescription = null,
                    ),
                ),
            ),
            screen,
        )
        val node = tree.nodes.single()
        assertEquals("Search", node.label)
        assertNull(node.text)
    }

    @Test
    fun contentDescriptionWinsAndTextIsCapped() {
        val tree = SnapshotBuilder.build(
            listOf(
                rawWindow(
                    root = rawNode(
                        contentDescription = "a".repeat(600),
                        text = "b".repeat(2000),
                    ),
                ),
            ),
            screen,
        )
        val node = tree.nodes.single()
        assertEquals(BridgeProtocol.PHONE_LABEL_CHARS, node.label!!.length)
        assertEquals(BridgeProtocol.PHONE_TEXT_CHARS, node.text!!.length)
    }

    @Test
    fun sanitizeCollapsesWhitespaceAndControlCharacters() {
        assertEquals("hello world", SnapshotBuilder.sanitize("  hello\n\tworld\u0000  ", 100))
        assertEquals("abc", SnapshotBuilder.sanitize("abcdef", 3))
        // The cap counts collapsed content, spaces included.
        assertEquals("a b", SnapshotBuilder.sanitize("a b c", 3))
        assertNull(SnapshotBuilder.sanitize("   \n ", 100))
        assertNull(SnapshotBuilder.sanitize(null, 100))
    }

    @Test
    fun sanitizeNeverExceedsTheCap() {
        // Regression: a pending space was appended without a cap check, so
        // sanitize("ab cd", 3) returned "ab c" (maxChars + 1).
        assertEquals("ab", SnapshotBuilder.sanitize("ab cd", 3))
        assertEquals("ab c", SnapshotBuilder.sanitize("ab cd", 4))
        assertEquals("ab cd", SnapshotBuilder.sanitize("ab cd", 5))
        assertEquals("ab", SnapshotBuilder.sanitize("ab cd", 2))
        assertEquals("a", SnapshotBuilder.sanitize("a b", 2))
        assertEquals("a b", SnapshotBuilder.sanitize("a b", 3))
        assertEquals("a", SnapshotBuilder.sanitize("a b", 1))
        for (cap in 1..10) {
            for (input in listOf("ab cd ef", " a  b ", "abcdef", "a b c d e f")) {
                val result = SnapshotBuilder.sanitize(input, cap)
                assertTrue("cap $cap on \"$input\" gave \"$result\"", (result?.length ?: 0) <= cap)
            }
        }
        assertEquals(511, SnapshotBuilder.sanitize("x ".repeat(600), BridgeProtocol.PHONE_LABEL_CHARS)!!.length)
    }

    @Test
    fun nodePackageNeverSerializesEmptyWhenWindowPackageIsBlank() {
        val tree = SnapshotBuilder.build(
            listOf(rawWindow(packageName = "", root = rawNode(packageName = ""))),
            screen,
        )
        assertEquals("org.clopsie.app", tree.packageName)
        val node = tree.nodes.single()
        assertTrue(node.packageName.isNotEmpty())
        assertEquals(tree.packageName, node.packageName)
    }

    @Test
    fun nodePackageFallsBackFromNodeToWindowToSnapshot() {
        fun singleNodePackage(windowPackage: String, nodePackage: String): String =
            SnapshotBuilder.build(
                listOf(rawWindow(packageName = windowPackage, root = rawNode(packageName = nodePackage))),
                screen,
            ).nodes.single().packageName

        assertEquals("com.node.app", singleNodePackage("com.window.app", "com.node.app"))
        assertEquals("com.window.app", singleNodePackage("com.window.app", ""))
        assertEquals("org.clopsie.app", singleNodePackage("", ""))
        assertEquals("org.clopsie.app", singleNodePackage("   ", " "))
    }

    @Test
    fun multipleWindowsMergeUnderASyntheticRoot() {
        val first = rawWindow(
            root = rawNode(className = "android.widget.FrameLayout"),
            focused = true,
        )
        val second = rawWindow(
            root = rawNode(className = "android.widget.LinearLayout"),
            focused = false,
            active = false,
        )
        val tree = SnapshotBuilder.build(listOf(first, second), screen)
        assertEquals(3, tree.nodes.size)
        assertEquals("window", tree.nodes[0].role)
        assertNull(tree.nodes[0].parentIndex)
        assertEquals(BridgeBounds(0, 0, 1080, 2400), tree.nodes[0].bounds)
        assertEquals(listOf("enabled"), tree.nodes[0].flags)
        assertEquals(0, tree.nodes[1].parentIndex)
        assertEquals(0, tree.nodes[2].parentIndex)
        assertEquals("window", tree.nodes[1].role)
        assertEquals("window", tree.nodes[2].role)
        assertFalse(tree.truncated)
    }

    @Test
    fun aSingleWindowKeepsItsRootAsTheTreeRoot() {
        val tree = SnapshotBuilder.build(listOf(rawWindow(root = rawNode(className = "android.widget.FrameLayout"))), screen)
        assertEquals(1, tree.nodes.size)
        assertEquals("window", tree.nodes.single().role)
        assertFalse(tree.rootOnly)
    }

    @Test
    fun onlyApplicationWindowsOfThePrimaryPackageAreIncluded() {
        val primary = rawWindow(packageName = "com.example.app", root = rawNode(packageName = "com.example.app"))
        val otherApp = rawWindow(
            packageName = "com.other.app",
            root = rawNode(packageName = "com.other.app"),
            focused = false,
            active = false,
        )
        val ime = rawWindow(
            packageName = "com.example.app",
            root = rawNode(packageName = "com.example.app"),
            kind = RawWindowKind.INPUT_METHOD,
            focused = false,
            active = false,
        )
        val system = rawWindow(
            packageName = "com.example.app",
            root = rawNode(packageName = "com.example.app"),
            kind = RawWindowKind.SYSTEM,
            focused = false,
            active = false,
        )
        val tree = SnapshotBuilder.build(listOf(otherApp, ime, system, primary), screen)
        assertEquals("com.example.app", tree.packageName)
        assertEquals(1, tree.nodes.size)
        assertEquals("com.example.app", tree.nodes.single().packageName)
    }

    @Test
    fun ownAppWindowsAreExcludedAndOwnAppForegroundIsRootOnly() {
        val other = rawWindow(packageName = "com.example.app", root = rawNode(packageName = "com.example.app"))
        val own = rawWindow(
            packageName = "org.clopsie.app",
            root = rawNode(packageName = "org.clopsie.app"),
            focused = false,
            active = false,
        )
        val merged = SnapshotBuilder.build(listOf(other, own), screen)
        assertEquals("com.example.app", merged.packageName)
        assertEquals(1, merged.nodes.size)

        val foreground = SnapshotBuilder.build(
            listOf(
                rawWindow(
                    packageName = "org.clopsie.app",
                    root = rawNode(packageName = "org.clopsie.app"),
                    focused = true,
                ),
            ),
            screen,
        )
        assertTrue(foreground.rootOnly)
        assertEquals("org.clopsie.app", foreground.packageName)
        assertEquals(1, foreground.nodes.size)
        assertEquals("window", foreground.nodes.single().role)
    }

    @Test
    fun lockedSecureScreensAreRootOnly() {
        val tree = SnapshotBuilder.build(
            listOf(rawWindow(root = rawNode())),
            screen,
            SnapshotOptions(lockedSecure = true),
        )
        assertTrue(tree.rootOnly)
        assertEquals(1, tree.nodes.size)
        assertEquals(BridgeBounds(0, 0, 1080, 2400), tree.nodes.single().bounds)
    }

    @Test
    fun noWindowsStillYieldsAValidSyntheticRoot() {
        val tree = SnapshotBuilder.build(emptyList(), screen)
        assertTrue(tree.rootOnly)
        assertEquals("org.clopsie.app", tree.packageName)
        assertEquals(1, tree.nodes.size)
    }

    @Test
    fun nodeCapTruncationIsPrefixClosed() {
        val grandchildren = (1..5).map { index ->
            rawNode(text = "child $index", children = listOf(rawNode(text = "grand $index")))
        }
        val root = rawNode(children = grandchildren)
        val tree = SnapshotBuilder.build(
            listOf(rawWindow(root = root)),
            screen,
            SnapshotOptions(nodeCap = 4),
        )
        assertTrue(tree.truncated)
        assertEquals(4, tree.nodes.size)
        for ((position, node) in tree.nodes.withIndex()) {
            val parent = node.parentIndex
            assertTrue("parent must precede child", parent == null || parent < position)
        }
    }

    @Test
    fun depthCapDropsWholeSubtrees() {
        var deep = rawNode()
        repeat(70) { deep = rawNode(children = listOf(deep)) }
        val tree = SnapshotBuilder.build(
            listOf(rawWindow(root = deep)),
            screen,
            SnapshotOptions(depthCap = 3),
        )
        assertTrue(tree.truncated)
        assertEquals(4, tree.nodes.size)
        assertTrue(tree.nodes.all { it.depth <= 3 })
    }

    @Test
    fun boundsPassThroughUnclampedOffScreen() {
        val bounds = BridgeBounds(-50, -100, 2000, 3000)
        val tree = SnapshotBuilder.build(listOf(rawWindow(root = rawNode(bounds = bounds))), screen)
        assertEquals(bounds, tree.nodes.single().bounds)
    }
}
