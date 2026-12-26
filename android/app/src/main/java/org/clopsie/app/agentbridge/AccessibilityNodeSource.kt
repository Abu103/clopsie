package org.clopsie.app.agentbridge

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.app.KeyguardManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.view.Display
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import androidx.annotation.RequiresApi
import org.clopsie.app.interactions.AndroidScreenMetrics
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * The Android implementation of the bridge sensor seams: reads the
 * accessibility tree into framework-free [RawWindow] copies (copy-then-recycle,
 * never retaining an [AccessibilityNodeInfo] across events or threads),
 * performs node actions and gestures on a dedicated sensor handler thread, and
 * captures screenshots with `takeScreenshot` (API 30+).
 *
 * Window selection mirrors [SnapshotBuilder]: only `TYPE_APPLICATION` windows
 * are read; the builder filters to the primary window's package and excludes
 * the own app, input methods, system, and overlay windows. Keyboard windows
 * are never traversed, so refs can never address them.
 */
class AccessibilityBridgeSensor(
    private val service: AccessibilityService,
    override val ownPackage: String = service.packageName,
) : BridgeSensor, BridgeWindowSource, BridgeFrameSource {

    override val appLauncher: BridgeAppLauncher = AndroidAppLauncher(service, ownPackage)

    /**
     * Platform-gated v1.2 capabilities: launch-app, open-url and
     * notification-shade always; ime-action only on API 30+.
     */
    override val capabilities: Set<String> = BridgeProtocol.v12CapabilitiesForApi(Build.VERSION.SDK_INT)

    private val sensorThread = HandlerThread("clopsie-bridge-sensor").apply { start() }
    private val sensorHandler = Handler(sensorThread.looper)
    private val sensorExecutor = Executor { command -> sensorHandler.post(command) }

    /**
     * Set when the platform refuses a screenshot with ERROR_TAKE_SCREENSHOT_SECURE
     * (the window is FLAG_SECURE), cleared on the next successful grab. This is
     * the only FLAG_SECURE signal accessibility exposes, so actions in that
     * package are refused with `secure_window` until a grab succeeds again.
     */
    @Volatile
    private var secureWindowObserved = false

    /** Package whose window blocked the last screenshot; null when unknown. */
    @Volatile
    private var secureWindowPackage: String? = null

    override val windowSource: BridgeWindowSource get() = this
    override val frameSource: BridgeFrameSource get() = this

    override val supported: Boolean
        get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R

    /** Releases the sensor handler thread; called when the accessibility service detaches. */
    fun close() {
        try {
            sensorThread.quitSafely()
        } catch (_: Exception) {
            // ignore
        }
    }

    // ------------------------------------------------------------------
    // Screen and protection checks
    // ------------------------------------------------------------------

    override fun screen(): BridgeScreen {
        return try {
            val metrics = AndroidScreenMetrics.read(service)
            BridgeScreen(metrics.width.coerceAtLeast(1), metrics.height.coerceAtLeast(1))
        } catch (_: Exception) {
            val fallback = service.resources.displayMetrics
            BridgeScreen(fallback.widthPixels.coerceAtLeast(1), fallback.heightPixels.coerceAtLeast(1))
        }
    }

    override fun isOwnAppForeground(): Boolean =
        BridgeForegroundGuard.isOwnAppForeground(ownPackage) { currentForegroundPackage() }

    /** Tri-state foreground from the focused (else active) window package; unreadable is UNKNOWN. */
    override fun foregroundState(): BridgeForegroundState = try {
        BridgeForegroundGuard.classify(ownPackage, currentForegroundPackage())
    } catch (_: Exception) {
        BridgeForegroundState.UNKNOWN
    }

    override fun isSecureWindow(): Boolean {
        if (!secureWindowObserved) return false
        val current = try {
            currentForegroundPackage()
        } catch (_: Exception) {
            null
        }
        // Fail closed when the foreground is unknown; otherwise only the package
        // that blocked the screenshot stays refused until a grab succeeds again.
        return current == null || secureWindowPackage == null || current == secureWindowPackage
    }

    /** Focused (else active) window's root package, or null when it cannot be determined. */
    private fun currentForegroundPackage(): String? {
        val windows = service.windows
        val target = windows.firstOrNull { it.isFocused }
            ?: windows.firstOrNull { it.isActive }
            ?: return null
        val root = acquireRoot(target) ?: return null
        return try {
            readString(root.packageName)
        } finally {
            recycle(root)
        }
    }

    @Suppress("DEPRECATION")
    override fun isKeyguardLockedSecure(): Boolean {
        return try {
            val manager = service.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
                ?: return false
            manager.isKeyguardLocked && manager.isKeyguardSecure
        } catch (_: Exception) {
            false
        }
    }

    // ------------------------------------------------------------------
    // Window reads
    // ------------------------------------------------------------------

    override fun readWindows(budgetMs: Long): BridgeWindowRead {
        return try {
            val applicationWindows = applicationWindowInfos()
            if (applicationWindows.isEmpty()) return BridgeWindowRead.Ok(emptyList())
            val traversal = Traversal(SystemClock.uptimeMillis() + budgetMs.coerceAtLeast(1L), NODE_CAP)
            val windows = ArrayList<RawWindow>(applicationWindows.size)
            for (info in applicationWindows) {
                val root = acquireRoot(info) ?: continue
                try {
                    val raw = copyNode(root, 0, traversal) ?: continue
                    val packageName = readString(root.packageName).orEmpty()
                    windows.add(
                        RawWindow(
                            packageName = packageName,
                            root = raw,
                            kind = RawWindowKind.APPLICATION,
                            focused = info.isFocused,
                            active = info.isActive,
                        ),
                    )
                } catch (_: Exception) {
                    // A window that cannot be read never fails the whole snapshot.
                } finally {
                    recycle(root)
                }
                if (traversal.timedOut) return BridgeWindowRead.TimedOut
            }
            BridgeWindowRead.Ok(windows)
        } catch (_: Exception) {
            BridgeWindowRead.Unavailable
        }
    }

    /** Bounded traversal state: node cap plus an elapsed-time deadline. */
    private class Traversal(val deadlineUptimeMs: Long, var nodesRemaining: Int) {
        var timedOut = false
            private set

        fun allow(): Boolean {
            if (timedOut || nodesRemaining <= 0) return false
            nodesRemaining--
            if ((nodesRemaining and 31) == 0 && SystemClock.uptimeMillis() > deadlineUptimeMs) {
                timedOut = true
                return false
            }
            return true
        }
    }

    /**
     * Copies one node to a [RawNode], depth-first pre-order, recycling every
     * node after its children are read. Password and editable field values are
     * never read (design section 5); hints and descriptions are.
     */
    @Suppress("DEPRECATION")
    private fun copyNode(node: AccessibilityNodeInfo, depth: Int, traversal: Traversal): RawNode? {
        if (depth > BridgeProtocol.MAX_DEPTH) return null
        if (!traversal.allow()) return null
        val isPassword = readBool { node.isPassword }
        val isEditable = readBool { node.isEditable }
        val bounds = Rect()
        try {
            node.getBoundsInScreen(bounds)
        } catch (_: Exception) {
            bounds.setEmpty()
        }
        val childCount = readInt { node.childCount }
        val children = ArrayList<RawNode>(childCount)
        for (index in 0 until childCount) {
            val child = try {
                node.getChild(index)
            } catch (_: Exception) {
                null
            } ?: continue
            try {
                copyNode(child, depth + 1, traversal)?.let { children += it }
            } catch (_: Exception) {
                // A single unreadable child never fails the whole snapshot.
            } finally {
                recycle(child)
            }
        }
        return RawNode(
            className = readString(node.className).orEmpty(),
            packageName = readString(node.packageName).orEmpty(),
            contentDescription = readString(node.contentDescription),
            hintText = if (isEditable) readString(node.hintText) else null,
            text = if (isPassword || isEditable) null else readString(node.text),
            bounds = BridgeBounds(bounds.left, bounds.top, bounds.right, bounds.bottom),
            clickable = readBool { node.isClickable },
            longClickable = readBool { node.isLongClickable },
            editable = isEditable,
            focusable = readBool { node.isFocusable },
            scrollable = readBool { node.isScrollable },
            checkable = readBool { node.isCheckable },
            checked = readBool { node.isChecked },
            enabled = readBool { node.isEnabled },
            focused = readBool { node.isFocused },
            accessibilityFocused = readBool { node.isAccessibilityFocused },
            selected = readBool { node.isSelected },
            password = isPassword,
            visibleToUser = readBool { node.isVisibleToUser },
            children = children,
        )
    }

    private fun applicationWindowInfos(): List<AccessibilityWindowInfo> {
        return try {
            service.windows.filter { it.type == AccessibilityWindowInfo.TYPE_APPLICATION }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /**
     * Mirrors SnapshotBuilder's window selection for path resolution: the
     * primary (focused, else active, else first) application window's package
     * wins, own-package windows are excluded, and the surviving windows keep
     * the platform order so merged-tree paths address the same windows.
     */
    private fun includedApplicationWindows(): List<AccessibilityWindowInfo> {
        val application = applicationWindowInfos()
        if (application.isEmpty()) return emptyList()
        val primary = application.firstOrNull { it.isFocused }
            ?: application.firstOrNull { it.isActive }
            ?: application.firstOrNull()
            ?: return emptyList()
        val packageName = windowPackageOf(primary) ?: return emptyList()
        if (packageName.isBlank() || packageName == ownPackage) return emptyList()
        return application.filter { windowPackageOf(it) == packageName }
    }

    private fun windowPackageOf(info: AccessibilityWindowInfo): String? {
        val root = acquireRoot(info) ?: return null
        return try {
            readString(root.packageName)
        } finally {
            recycle(root)
        }
    }

    // ------------------------------------------------------------------
    // Node actions by merged-tree path
    // ------------------------------------------------------------------

    override fun performByPath(path: String, op: BridgeNodeOp, text: String?): BridgeNodeOpResult {
        return withLiveNodeAtPath(path) { live ->
            try {
                performNodeOp(live, op, text)
            } catch (_: Exception) {
                BridgeNodeOpResult.FAILED
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun performNodeOp(node: AccessibilityNodeInfo, op: BridgeNodeOp, text: String?): BridgeNodeOpResult {
        return when (op) {
            BridgeNodeOp.CLICK -> if (readBool { node.isClickable }) {
                if (readBool { node.performAction(AccessibilityNodeInfo.ACTION_CLICK) }) {
                    BridgeNodeOpResult.DONE
                } else {
                    BridgeNodeOpResult.FAILED
                }
            } else {
                BridgeNodeOpResult.NOT_OFFERED
            }
            BridgeNodeOp.LONG_CLICK -> if (readBool { node.isLongClickable }) {
                if (readBool { node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK) }) {
                    BridgeNodeOpResult.DONE
                } else {
                    BridgeNodeOpResult.FAILED
                }
            } else {
                BridgeNodeOpResult.NOT_OFFERED
            }
            BridgeNodeOp.FOCUS -> if (readBool { node.isFocusable }) {
                if (readBool { node.performAction(AccessibilityNodeInfo.ACTION_FOCUS) }) {
                    BridgeNodeOpResult.DONE
                } else {
                    BridgeNodeOpResult.FAILED
                }
            } else {
                BridgeNodeOpResult.NOT_OFFERED
            }
            BridgeNodeOp.SET_TEXT -> when {
                readBool { node.isPassword } -> BridgeNodeOpResult.PASSWORD
                readBool { node.isEditable } -> {
                    // Focus first (best effort), then replace the field text.
                    readBool { node.performAction(AccessibilityNodeInfo.ACTION_FOCUS) }
                    val arguments = android.os.Bundle().apply {
                        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text ?: "")
                    }
                    if (readBool { node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments) }) {
                        BridgeNodeOpResult.DONE
                    } else {
                        BridgeNodeOpResult.FAILED
                    }
                }
                else -> BridgeNodeOpResult.NOT_OFFERED
            }
            BridgeNodeOp.SCROLL_FORWARD -> scrollToAction(node, AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
            BridgeNodeOp.SCROLL_BACKWARD -> scrollToAction(node, AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
            BridgeNodeOp.SCROLL_LEFT -> scrollByGesture(node, left = true)
            BridgeNodeOp.SCROLL_RIGHT -> scrollByGesture(node, left = false)
        }
    }

    /** Walks up from the live node to the first ancestor offering the scroll action. */
    @Suppress("DEPRECATION")
    private fun scrollToAction(node: AccessibilityNodeInfo, actionId: Int): BridgeNodeOpResult {
        var current: AccessibilityNodeInfo? = node
        var walked: AccessibilityNodeInfo? = null
        try {
            var depth = 0
            while (depth <= BridgeProtocol.MAX_DEPTH) {
                val live = current ?: break
                if (readBool { live.performAction(actionId) }) return BridgeNodeOpResult.DONE
                val parent = readNode { live.parent }
                recycle(walked)
                walked = parent
                current = parent
                depth++
            }
            return BridgeNodeOpResult.NOT_OFFERED
        } catch (_: Exception) {
            return BridgeNodeOpResult.FAILED
        } finally {
            recycle(walked)
        }
    }

    /**
     * The platform offers no horizontal scroll node action, so left/right
     * scrolling is a bounded gesture swipe across the target (the same
     * mechanism as the wire swipe action), not a fallback for a failed node
     * action. "left" flicks the finger right-to-left, advancing a horizontal
     * pager the standard way.
     */
    private fun scrollByGesture(node: AccessibilityNodeInfo, left: Boolean): BridgeNodeOpResult {
        val bounds = Rect()
        try {
            node.getBoundsInScreen(bounds)
        } catch (_: Exception) {
            return BridgeNodeOpResult.FAILED
        }
        if (bounds.width() <= 0 || bounds.height() <= 0) return BridgeNodeOpResult.NOT_OFFERED
        val inset = (bounds.width() / 4).coerceIn(1, 48)
        val startX = if (left) bounds.right - inset else bounds.left + inset
        val endX = if (left) bounds.left + inset else bounds.right - inset
        val y = bounds.centerY()
        return if (dispatchSwipe(startX, y, endX, y, SCROLL_SWIPE_DURATION_MS)) {
            BridgeNodeOpResult.DONE
        } else {
            BridgeNodeOpResult.FAILED
        }
    }

    /**
     * Re-enumerates the included windows, re-resolves the merged-tree path to a
     * live node, and runs [block] on it. The live node is owned by [block];
     * every other acquired node is recycled in the finally.
     */
    private fun withLiveNodeAtPath(
        path: String,
        block: (AccessibilityNodeInfo) -> BridgeNodeOpResult,
    ): BridgeNodeOpResult {
        val held = ArrayList<AccessibilityNodeInfo>()
        try {
            val segments = path.split('/').filter { it.isNotEmpty() }.mapNotNull { it.toIntOrNull() }
            if (segments.isEmpty() || segments[0] != 0) return BridgeNodeOpResult.PATH_GONE
            val included = includedApplicationWindows()
            if (included.isEmpty()) return BridgeNodeOpResult.PATH_GONE
            if (included.size == 1) {
                if (segments.size < 2) return BridgeNodeOpResult.NOT_OFFERED // the window root itself
                val root = acquireRoot(included[0]) ?: return BridgeNodeOpResult.PATH_GONE
                held.add(root)
                val node = descend(root, segments, 1, held) ?: return BridgeNodeOpResult.PATH_GONE
                return block(node)
            }
            if (segments.size < 3) return BridgeNodeOpResult.NOT_OFFERED // the synthetic root or a window root
            val windowIndex = segments[1]
            if (windowIndex < 0 || windowIndex >= included.size) return BridgeNodeOpResult.PATH_GONE
            val root = acquireRoot(included[windowIndex]) ?: return BridgeNodeOpResult.PATH_GONE
            held.add(root)
            val node = descend(root, segments, 2, held) ?: return BridgeNodeOpResult.PATH_GONE
            return block(node)
        } catch (_: Exception) {
            return BridgeNodeOpResult.FAILED
        } finally {
            for (node in held) {
                recycle(node)
            }
        }
    }

    /**
     * Walks child indices from [fromIndex]; every acquired node is added to
     * [held] so the caller recycles exactly once.
     */
    private fun descend(
        root: AccessibilityNodeInfo,
        segments: List<Int>,
        fromIndex: Int,
        held: ArrayList<AccessibilityNodeInfo>,
    ): AccessibilityNodeInfo? {
        var current = root
        for (index in fromIndex until segments.size) {
            val childIndex = segments[index]
            val childCount = readInt { current.childCount }
            if (childIndex < 0 || childIndex >= childCount) return null
            val child = try {
                current.getChild(childIndex)
            } catch (_: Exception) {
                null
            } ?: return null
            held.add(child)
            current = child
        }
        return current
    }

    // ------------------------------------------------------------------
    // Focused-editable and scroll-from-point/focused targets
    // ------------------------------------------------------------------

    override fun focusedEditableTarget(): BridgeFocusedTarget {
        val found = findFirstLiveNode { node ->
            readBool { node.isEditable } && (readBool { node.isFocused } || readBool { node.isAccessibilityFocused })
        } ?: return BridgeFocusedTarget.NONE
        return try {
            if (readBool { found.isPassword }) BridgeFocusedTarget.PASSWORD else BridgeFocusedTarget.EDITABLE
        } catch (_: Exception) {
            BridgeFocusedTarget.NONE
        } finally {
            recycle(found)
        }
    }

    override fun performFocusedSetText(text: String): BridgeNodeOpResult {
        val found = findFirstLiveNode { node ->
            readBool { node.isEditable } && (readBool { node.isFocused } || readBool { node.isAccessibilityFocused })
        } ?: return BridgeNodeOpResult.NOT_OFFERED
        return try {
            performNodeOp(found, BridgeNodeOp.SET_TEXT, text)
        } catch (_: Exception) {
            BridgeNodeOpResult.FAILED
        } finally {
            recycle(found)
        }
    }

    /**
     * Sends the focused editable node's configured IME action with
     * ACTION_IME_ENTER (API 30+). The field text is never read or written; a
     * password editor is allowed because only the editor's own action runs.
     */
    override fun performImeEnter(): BridgeImeResult {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return BridgeImeResult.UNSUPPORTED
        val found = findFirstLiveNode { node ->
            readBool { node.isEditable } && (readBool { node.isFocused } || readBool { node.isAccessibilityFocused })
        } ?: return BridgeImeResult.NO_TARGET
        return try {
            performImeEnterOn(found)
        } finally {
            recycle(found)
        }
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun performImeEnterOn(node: AccessibilityNodeInfo): BridgeImeResult {
        return try {
            if (readBool { node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id) }) {
                BridgeImeResult.DONE
            } else {
                BridgeImeResult.FAILED
            }
        } catch (_: Exception) {
            BridgeImeResult.FAILED
        }
    }

    override fun performScrollFromPoint(x: Int, y: Int, op: BridgeNodeOp): BridgeNodeOpResult {
        if (op == BridgeNodeOp.SCROLL_LEFT || op == BridgeNodeOp.SCROLL_RIGHT) {
            // Horizontal scrolling has no node action; swipe across the anchor.
            val display = screen()
            val reach = (display.width / 3).coerceIn(1, 480)
            val left = op == BridgeNodeOp.SCROLL_LEFT
            val startX = (if (left) x + reach else x - reach).coerceIn(0, display.width - 1)
            val endX = (if (left) x - reach else x + reach).coerceIn(0, display.width - 1)
            val anchorY = y.coerceIn(0, display.height - 1)
            return if (dispatchSwipe(startX, anchorY, endX, anchorY, SCROLL_SWIPE_DURATION_MS)) {
                BridgeNodeOpResult.DONE
            } else {
                BridgeNodeOpResult.FAILED
            }
        }
        val found = findDeepestLiveNodeContaining(x, y) ?: return BridgeNodeOpResult.NOT_OFFERED
        return try {
            performNodeOp(found, op, null)
        } catch (_: Exception) {
            BridgeNodeOpResult.FAILED
        } finally {
            recycle(found)
        }
    }

    override fun performScrollFromFocused(op: BridgeNodeOp): BridgeNodeOpResult {
        val found = findFirstLiveNode { node ->
            readBool { node.isFocused } || readBool { node.isAccessibilityFocused }
        } ?: return BridgeNodeOpResult.NOT_OFFERED
        return try {
            if (op == BridgeNodeOp.SCROLL_LEFT || op == BridgeNodeOp.SCROLL_RIGHT) {
                scrollByGesture(found, left = op == BridgeNodeOp.SCROLL_LEFT)
            } else {
                performNodeOp(found, op, null)
            }
        } catch (_: Exception) {
            BridgeNodeOpResult.FAILED
        } finally {
            recycle(found)
        }
    }

    /**
     * First matching live node in the included windows, bounded by the node cap
     * and a time budget. The returned node is owned by the caller (never
     * recycled here); everything else is recycled during the walk.
     */
    private fun findFirstLiveNode(matches: (AccessibilityNodeInfo) -> Boolean): AccessibilityNodeInfo? {
        var found: AccessibilityNodeInfo? = null
        val deadline = SystemClock.uptimeMillis() + TRAVERSAL_BUDGET_MS
        var remaining = NODE_CAP
        fun walk(node: AccessibilityNodeInfo, depth: Int): Boolean {
            if (found != null) return true
            if (depth > BridgeProtocol.MAX_DEPTH || remaining-- <= 0) return false
            if ((remaining and 31) == 0 && SystemClock.uptimeMillis() > deadline) return false
            if (matches(node)) {
                found = node
                return true
            }
            val childCount = readInt { node.childCount }
            for (index in 0 until childCount) {
                val child = try {
                    node.getChild(index)
                } catch (_: Exception) {
                    null
                } ?: continue
                try {
                    if (walk(child, depth + 1)) return true
                } finally {
                    if (child !== found) recycle(child)
                }
            }
            return false
        }
        for (info in includedApplicationWindows()) {
            val root = acquireRoot(info) ?: continue
            try {
                walk(root, 0)
            } catch (_: Exception) {
                // keep searching the other windows
            } finally {
                recycle(root)
            }
            if (found != null) break
        }
        return found
    }

    /** Deepest live node whose screen bounds contain the point; owned by the caller. */
    private fun findDeepestLiveNodeContaining(x: Int, y: Int): AccessibilityNodeInfo? {
        var best: AccessibilityNodeInfo? = null
        var bestDepth = -1
        val deadline = SystemClock.uptimeMillis() + TRAVERSAL_BUDGET_MS
        var remaining = NODE_CAP
        fun walk(node: AccessibilityNodeInfo, depth: Int) {
            if (depth > BridgeProtocol.MAX_DEPTH || remaining-- <= 0) return
            if ((remaining and 31) == 0 && SystemClock.uptimeMillis() > deadline) return
            if (containsPoint(node, x, y) && depth > bestDepth) {
                recycle(best)
                best = node
                bestDepth = depth
            }
            val childCount = readInt { node.childCount }
            for (index in 0 until childCount) {
                val child = try {
                    node.getChild(index)
                } catch (_: Exception) {
                    null
                } ?: continue
                walk(child, depth + 1)
                if (child !== best) recycle(child)
            }
        }
        for (info in includedApplicationWindows()) {
            val root = acquireRoot(info) ?: continue
            try {
                walk(root, 0)
            } catch (_: Exception) {
                // keep searching the other windows
            } finally {
                recycle(root)
            }
        }
        return best
    }

    private fun containsPoint(node: AccessibilityNodeInfo, x: Int, y: Int): Boolean {
        val bounds = Rect()
        return try {
            node.getBoundsInScreen(bounds)
            bounds.left <= x && x < bounds.right && bounds.top <= y && y < bounds.bottom
        } catch (_: Exception) {
            false
        }
    }

    // ------------------------------------------------------------------
    // Global actions and gestures
    // ------------------------------------------------------------------

    override fun performGlobal(action: BridgeGlobalAction): Boolean {
        val actionId = when (action) {
            BridgeGlobalAction.BACK -> AccessibilityService.GLOBAL_ACTION_BACK
            BridgeGlobalAction.HOME -> AccessibilityService.GLOBAL_ACTION_HOME
            BridgeGlobalAction.RECENTS -> AccessibilityService.GLOBAL_ACTION_RECENTS
        }
        return try {
            service.performGlobalAction(actionId)
        } catch (_: Exception) {
            false
        }
    }

    override fun dispatchPress(x: Int, y: Int, durationMs: Int): Boolean {
        // A zero-length path is a touch that does not move (tap or hold).
        val path = Path().apply { moveTo(x.toFloat(), y.toFloat()) }
        return dispatchStroke(path, durationMs)
    }

    override fun dispatchSwipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): Boolean {
        val path = Path().apply {
            moveTo(x1.toFloat(), y1.toFloat())
            lineTo(x2.toFloat(), y2.toFloat())
        }
        return dispatchStroke(path, durationMs)
    }

    private fun dispatchStroke(path: Path, durationMs: Int): Boolean {
        return try {
            val duration = durationMs.coerceIn(1, MAX_GESTURE_DURATION_MS).toLong()
            val stroke = GestureDescription.StrokeDescription(path, 0L, duration)
            val gesture = GestureDescription.Builder().addStroke(stroke).build()
            val completed = CountDownLatch(1)
            val succeeded = AtomicBoolean(false)
            val dispatched = service.dispatchGesture(
                gesture,
                object : AccessibilityService.GestureResultCallback() {
                    override fun onCompleted(gestureDescription: GestureDescription?) {
                        succeeded.set(true)
                        completed.countDown()
                    }

                    override fun onCancelled(gestureDescription: GestureDescription?) {
                        completed.countDown()
                    }
                },
                sensorHandler,
            )
            if (!dispatched) return false
            // Await the completion callback: stroke duration plus the design's 2 s margin.
            completed.await(duration + GESTURE_TIMEOUT_MARGIN_MS, TimeUnit.MILLISECONDS) && succeeded.get()
        } catch (_: Exception) {
            false
        }
    }

    // ------------------------------------------------------------------
    // Screenshots (API 30+)
    // ------------------------------------------------------------------

    override fun grab(): BridgeGrabResult {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return BridgeGrabResult.Unavailable("screenshots require Android 11 or newer")
        }
        return try {
            grabInternal()
        } catch (error: Exception) {
            BridgeGrabResult.Unavailable(error.message ?: error.javaClass.simpleName)
        }
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun grabInternal(): BridgeGrabResult {
        val completed = CountDownLatch(1)
        val outcome = AtomicReference<BridgeGrabResult?>()
        val packageAtGrab = try {
            currentForegroundPackage()
        } catch (_: Exception) {
            null
        }
        service.takeScreenshot(
            Display.DEFAULT_DISPLAY,
            sensorExecutor,
            object : AccessibilityService.TakeScreenshotCallback {
                override fun onSuccess(screenshot: AccessibilityService.ScreenshotResult) {
                    secureWindowObserved = false
                    secureWindowPackage = null
                    val bitmap = try {
                        Bitmap.wrapHardwareBuffer(screenshot.hardwareBuffer, screenshot.colorSpace)
                            ?.copy(Bitmap.Config.ARGB_8888, false)
                    } catch (_: Exception) {
                        null
                    }
                    try {
                        screenshot.hardwareBuffer.close()
                    } catch (_: Exception) {
                        // ignore
                    }
                    outcome.set(
                        if (bitmap != null && !bitmap.isRecycled) {
                            BridgeGrabResult.Success(bitmap, bitmap.width, bitmap.height)
                        } else {
                            BridgeGrabResult.Unavailable("the screenshot bitmap could not be decoded")
                        },
                    )
                    completed.countDown()
                }

                override fun onFailure(errorCode: Int) {
                    if (errorCode == ERROR_TAKE_SCREENSHOT_SECURE) {
                        secureWindowObserved = true
                        secureWindowPackage = packageAtGrab
                    }
                    outcome.set(
                        when (errorCode) {
                            ERROR_TAKE_SCREENSHOT_SECURE -> BridgeGrabResult.SecureWindow("the current window blocks screenshots")
                            // The platform allows one takeScreenshot at a time: a request
                            // inside its interval is retried by the runtime, not failed.
                            ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT -> BridgeGrabResult.RetryLater
                            else -> BridgeGrabResult.Unavailable("screenshot failed with code $errorCode")
                        },
                    )
                    completed.countDown()
                }
            },
        )
        if (!completed.await(GRAB_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
            return BridgeGrabResult.Unavailable("the screenshot timed out")
        }
        return outcome.get() ?: BridgeGrabResult.Unavailable("no screenshot result")
    }

    override fun release(handle: Any?) {
        try {
            (handle as? Bitmap)?.recycle()
        } catch (_: Exception) {
            // ignore
        }
    }

    // ------------------------------------------------------------------
    // Small safe readers
    // ------------------------------------------------------------------

    private fun acquireRoot(info: AccessibilityWindowInfo): AccessibilityNodeInfo? = try {
        info.root
    } catch (_: Exception) {
        null
    }

    private fun readString(value: CharSequence?): String? = try {
        value?.toString()?.takeIf { it.isNotEmpty() }
    } catch (_: Exception) {
        null
    }

    private fun readBool(block: () -> Boolean): Boolean = try {
        block()
    } catch (_: Exception) {
        false
    }

    private fun readInt(block: () -> Int): Int = try {
        block()
    } catch (_: Exception) {
        0
    }

    private fun readNode(block: () -> AccessibilityNodeInfo?): AccessibilityNodeInfo? = try {
        block()
    } catch (_: Exception) {
        null
    }

    @Suppress("DEPRECATION")
    private fun recycle(node: AccessibilityNodeInfo?) {
        try {
            node?.recycle()
        } catch (_: Exception) {
            // ignore recycle failures
        }
    }

    companion object {
        /**
         * `AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW` is 6, but the
         * constant may be newer than the API 30 screenshot API, so the
         * documented value is compared directly to stay valid at every level.
         */
        private const val ERROR_TAKE_SCREENSHOT_SECURE = 6

        /** `AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT` is 3. */
        private const val ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT = 3
        private const val NODE_CAP = BridgeProtocol.PHONE_MAX_NODES
        private const val TRAVERSAL_BUDGET_MS = 500L
        private const val GESTURE_TIMEOUT_MARGIN_MS = 2_000L
        private const val MAX_GESTURE_DURATION_MS = BridgeProtocol.MAX_DURATION_MS
        private const val SCROLL_SWIPE_DURATION_MS = 300
        private const val GRAB_TIMEOUT_MS = 3_000L
    }
}

/**
 * JPEG encoder for the screenshot ladder: compresses the captured bitmap at a
 * quality, optionally scaled to at most [maxWidth]. Frame data is never stored
 * and never logged (design section 5).
 */
class AndroidJpegEncoder : BridgeJpegEncoder {
    override fun encode(
        handle: Any?,
        nativeWidth: Int,
        nativeHeight: Int,
        maxWidth: Int?,
        quality: Int,
    ): EncodedJpeg? {
        val bitmap = handle as? Bitmap ?: return null
        var scaled: Bitmap? = null
        try {
            val target = if (maxWidth != null && maxWidth in 1 until nativeWidth) {
                val height = (nativeHeight.toLong() * maxWidth / nativeWidth).toInt().coerceAtLeast(1)
                Bitmap.createScaledBitmap(bitmap, maxWidth, height, true).also { scaled = it }
            } else {
                bitmap
            }
            val stream = ByteArrayOutputStream(64 * 1024)
            if (!target.compress(Bitmap.CompressFormat.JPEG, quality, stream)) return null
            val bytes = stream.toByteArray()
            if (bytes.size < 3 || bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte() || bytes[2] != 0xFF.toByte()) {
                return null
            }
            return EncodedJpeg(bytes, target.width, target.height)
        } catch (_: Exception) {
            return null
        } finally {
            try {
                scaled?.recycle()
            } catch (_: Exception) {
                // ignore
            }
        }
    }
}