package org.clopsie.app.agentbridge

/**
 * Agent Bridge action resolution and execution, following
 * `docs/design/agent-bridge-android.md` section 2.4.
 *
 * Pure Kotlin with seams for the window source, so every resolution rule is
 * unit-testable on the JVM; the Android implementation of [BridgeWindowSource]
 * lives in `AccessibilityNodeSource.kt`. Refs are re-resolved at act time
 * against the last emitted tree index; there is deliberately no label-search
 * fallback (a wrong tap is worse than a stale-ref error).
 *
 * Failure codes come from the closed contract enum in
 * `docs/contracts/agent-bridge-v1.md` (see [BridgeActionCodes]); design-only
 * codes such as `not_actionable`, `out_of_bounds`, `permission_denied` and
 * `timeout` degrade to `failed` with a human-readable `error` message.
 */

/** Node actions the window source performs on a live node found by merged-tree path. */
enum class BridgeNodeOp {
    CLICK,
    LONG_CLICK,
    FOCUS,
    SET_TEXT,
    SCROLL_FORWARD,
    SCROLL_BACKWARD,
    SCROLL_LEFT,
    SCROLL_RIGHT,
}

enum class BridgeNodeOpResult {
    /** The action was performed on the live node. */
    DONE,

    /** The live node does not offer the action (the synthetic merged root counts as not offering). */
    NOT_OFFERED,

    /** The merged-tree path no longer resolves to a live node. */
    PATH_GONE,

    /** The live target turned out to be a password field. */
    PASSWORD,

    /** The action failed on the live node. */
    FAILED,
}

/** Result of locating the currently focused editable node for `type` without a ref. */
enum class BridgeFocusedTarget { NONE, EDITABLE, PASSWORD }

/** Result of the v1.2 imeAction on the focused editor's configured IME action. */
enum class BridgeImeResult { DONE, NO_TARGET, UNSUPPORTED, FAILED }

/** Framework-free outcomes of the v1.2 launchApp, openUrl, and notificationShade seam. */
enum class BridgeAppResult {
    OK,
    APP_NOT_FOUND,
    NOT_LAUNCHABLE,
    INVALID_URL,
    NO_HANDLER,
    OWN_APP_REFUSED,
    UNSUPPORTED,
    FAILED,
}

/**
 * Android seam for v1.2 platform actions. The real implementation is
 * `AndroidAppLauncher`; pure-JVM tests supply a fake.
 */
interface BridgeAppLauncher {
    fun launchApp(packageName: String): BridgeAppResult
    fun openUrl(url: String): BridgeAppResult
    fun notificationShade(mode: String): BridgeAppResult
}

enum class BridgeGlobalAction { BACK, HOME, RECENTS }

/** Tri-state foreground read: resolved to the own app, another app, or unknown. */
enum class BridgeForegroundState { OWN_APP, OTHER_APP, UNKNOWN }

/** One bounded read of the current windows for act-time re-resolution. */
sealed interface BridgeWindowRead {
    data class Ok(val windows: List<RawWindow>) : BridgeWindowRead

    /** The traversal exceeded its time budget; the caller fails the action. */
    data object TimedOut : BridgeWindowRead

    /** The sensor is degraded (interrupted, disconnected, or unavailable). */
    data object Unavailable : BridgeWindowRead
}

/**
 * The live-UI seam the action engine executes against. The Android sensor
 * re-enumerates windows, re-resolves merged-tree paths to live
 * `AccessibilityNodeInfo` nodes, and never retains a node across calls.
 */
interface BridgeWindowSource {
    fun screen(): BridgeScreen
    fun isOwnAppForeground(): Boolean

    /**
     * Tri-state foreground read for the own-app guard. Defaults preserve the
     * legacy boolean probe (true -> OWN_APP, false -> OTHER_APP) and report a
     * throwing probe as UNKNOWN; the Android sensor overrides this with the
     * focused/active window package classification.
     */
    fun foregroundState(): BridgeForegroundState = try {
        if (isOwnAppForeground()) BridgeForegroundState.OWN_APP else BridgeForegroundState.OTHER_APP
    } catch (_: Exception) {
        BridgeForegroundState.UNKNOWN
    }

    fun isKeyguardLockedSecure(): Boolean

    /** True when the current window is FLAG_SECURE: actions fail with `secure_window`. */
    fun isSecureWindow(): Boolean = false

    /** Current windows as pure copies, bounded by [budgetMs]; never blocks past the budget. */
    fun readWindows(budgetMs: Long): BridgeWindowRead

    /** Re-resolves the merged-tree [path] to a live node and performs [op]; [text] is for SET_TEXT. */
    fun performByPath(path: String, op: BridgeNodeOp, text: String? = null): BridgeNodeOpResult

    fun focusedEditableTarget(): BridgeFocusedTarget
    fun performFocusedSetText(text: String): BridgeNodeOpResult

    /** Sends the focused editable node's configured IME action (ACTION_IME_ENTER, API 30+). */
    fun performImeEnter(): BridgeImeResult

    /** Scroll from the deepest node containing the anchor, walking up to the first scrollable ancestor. */
    fun performScrollFromPoint(x: Int, y: Int, op: BridgeNodeOp): BridgeNodeOpResult

    /** Scroll from the focused node, walking up to the first scrollable ancestor. */
    fun performScrollFromFocused(op: BridgeNodeOp): BridgeNodeOpResult

    fun performGlobal(action: BridgeGlobalAction): Boolean

    /** Gesture press at a point (tap stroke or long-press hold), awaited on the sensor thread. */
    fun dispatchPress(x: Int, y: Int, durationMs: Int): Boolean

    /** Gesture stroke from (x1,y1) to (x2,y2), awaited on the sensor thread. */
    fun dispatchSwipe(x1: Int, y1: Int, x2: Int, y2: Int, durationMs: Int): Boolean
}

/** Ref-index access under the owning session's lock. [BridgeSession] implements it. */
interface BridgeRefResolver {
    fun indexEntry(ref: String): RefIndexEntry?

    /** Entries of the last emitted tree, used to hit-test coordinate actions. */
    fun indexEntries(): Collection<RefIndexEntry>

    /** Assigns refs to [tree] against the last emitted index without committing it. */
    fun assignForResolution(tree: SnapshotTree): AssignedSnapshot
}

/**
 * Foreground guard that fails closed: when the foreground window or package
 * cannot be determined, the bridge refuses to act instead of assuming a safe
 * screen. Returning true means the action fails with `own_app_refused`.
 */
object BridgeForegroundGuard {
    fun classify(ownPackage: String, foregroundPackage: String?): BridgeForegroundState = when {
        foregroundPackage.isNullOrBlank() -> BridgeForegroundState.UNKNOWN
        foregroundPackage == ownPackage -> BridgeForegroundState.OWN_APP
        else -> BridgeForegroundState.OTHER_APP
    }

    fun isOwnAppForeground(ownPackage: String, foregroundPackage: () -> String?): Boolean = try {
        classify(ownPackage, foregroundPackage()) != BridgeForegroundState.OTHER_APP
    } catch (_: Exception) {
        true
    }
}

/** Closed action.result code enum from the contract; anything else degrades to `failed`. */
object BridgeActionCodes {
    const val STALE_REF = "stale_ref"
    const val PASSWORD_REFUSED = "password_refused"
    const val SECURE_WINDOW = "secure_window"
    const val OWN_APP_REFUSED = "own_app_refused"
    const val LOCKED = "locked"
    const val BUSY = "busy"
    const val FAILED = "failed"
    const val APP_NOT_FOUND = "app_not_found"
    const val NOT_LAUNCHABLE = "not_launchable"
    const val INVALID_URL = "invalid_url"
    const val NO_HANDLER = "no_handler"
    const val NO_IME_TARGET = "no_ime_target"
    const val UNSUPPORTED = "unsupported"
    const val FOREGROUND_UNKNOWN = "foreground_unknown"
}

data class BridgeActionOutcome(
    val ok: Boolean,
    val error: String?,
    val code: String?,
) {
    companion object {
        fun ok(): BridgeActionOutcome = BridgeActionOutcome(true, null, null)

        fun fail(message: String, code: String = BridgeActionCodes.FAILED): BridgeActionOutcome =
            BridgeActionOutcome(false, message, code)
    }
}

/**
 * Resolves and executes one validated wire action serially. The runtime owns
 * the single action thread and the per-session rate limits; this engine only
 * decides. Every call returns exactly one outcome for the action id.
 */
class BridgeActionEngine(
    private val windows: BridgeWindowSource,
    private val ownPackage: String = DEFAULT_OWN_PACKAGE,
    private val resolveBudgetMs: Long = DEFAULT_RESOLVE_BUDGET_MS,
    private val maxDurationMs: Int = DEFAULT_MAX_DURATION_MS,
    /** Denylist of packages where actions are refused; the runtime passes [SENSITIVE_PACKAGES]. */
    private val sensitivePackages: Set<String> = emptySet(),
    /** v1.2 platform action seam; null in pure-JVM callers that do not exercise those actions. */
    private val appLauncher: BridgeAppLauncher? = null,
    /** launchApp foreground wait budget when the foreground window is unknown. */
    private val foregroundWaitMs: Long = DEFAULT_FOREGROUND_WAIT_MS,
    /** Poll interval while waiting for launchApp's foreground to resolve. */
    private val foregroundPollMs: Long = DEFAULT_FOREGROUND_POLL_MS,
    private val nowMs: () -> Long = { System.nanoTime() / 1_000_000L },
    private val sleepMs: (Long) -> Unit = { delayMs -> Thread.sleep(delayMs) },
) {
    fun execute(action: ActionMessage, resolver: BridgeRefResolver): BridgeActionOutcome {
        // Global protection checks come first: they answer with the specific
        // contract code instead of a stale-ref error from a root-only tree.
        if (windows.isKeyguardLockedSecure()) {
            return BridgeActionOutcome.fail("the screen is locked", BridgeActionCodes.LOCKED)
        }
        when (val foreground = readForegroundState()) {
            BridgeForegroundState.OWN_APP -> return ownAppRefused()
            BridgeForegroundState.OTHER_APP -> Unit
            BridgeForegroundState.UNKNOWN -> {
                if (action.action == "launchApp") {
                    // launchApp is the one action that waits for a focused window
                    // (for example right after force-stop + HOME), then refuses
                    // with its own code instead of claiming the own app is visible.
                    when (awaitForegroundState()) {
                        BridgeForegroundState.OWN_APP -> return ownAppRefused()
                        BridgeForegroundState.UNKNOWN -> return foregroundUnknownRefusal()
                        BridgeForegroundState.OTHER_APP -> Unit
                    }
                } else {
                    // Fail closed: an unknown foreground is not permission to act.
                    return ownAppRefused()
                }
            }
        }
        val secureWindow = try {
            windows.isSecureWindow()
        } catch (_: Exception) {
            // Fail closed: a secure-window state that cannot be read is not safe.
            true
        }
        if (secureWindow) {
            return BridgeActionOutcome.fail(
                "the current window blocks screenshots and actions",
                BridgeActionCodes.SECURE_WINDOW,
            )
        }
        if (action.action !in GLOBAL_ACTIONS) {
            sensitivePackageRefusal(resolver)?.let { return it }
        }
        action.durationMs?.let { duration ->
            if (duration > maxDurationMs) {
                // Reject rather than clamp silently (design section 2.4).
                return BridgeActionOutcome.fail("durationMs must be at most $maxDurationMs")
            }
        }
        action.text?.let { text ->
            if (text.toByteArray(Charsets.UTF_8).size > BridgeProtocol.MAX_ACTION_TEXT_BYTES) {
                return BridgeActionOutcome.fail("text exceeds ${BridgeProtocol.MAX_ACTION_TEXT_BYTES} bytes UTF-8")
            }
        }
        val screen = try {
            windows.screen()
        } catch (_: Exception) {
            return BridgeActionOutcome.fail("the window source is unavailable")
        }
        return when (action.action) {
            "tap" -> tapOrLongPress(action, resolver, screen, longPress = false)
            "longPress" -> tapOrLongPress(action, resolver, screen, longPress = true)
            "swipe" -> swipe(action, resolver, screen)
            "type" -> type(action, resolver)
            "scroll" -> scroll(action, resolver, screen)
            "focus" -> focus(action, resolver)
            "back", "home", "recents" -> global(action)
            "launchApp" -> launchApp(action)
            "openUrl" -> openUrl(action)
            "notificationShade" -> notificationShade(action)
            "imeAction" -> imeAction()
            else -> BridgeActionOutcome.fail("unsupported action \"${action.action}\"")
        }
    }

    // ------------------------------------------------------------------
    // Foreground guard
    // ------------------------------------------------------------------

    private fun ownAppRefused(): BridgeActionOutcome = BridgeActionOutcome.fail(
        "Clopsie is in the foreground; the bridge does not drive its own UI",
        BridgeActionCodes.OWN_APP_REFUSED,
    )

    private fun foregroundUnknownRefusal(): BridgeActionOutcome = BridgeActionOutcome.fail(
        "the foreground window could not be determined within $foregroundWaitMs ms; " +
            "the bridge does not act while the foreground is unknown",
        BridgeActionCodes.FOREGROUND_UNKNOWN,
    )

    private fun readForegroundState(): BridgeForegroundState = try {
        windows.foregroundState()
    } catch (_: Exception) {
        BridgeForegroundState.UNKNOWN
    }

    /**
     * launchApp only: polls the foreground up to [foregroundWaitMs] for a
     * focused window. Returns OWN_APP, OTHER_APP, or UNKNOWN at the deadline;
     * sleep failures fail closed as UNKNOWN.
     */
    private fun awaitForegroundState(): BridgeForegroundState {
        val deadline = nowMs() + foregroundWaitMs.coerceAtLeast(0L)
        while (true) {
            val remaining = deadline - nowMs()
            if (remaining <= 0) return BridgeForegroundState.UNKNOWN
            val delay = if (foregroundPollMs <= 0L) 1L else minOf(foregroundPollMs, remaining)
            try {
                sleepMs(delay)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return BridgeForegroundState.UNKNOWN
            } catch (_: Exception) {
                return BridgeForegroundState.UNKNOWN
            }
            val state = readForegroundState()
            if (state != BridgeForegroundState.UNKNOWN) return state
        }
    }

    // ------------------------------------------------------------------
    // Resolution
    // ------------------------------------------------------------------

    private class ResolvedTarget(val node: BridgeNode, val path: String)

    private sealed interface Resolution {
        data class Resolved(val target: ResolvedTarget) : Resolution
        data class Failed(val outcome: BridgeActionOutcome) : Resolution
    }

    /**
     * Act-time re-resolution: index lookup, bounded re-traversal, the same
     * matcher the ref allocator uses, then package/role verification. A ref
     * with no live match is `stale_ref`; label text is never searched.
     */
    private fun resolveRef(ref: String, resolver: BridgeRefResolver): Resolution {
        val entry = try {
            resolver.indexEntry(ref)
        } catch (_: Exception) {
            return Resolution.Failed(BridgeActionOutcome.fail("ref $ref is not in the latest snapshot; refresh with eye_state", BridgeActionCodes.STALE_REF))
        } ?: return Resolution.Failed(
            BridgeActionOutcome.fail("ref $ref is not in the latest snapshot; refresh with eye_state", BridgeActionCodes.STALE_REF),
        )
        val read = try {
            windows.readWindows(resolveBudgetMs)
        } catch (_: Exception) {
            return Resolution.Failed(BridgeActionOutcome.fail("the window source is unavailable"))
        }
        val readWindows = when (read) {
            is BridgeWindowRead.Ok -> read.windows
            is BridgeWindowRead.TimedOut -> {
                return Resolution.Failed(BridgeActionOutcome.fail("timed out re-resolving ref $ref"))
            }
            is BridgeWindowRead.Unavailable -> {
                return Resolution.Failed(BridgeActionOutcome.fail("the accessibility sensor is unavailable"))
            }
        }
        val screen = try {
            windows.screen()
        } catch (_: Exception) {
            return Resolution.Failed(BridgeActionOutcome.fail("the window source is unavailable"))
        }
        val tree = try {
            SnapshotBuilder.build(readWindows, screen, SnapshotOptions(ownPackage = ownPackage))
        } catch (_: Exception) {
            return Resolution.Failed(BridgeActionOutcome.fail("the window source is unavailable"))
        }
        val assigned = try {
            resolver.assignForResolution(tree)
        } catch (_: Exception) {
            return Resolution.Failed(BridgeActionOutcome.fail("the ref index is unavailable"))
        }
        val match = assigned.nodes.firstOrNull { it.node.ref == ref }
            ?: return Resolution.Failed(
                BridgeActionOutcome.fail("ref $ref is stale; refresh with eye_state", BridgeActionCodes.STALE_REF),
            )
        val node = match.node
        if (entry.packageName != null && node.packageName != null && entry.packageName != node.packageName) {
            return Resolution.Failed(
                BridgeActionOutcome.fail("ref $ref changed package since the last snapshot", BridgeActionCodes.STALE_REF),
            )
        }
        if (entry.role != node.role) {
            return Resolution.Failed(
                BridgeActionOutcome.fail("ref $ref changed role since the last snapshot", BridgeActionCodes.STALE_REF),
            )
        }
        if (entry.label != node.label || entry.text != node.text) {
            return Resolution.Failed(
                BridgeActionOutcome.fail("ref $ref changed label or text since the last snapshot", BridgeActionCodes.STALE_REF),
            )
        }
        if ("password" in node.flags) {
            return Resolution.Failed(
                BridgeActionOutcome.fail("refusing to act on a password field", BridgeActionCodes.PASSWORD_REFUSED),
            )
        }
        if (node.packageName != null && node.packageName in sensitivePackages) {
            return Resolution.Failed(
                BridgeActionOutcome.fail("package ${node.packageName} is on the sensitive-package denylist"),
            )
        }
        return Resolution.Resolved(ResolvedTarget(node, match.path))
    }

    /** Fails when the last tree belongs to an opted-in sensitive package. */
    private fun sensitivePackageRefusal(resolver: BridgeRefResolver): BridgeActionOutcome? {
        if (sensitivePackages.isEmpty()) return null
        val entries = readIndex(resolver) ?: return BridgeActionOutcome.fail("the ref index is unavailable")
        val denied = entries.firstOrNull { it.packageName != null && it.packageName in sensitivePackages }?.packageName
        return denied?.let {
            BridgeActionOutcome.fail("package $it is on the sensitive-package denylist")
        }
    }

    private fun readIndex(resolver: BridgeRefResolver): List<RefIndexEntry>? = try {
        resolver.indexEntries().toList()
    } catch (_: Exception) {
        null
    }

    /** Half-open screen-bounds containment, matching the live hit test. */
    private fun containsPoint(bounds: BridgeBounds, x: Int, y: Int): Boolean =
        bounds.hasArea && x >= bounds.left && x < bounds.right && y >= bounds.top && y < bounds.bottom

    /**
     * Coordinate actions must not land inside any password field in the last
     * emitted tree, including a descendant point of a password container.
     */
    private fun passwordHitRefusal(
        x: Int,
        y: Int,
        entries: Collection<RefIndexEntry>,
    ): BridgeActionOutcome? {
        val onPassword = entries.any { entry ->
            "password" in entry.flags && containsPoint(entry.bounds, x, y)
        }
        return if (onPassword) {
            BridgeActionOutcome.fail("refusing to act on a password field", BridgeActionCodes.PASSWORD_REFUSED)
        } else {
            null
        }
    }

    /** Design step 3: positive-area bounds with a centre inside the screen, or an actionable node. */
    private fun boundsAcceptable(node: BridgeNode, screen: BridgeScreen): Boolean {
        if (node.bounds.hasArea &&
            node.bounds.centerX in 0 until screen.width &&
            node.bounds.centerY in 0 until screen.height
        ) {
            return true
        }
        return node.flags.any { it in ACTIONABLE_FLAGS }
    }

    // ------------------------------------------------------------------
    // Execution per action (design section 2.4 table)
    // ------------------------------------------------------------------

    private fun tapOrLongPress(
        action: ActionMessage,
        resolver: BridgeRefResolver,
        screen: BridgeScreen,
        longPress: Boolean,
    ): BridgeActionOutcome {
        val duration = if (longPress) action.durationMs ?: DEFAULT_LONG_PRESS_MS else TAP_STROKE_MS
        val ref = action.ref
        if (ref != null) {
            return when (val resolution = resolveRef(ref, resolver)) {
                is Resolution.Failed -> resolution.outcome
                is Resolution.Resolved -> {
                    val node = resolution.target.node
                    if (!boundsAcceptable(node, screen)) {
                        return BridgeActionOutcome.fail("target bounds are outside the screen")
                    }
                    val op = if (longPress) BridgeNodeOp.LONG_CLICK else BridgeNodeOp.CLICK
                    when (windows.performByPath(resolution.target.path, op)) {
                        BridgeNodeOpResult.DONE -> BridgeActionOutcome.ok()
                        BridgeNodeOpResult.PATH_GONE -> BridgeActionOutcome.fail(
                            "ref $ref is stale; refresh with eye_state", BridgeActionCodes.STALE_REF,
                        )
                        BridgeNodeOpResult.PASSWORD -> BridgeActionOutcome.fail(
                            "refusing to act on a password field", BridgeActionCodes.PASSWORD_REFUSED,
                        )
                        BridgeNodeOpResult.NOT_OFFERED -> gestureFallback(node, screen, duration)
                        BridgeNodeOpResult.FAILED -> BridgeActionOutcome.fail("the target node refused the action")
                    }
                }
            }
        }
        val x = action.x
        val y = action.y
        if (x == null || y == null) {
            return BridgeActionOutcome.fail("the action requires ref or both x and y")
        }
        if (x !in 0 until screen.width || y !in 0 until screen.height) {
            return BridgeActionOutcome.fail("coordinates are outside the screen")
        }
        val entries = readIndex(resolver) ?: return BridgeActionOutcome.fail("the ref index is unavailable")
        passwordHitRefusal(x, y, entries)?.let { return it }
        return if (windows.dispatchPress(x, y, duration)) {
            BridgeActionOutcome.ok()
        } else {
            BridgeActionOutcome.fail("the gesture was not completed")
        }
    }

    /** The node action was not offered: fall back to the gesture at the live centre. */
    private fun gestureFallback(node: BridgeNode, screen: BridgeScreen, durationMs: Int): BridgeActionOutcome {
        if (!node.bounds.hasArea) {
            return BridgeActionOutcome.fail("the target has no bounds and does not offer the action")
        }
        val x = node.bounds.centerX
        val y = node.bounds.centerY
        if (x !in 0 until screen.width || y !in 0 until screen.height) {
            return BridgeActionOutcome.fail("target bounds are outside the screen")
        }
        return if (windows.dispatchPress(x, y, durationMs)) {
            BridgeActionOutcome.ok()
        } else {
            BridgeActionOutcome.fail("the gesture was not completed")
        }
    }

    private fun swipe(action: ActionMessage, resolver: BridgeRefResolver, screen: BridgeScreen): BridgeActionOutcome {
        val x1 = action.x
        val x2 = action.x2
        val y1 = action.y
        val y2 = action.y2
        if (x1 == null || x2 == null || y1 == null || y2 == null) {
            return BridgeActionOutcome.fail("swipe is missing coordinates")
        }
        // Coordinates are re-validated inside the current screen on the phone,
        // not only on the PC (design section 2.4).
        if (x1 !in 0 until screen.width || x2 !in 0 until screen.width ||
            y1 !in 0 until screen.height || y2 !in 0 until screen.height
        ) {
            return BridgeActionOutcome.fail("swipe coordinates are outside the screen")
        }
        val entries = readIndex(resolver) ?: return BridgeActionOutcome.fail("the ref index is unavailable")
        passwordHitRefusal(x1, y1, entries)?.let { return it }
        passwordHitRefusal(x2, y2, entries)?.let { return it }
        val duration = action.durationMs ?: DEFAULT_SWIPE_MS
        return if (windows.dispatchSwipe(x1, y1, x2, y2, duration)) {
            BridgeActionOutcome.ok()
        } else {
            BridgeActionOutcome.fail("the gesture was not completed")
        }
    }

    private fun type(action: ActionMessage, resolver: BridgeRefResolver): BridgeActionOutcome {
        val text = action.text ?: return BridgeActionOutcome.fail("the type action is missing text")
        val ref = action.ref
        if (ref != null) {
            return when (val resolution = resolveRef(ref, resolver)) {
                is Resolution.Failed -> resolution.outcome
                is Resolution.Resolved -> {
                    val node = resolution.target.node
                    if ("password" in node.flags) {
                        return BridgeActionOutcome.fail("refusing to type into a password field", BridgeActionCodes.PASSWORD_REFUSED)
                    }
                    if ("editable" !in node.flags) {
                        return BridgeActionOutcome.fail("the target node is not editable")
                    }
                    when (windows.performByPath(resolution.target.path, BridgeNodeOp.SET_TEXT, text)) {
                        BridgeNodeOpResult.DONE -> BridgeActionOutcome.ok()
                        BridgeNodeOpResult.PASSWORD -> BridgeActionOutcome.fail(
                            "refusing to type into a password field", BridgeActionCodes.PASSWORD_REFUSED,
                        )
                        BridgeNodeOpResult.PATH_GONE -> BridgeActionOutcome.fail(
                            "ref $ref is stale; refresh with eye_state", BridgeActionCodes.STALE_REF,
                        )
                        BridgeNodeOpResult.NOT_OFFERED -> BridgeActionOutcome.fail("the target node does not accept text")
                        BridgeNodeOpResult.FAILED -> BridgeActionOutcome.fail("text could not be set on the target node")
                    }
                }
            }
        }
        // Without a ref the target is the currently focused editable node.
        return when (windows.focusedEditableTarget()) {
            BridgeFocusedTarget.NONE -> BridgeActionOutcome.fail("no focused editable field")
            BridgeFocusedTarget.PASSWORD -> BridgeActionOutcome.fail(
                "refusing to type into a password field", BridgeActionCodes.PASSWORD_REFUSED,
            )
            BridgeFocusedTarget.EDITABLE -> when (windows.performFocusedSetText(text)) {
                BridgeNodeOpResult.DONE -> BridgeActionOutcome.ok()
                BridgeNodeOpResult.PASSWORD -> BridgeActionOutcome.fail(
                    "refusing to type into a password field", BridgeActionCodes.PASSWORD_REFUSED,
                )
                BridgeNodeOpResult.NOT_OFFERED -> BridgeActionOutcome.fail("the focused field does not accept text")
                BridgeNodeOpResult.FAILED -> BridgeActionOutcome.fail("text could not be set on the focused field")
                else -> BridgeActionOutcome.fail("text could not be set on the focused field")
            }
        }
    }

    private fun scroll(action: ActionMessage, resolver: BridgeRefResolver, screen: BridgeScreen): BridgeActionOutcome {
        val op = when (action.direction) {
            "forward" -> BridgeNodeOp.SCROLL_FORWARD
            "backward" -> BridgeNodeOp.SCROLL_BACKWARD
            "left" -> BridgeNodeOp.SCROLL_LEFT
            "right" -> BridgeNodeOp.SCROLL_RIGHT
            else -> return BridgeActionOutcome.fail("scroll direction must be forward, backward, left, or right")
        }
        val ref = action.ref
        val x = action.x
        val y = action.y
        if (ref != null) {
            return when (val resolution = resolveRef(ref, resolver)) {
                is Resolution.Failed -> resolution.outcome
                is Resolution.Resolved -> {
                    if (!boundsAcceptable(resolution.target.node, screen)) {
                        return BridgeActionOutcome.fail("target bounds are outside the screen")
                    }
                    mapScrollResult(
                        windows.performByPath(resolution.target.path, op),
                        "no scrollable ancestor for direction ${action.direction}",
                    )
                }
            }
        }
        if (x != null && y != null) {
            if (x !in 0 until screen.width || y !in 0 until screen.height) {
                return BridgeActionOutcome.fail("the scroll anchor is outside the screen")
            }
            return mapScrollResult(
                windows.performScrollFromPoint(x, y, op),
                "no scrollable node at the anchor for direction ${action.direction}",
            )
        }
        // No ref and no anchor: fall back to the focused scrollable node. No swipe
        // fallback anywhere, by design: deterministic beats clever.
        return mapScrollResult(
            windows.performScrollFromFocused(op),
            "no focused scrollable node for direction ${action.direction}",
        )
    }

    private fun mapScrollResult(result: BridgeNodeOpResult, notScrollable: String): BridgeActionOutcome = when (result) {
        BridgeNodeOpResult.DONE -> BridgeActionOutcome.ok()
        BridgeNodeOpResult.PATH_GONE -> BridgeActionOutcome.fail("the target is stale; refresh with eye_state", BridgeActionCodes.STALE_REF)
        BridgeNodeOpResult.PASSWORD -> BridgeActionOutcome.fail(
            "refusing to scroll from a password field", BridgeActionCodes.PASSWORD_REFUSED,
        )
        BridgeNodeOpResult.NOT_OFFERED -> BridgeActionOutcome.fail(notScrollable)
        BridgeNodeOpResult.FAILED -> BridgeActionOutcome.fail("the scroll action failed")
    }

    private fun focus(action: ActionMessage, resolver: BridgeRefResolver): BridgeActionOutcome {
        val ref = action.ref ?: return BridgeActionOutcome.fail("the focus action requires ref")
        return when (val resolution = resolveRef(ref, resolver)) {
            is Resolution.Failed -> resolution.outcome
            is Resolution.Resolved -> {
                if (!boundsAcceptable(resolution.target.node, windows.screen())) {
                    return BridgeActionOutcome.fail("target bounds are outside the screen")
                }
                when (windows.performByPath(resolution.target.path, BridgeNodeOp.FOCUS)) {
                    BridgeNodeOpResult.DONE -> BridgeActionOutcome.ok()
                    BridgeNodeOpResult.PATH_GONE -> BridgeActionOutcome.fail(
                        "ref $ref is stale; refresh with eye_state", BridgeActionCodes.STALE_REF,
                    )
                    BridgeNodeOpResult.NOT_OFFERED -> BridgeActionOutcome.fail("the target node does not offer focus")
                    BridgeNodeOpResult.PASSWORD -> BridgeActionOutcome.fail(
                        "refusing to focus a password field", BridgeActionCodes.PASSWORD_REFUSED,
                    )
                    BridgeNodeOpResult.FAILED -> BridgeActionOutcome.fail("focus failed on the target node")
                }
            }
        }
    }

    private fun global(action: ActionMessage): BridgeActionOutcome {
        val globalAction = when (action.action) {
            "back" -> BridgeGlobalAction.BACK
            "home" -> BridgeGlobalAction.HOME
            "recents" -> BridgeGlobalAction.RECENTS
            else -> return BridgeActionOutcome.fail("unsupported action \"${action.action}\"")
        }
        return if (windows.performGlobal(globalAction)) {
            BridgeActionOutcome.ok()
        } else {
            BridgeActionOutcome.fail("global action ${action.action} failed")
        }
    }

    // ------------------------------------------------------------------
    // v1.2 actions (design section 3)
    // ------------------------------------------------------------------

    private fun launchApp(action: ActionMessage): BridgeActionOutcome {
        val packageName = action.packageName
            ?: return BridgeActionOutcome.fail("launchApp requires package")
        if (!BridgeLaunchPolicy.isValidPackageName(packageName)) {
            return BridgeActionOutcome.fail("launchApp package must be a dotted Android package name")
        }
        if (packageName == ownPackage) {
            return BridgeActionOutcome.fail(
                "Clopsie is the target package; the bridge never launches its own app",
                BridgeActionCodes.OWN_APP_REFUSED,
            )
        }
        val launcher = appLauncher
            ?: return BridgeActionOutcome.fail("the app launcher is unavailable")
        return mapLaunchResult(
            launcher.launchApp(packageName),
            unsupportedMessage = "launching an app requires a newer Android version",
        )
    }

    private fun openUrl(action: ActionMessage): BridgeActionOutcome {
        val rawUrl = action.url ?: return BridgeActionOutcome.fail("openUrl requires url")
        val canonicalUrl = BridgeLaunchPolicy.validateUrl(rawUrl)
            ?: return BridgeActionOutcome.fail(
                "url must be an absolute http or https URL with a host and no credentials, " +
                    "whitespace, control characters, or backslash",
                BridgeActionCodes.INVALID_URL,
            )
        val launcher = appLauncher
            ?: return BridgeActionOutcome.fail("the app launcher is unavailable")
        return mapLaunchResult(
            launcher.openUrl(canonicalUrl),
            unsupportedMessage = "opening a URL requires a newer Android version",
        )
    }

    private fun notificationShade(action: ActionMessage): BridgeActionOutcome {
        val mode = action.mode ?: return BridgeActionOutcome.fail("notificationShade requires mode")
        if (!BridgeLaunchPolicy.isValidShadeMode(mode)) {
            return BridgeActionOutcome.fail("notificationShade mode must be open or dismiss")
        }
        val launcher = appLauncher
            ?: return BridgeActionOutcome.fail("the app launcher is unavailable")
        return mapLaunchResult(
            launcher.notificationShade(mode),
            unsupportedMessage = "dismissing the notification shade requires Android 12 or newer",
        )
    }

    private fun imeAction(): BridgeActionOutcome {
        val result = try {
            windows.performImeEnter()
        } catch (_: Exception) {
            BridgeImeResult.FAILED
        }
        return when (result) {
            BridgeImeResult.DONE -> BridgeActionOutcome.ok()
            BridgeImeResult.NO_TARGET -> BridgeActionOutcome.fail(
                "no focused editable field",
                BridgeActionCodes.NO_IME_TARGET,
            )
            BridgeImeResult.UNSUPPORTED -> BridgeActionOutcome.fail(
                "imeAction requires Android 11 or newer",
                BridgeActionCodes.UNSUPPORTED,
            )
            BridgeImeResult.FAILED -> BridgeActionOutcome.fail("the IME action failed")
        }
    }

    private fun mapLaunchResult(result: BridgeAppResult, unsupportedMessage: String): BridgeActionOutcome = when (result) {
        BridgeAppResult.OK -> BridgeActionOutcome.ok()
        BridgeAppResult.APP_NOT_FOUND -> BridgeActionOutcome.fail(
            "the target package is not installed or not visible to Clopsie",
            BridgeActionCodes.APP_NOT_FOUND,
        )
        BridgeAppResult.NOT_LAUNCHABLE -> BridgeActionOutcome.fail(
            "the target package has no launchable MAIN/LAUNCHER activity",
            BridgeActionCodes.NOT_LAUNCHABLE,
        )
        BridgeAppResult.INVALID_URL -> BridgeActionOutcome.fail(
            "the platform URI parser rejected the URL",
            BridgeActionCodes.INVALID_URL,
        )
        BridgeAppResult.NO_HANDLER -> BridgeActionOutcome.fail(
            "no app can open the URL",
            BridgeActionCodes.NO_HANDLER,
        )
        BridgeAppResult.OWN_APP_REFUSED -> BridgeActionOutcome.fail(
            "Clopsie is the resolved target; the bridge refuses its own app",
            BridgeActionCodes.OWN_APP_REFUSED,
        )
        BridgeAppResult.UNSUPPORTED -> BridgeActionOutcome.fail(unsupportedMessage, BridgeActionCodes.UNSUPPORTED)
        BridgeAppResult.FAILED -> BridgeActionOutcome.fail("the platform action failed")
    }

    companion object {
        const val DEFAULT_OWN_PACKAGE = "org.clopsie.app"
        const val DEFAULT_RESOLVE_BUDGET_MS = 250L
        const val DEFAULT_MAX_DURATION_MS = 10_000
        const val TAP_STROKE_MS = 100
        const val DEFAULT_LONG_PRESS_MS = 500
        const val DEFAULT_SWIPE_MS = 300
        const val DEFAULT_FOREGROUND_WAIT_MS = 2_000L
        const val DEFAULT_FOREGROUND_POLL_MS = 50L

        /**
         * Packages where an action is refused when passed as `sensitivePackages`:
         * Settings (uninstall), package installer, and permission controller.
         * Mirrors the PC-side default denylist; [BridgeRuntime] passes this set.
         */
        val SENSITIVE_PACKAGES: Set<String> = setOf(
            "com.android.packageinstaller",
            "com.google.android.packageinstaller",
            "com.android.permissioncontroller",
            "com.google.android.permissioncontroller",
            "com.android.settings",
        )
        private val GLOBAL_ACTIONS = setOf("back", "home", "recents")
        private val ACTIONABLE_FLAGS = setOf(
            "clickable", "long-clickable", "editable", "focusable", "scrollable", "checkable",
        )
    }
}