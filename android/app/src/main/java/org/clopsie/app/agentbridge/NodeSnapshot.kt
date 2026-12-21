package org.clopsie.app.agentbridge

import java.util.Locale
import org.clopsie.app.core.Json

/**
 * Framework-free node model, snapshot builder, wire-ref allocator and differ for the
 * Agent Bridge, following `docs/design/agent-bridge-android.md` sections 2.2 and 2.3.
 *
 * [RawNode]/[RawWindow] are the JVM-testable input (same pattern as
 * [org.clopsie.app.interactions.AccessibilitySignal]); the Android adapter that fills
 * them from `AccessibilityNodeInfo` is a later phase.
 */

/** Window kinds the snapshot rules distinguish. */
enum class RawWindowKind {
    APPLICATION,
    INPUT_METHOD,
    SYSTEM,
    ACCESSIBILITY_OVERLAY,
}

/** One accessibility node before wire mapping. All fields are plain Kotlin. */
data class RawNode(
    val className: String,
    val packageName: String,
    val contentDescription: String? = null,
    val hintText: String? = null,
    val text: String? = null,
    val bounds: BridgeBounds = BridgeBounds(0, 0, 0, 0),
    val clickable: Boolean = false,
    val longClickable: Boolean = false,
    val editable: Boolean = false,
    val focusable: Boolean = false,
    val scrollable: Boolean = false,
    val checkable: Boolean = false,
    val checked: Boolean = false,
    val enabled: Boolean = true,
    val focused: Boolean = false,
    val accessibilityFocused: Boolean = false,
    val selected: Boolean = false,
    val password: Boolean = false,
    val visibleToUser: Boolean = true,
    val children: List<RawNode> = emptyList(),
)

/** One accessibility window before wire mapping. */
data class RawWindow(
    val packageName: String,
    val root: RawNode,
    val kind: RawWindowKind = RawWindowKind.APPLICATION,
    val focused: Boolean = false,
    val active: Boolean = false,
)

data class SnapshotOptions(
    val ownPackage: String = "org.clopsie.app",
    val nodeCap: Int = BridgeProtocol.PHONE_MAX_NODES,
    val depthCap: Int = BridgeProtocol.MAX_DEPTH,
    val labelCap: Int = BridgeProtocol.PHONE_LABEL_CHARS,
    val textCap: Int = BridgeProtocol.PHONE_TEXT_CHARS,
    /** True when the keyguard is locked and secure: the snapshot is a synthetic root only. */
    val lockedSecure: Boolean = false,
)

/** One wire-ready node before refs are assigned; [parentIndex] indexes the pre-order list. */
data class SnapshotNode(
    val parentIndex: Int?,
    val depth: Int,
    val role: String,
    val packageName: String,
    val label: String?,
    val text: String?,
    val bounds: BridgeBounds,
    val flags: List<String>,
)

data class SnapshotTree(
    val packageName: String,
    val screen: BridgeScreen,
    val nodes: List<SnapshotNode>,
    /** True when the node or depth cap dropped nodes (prefix-closed). */
    val truncated: Boolean,
    /** True when only a synthetic root was emitted (own app foreground or locked secure screen). */
    val rootOnly: Boolean = false,
)

object SnapshotBuilder {
    fun build(
        windows: List<RawWindow>,
        screen: BridgeScreen,
        options: SnapshotOptions = SnapshotOptions(),
    ): SnapshotTree {
        require(options.nodeCap >= 1) { "nodeCap must be positive" }
        require(options.depthCap >= 0) { "depthCap must not be negative" }
        val application = windows.filter { it.kind == RawWindowKind.APPLICATION }
        val primary = application.firstOrNull { it.focused }
            ?: application.firstOrNull { it.active }
            ?: application.firstOrNull()
        val packageName = (primary?.packageName ?: options.ownPackage)
            .ifBlank { options.ownPackage }
            .take(BridgeProtocol.MAX_PACKAGE_CHARS)
        val included = if (primary == null) {
            emptyList()
        } else {
            application.filter {
                it.packageName == primary.packageName && it.packageName != options.ownPackage
            }
        }

        if (options.lockedSecure || included.isEmpty() || primary?.packageName == options.ownPackage) {
            return SnapshotTree(
                packageName = packageName,
                screen = screen,
                nodes = listOf(syntheticRoot(packageName, screen)),
                truncated = false,
                rootOnly = true,
            )
        }

        val nodes = ArrayList<SnapshotNode>()
        var truncated = false

        fun emit(raw: RawNode, parentIndex: Int?, depth: Int, windowPackage: String, roleOverride: String? = null) {
            if (depth > options.depthCap) {
                truncated = true
                return
            }
            if (nodes.size >= options.nodeCap) {
                truncated = true
                return
            }
            val index = nodes.size
            nodes += SnapshotNode(
                parentIndex = parentIndex,
                depth = depth,
                role = roleOverride ?: mapRole(raw.className),
                // The PC rejects an empty node package (closing the connection), so the
                // snapshot-level fallback applies here too, not only to the tree field.
                packageName = raw.packageName.ifBlank { windowPackage }.ifBlank { packageName }
                    .take(BridgeProtocol.MAX_PACKAGE_CHARS),
                label = mapLabel(raw, options),
                text = mapText(raw, options),
                bounds = raw.bounds.normalized(),
                flags = mapFlags(raw),
            )
            for (child in raw.children) {
                emit(child, index, depth + 1, windowPackage)
            }
        }

        if (included.size == 1) {
            emit(included[0].root, null, 0, included[0].packageName, roleOverride = "window")
        } else {
            nodes += syntheticRoot(packageName, screen)
            for (window in included) {
                emit(window.root, 0, 1, window.packageName, roleOverride = "window")
            }
        }
        return SnapshotTree(packageName, screen, nodes, truncated)
    }

    private fun syntheticRoot(packageName: String, screen: BridgeScreen): SnapshotNode = SnapshotNode(
        parentIndex = null,
        depth = 0,
        role = "window",
        packageName = packageName,
        label = null,
        text = null,
        bounds = BridgeBounds(0, 0, screen.width, screen.height),
        flags = listOf("enabled"),
    )

    /** Maps a node class name to the contract role string. */
    fun mapRole(className: String): String {
        val simple = className.substringAfterLast('.').substringAfterLast('$').ifEmpty { "view" }
        return when (simple) {
            "Button", "ImageButton" -> "button"
            "EditText", "AutoCompleteTextView" -> "edit"
            "TextView" -> "text"
            "ImageView" -> "image"
            "CheckBox", "Switch", "RadioButton", "ToggleButton" -> "checkbox"
            else -> simple.lowercase(Locale.ROOT).take(BridgeProtocol.MAX_ROLE_CHARS)
        }
    }

    /** Exact flag strings from the contract, in a deterministic order. */
    fun mapFlags(node: RawNode): List<String> = buildList {
        if (node.clickable) add("clickable")
        if (node.longClickable) add("long-clickable")
        if (node.editable) add("editable")
        if (node.focusable) add("focusable")
        if (node.scrollable) add("scrollable")
        if (node.checkable) add("checkable")
        if (node.checkable && node.checked) add("checked")
        if (node.enabled) add("enabled")
        if (node.focused) add("focused")
        if (node.accessibilityFocused) add("accessibilityFocused")
        if (node.selected) add("selected")
        if (node.password) add("password")
        if (!node.visibleToUser) add("invisible")
    }

    private fun mapLabel(node: RawNode, options: SnapshotOptions): String? {
        if (node.password) return null
        sanitize(node.contentDescription, options.labelCap)?.let { return it }
        if (node.editable) return sanitize(node.hintText, options.labelCap)
        return sanitize(node.text, options.labelCap)
    }

    private fun mapText(node: RawNode, options: SnapshotOptions): String? {
        if (node.password || node.editable) return null
        return sanitize(node.text, options.textCap)
    }

    /**
     * Collapses whitespace and control characters and bounds the length to at most
     * [maxChars] characters, mirroring `AccessibilityEventMapper.sanitizeLabel` with a
     * configurable cap. The result is a prefix of the collapsed text (trailing
     * whitespace trimmed), so it never exceeds the cap.
     */
    fun sanitize(raw: String?, maxChars: Int): String? {
        if (raw.isNullOrEmpty() || maxChars <= 0) return null
        val out = StringBuilder(minOf(raw.length, maxChars))
        var pendingSpace = false
        for (ch in raw) {
            if (ch.isWhitespace() || ch.code < 0x20 || ch.code == 0x7F) {
                if (out.isNotEmpty()) pendingSpace = true
            } else {
                // A pending space only fits together with the character after it.
                if (pendingSpace) {
                    if (out.length + 1 >= maxChars) break
                    out.append(' ')
                    pendingSpace = false
                }
                out.append(ch)
                if (out.length >= maxChars) break
            }
        }
        return out.toString().trim().takeIf { it.isNotEmpty() }
    }
}

/** A wire node plus the child-index path it was matched by. */
data class AssignedNode(
    val node: BridgeNode,
    val path: String,
)

data class AssignedSnapshot(
    val packageName: String,
    val screen: BridgeScreen,
    val nodes: List<AssignedNode>,
    val truncated: Boolean,
)

/** What the ref index trusts for one emitted ref. */
data class RefIndexEntry(
    val ref: String,
    val role: String,
    val packageName: String?,
    val bounds: BridgeBounds,
    val flags: List<String>,
    val label: String?,
    val text: String?,
    val path: String,
    val parentRef: String?,
    val snapshotSeq: Long,
)

/**
 * Assigns connection-scoped wire refs (`n1`, `n2`, ...) that are never reused after
 * removal. Matching mirrors the PC Eye materializer:
 * 1. same child-index path, same role;
 * 2. same structural key `(package, parent ref, role, bounds)`, preferring equal label/text.
 *
 * [commit] must be called only for snapshots actually emitted, so the index tracks the
 * last emitted tree. One allocator per connection: [reset] starts a new connection.
 */
class RefAllocator(private val maxEntries: Int = BridgeProtocol.PHONE_MAX_NODES) {
    private var nextId = 1
    private var previousByPath: Map<String, RefIndexEntry> = emptyMap()
    private var previousByStructure: Map<String, List<RefIndexEntry>> = emptyMap()
    private var index: Map<String, RefIndexEntry> = emptyMap()

    fun index(ref: String): RefIndexEntry? = index[ref]

    /** All entries of the last committed tree, for coordinate hit-testing. */
    fun entries(): Collection<RefIndexEntry> = index.values

    fun assign(tree: SnapshotTree): AssignedSnapshot {
        val used = HashSet<String>()
        val paths = ArrayList<String>(tree.nodes.size)
        val refs = ArrayList<String?>(tree.nodes.size)
        val childCounts = HashMap<Int, Int>()
        val assigned = ArrayList<AssignedNode>(tree.nodes.size)
        for ((position, node) in tree.nodes.withIndex()) {
            val parentIndex = node.parentIndex
            require(parentIndex == null || (parentIndex >= 0 && parentIndex < position)) {
                "snapshot tree parent must precede its child"
            }
            val slot = parentIndex ?: -1
            val siblingIndex = childCounts[slot] ?: 0
            childCounts[slot] = siblingIndex + 1
            val path = if (parentIndex == null) siblingIndex.toString() else paths[parentIndex] + "/" + siblingIndex
            paths += path
            val parentRef = parentIndex?.let { refs[it] }

            var chosen: RefIndexEntry? = null
            val pathCandidate = previousByPath[path]
            if (pathCandidate != null && pathCandidate.role == node.role && used.add(pathCandidate.ref)) {
                chosen = pathCandidate
            }
            if (chosen == null) {
                val key = structureKey(node.packageName, parentRef, node.role, node.bounds)
                val candidates = previousByStructure[key].orEmpty().filter { it.ref !in used }
                chosen = candidates.firstOrNull { it.label == node.label && it.text == node.text }
                    ?: candidates.firstOrNull()
                if (chosen != null) used.add(chosen.ref)
            }
            val ref = chosen?.ref ?: "n${nextId++}"
            refs += ref
            assigned += AssignedNode(
                node = BridgeNode(
                    ref = ref,
                    role = node.role,
                    flags = node.flags,
                    bounds = node.bounds,
                    label = node.label,
                    parent = parentRef,
                    text = node.text,
                    packageName = node.packageName,
                ),
                path = path,
            )
        }
        return AssignedSnapshot(tree.packageName, tree.screen, assigned, tree.truncated)
    }

    fun commit(snapshot: AssignedSnapshot, seq: Long) {
        val entries = snapshot.nodes.take(maxEntries).map { assigned ->
            RefIndexEntry(
                ref = assigned.node.ref,
                role = assigned.node.role,
                packageName = assigned.node.packageName,
                bounds = assigned.node.bounds,
                flags = assigned.node.flags,
                label = assigned.node.label,
                text = assigned.node.text,
                path = assigned.path,
                parentRef = assigned.node.parent,
                snapshotSeq = seq,
            )
        }
        index = entries.associateBy { it.ref }
        previousByPath = entries.associateBy { it.path }
        previousByStructure = entries.groupBy {
            structureKey(it.packageName, it.parentRef, it.role, it.bounds)
        }
    }

    fun reset() {
        nextId = 1
        previousByPath = emptyMap()
        previousByStructure = emptyMap()
        index = emptyMap()
    }

    private fun structureKey(packageName: String?, parentRef: String?, role: String, bounds: BridgeBounds): String =
        "${packageName.orEmpty()}\u0000${parentRef.orEmpty()}\u0000$role\u0000${bounds.left},${bounds.top},${bounds.right},${bounds.bottom}"
}

/**
 * Decides full snapshot, diff or nothing against the last emitted snapshot on the
 * connection. A diff is emitted only when the package and screen are unchanged, the
 * base is the previous snapshot seq, upserts are at most half of the new tree, and the
 * encoded diff stays under [maxDiffBytes]. An identical tree emits nothing and spends
 * no sequence number.
 */
class SnapshotDiffer(private val maxDiffBytes: Int = BridgeProtocol.MAX_DIFF_BYTES) {
    private var last: SnapshotMessage? = null
    private var lastNodes: List<BridgeNode> = emptyList()

    val lastSeq: Long? get() = last?.seq

    fun next(
        snapshot: AssignedSnapshot,
        seq: Long,
        timestamp: Long,
        capabilities: Set<String> = emptySet(),
    ): SnapshotMessage? {
        val nodes = snapshot.nodes.map { it.node }
        val previous = last
        val sameNamespace = previous != null &&
            previous.packageName == snapshot.packageName &&
            previous.screen == snapshot.screen
        if (previous != null && sameNamespace && previous.truncated == snapshot.truncated && sameTree(lastNodes, nodes)) {
            return null
        }

        val previousByRef = lastNodes.associateBy { it.ref }
        val newRefs = nodes.mapTo(HashSet<String>()) { it.ref }
        val removed = lastNodes.map { it.ref }
            .filter { it !in newRefs }
            .sortedWith(compareBy<String>({ refOrdinal(it) }, { it }))
        val upserts = nodes.filter { node ->
            val old = previousByRef[node.ref]
            old == null || !sameNode(old, node)
        }
        val reordered = previous != null && sameNamespace &&
            sameContent(lastNodes, nodes) &&
            lastNodes.map { it.ref } != nodes.map { it.ref }
        val base = previous
        if (base == null || !sameNamespace || reordered || upserts.size * 2 > nodes.size) {
            val message = SnapshotMessage(seq, timestamp, snapshot.packageName, snapshot.screen, nodes, null, snapshot.truncated)
            last = message
            lastNodes = nodes
            return message
        }

        val diff = SnapshotMessage(
            seq = seq,
            timestamp = timestamp,
            packageName = snapshot.packageName,
            screen = snapshot.screen,
            nodes = upserts,
            diff = SnapshotDiff(base.seq, removed),
            truncated = snapshot.truncated,
        )
        val encodedBytes = Json.stringify(BridgeMessageEncoder.encode(diff, capabilities)).toByteArray(Charsets.UTF_8).size
        if (encodedBytes >= maxDiffBytes) {
            val message = SnapshotMessage(seq, timestamp, snapshot.packageName, snapshot.screen, nodes, null, snapshot.truncated)
            last = message
            lastNodes = nodes
            return message
        }
        last = diff
        lastNodes = nodes
        return diff
    }

    fun reset() {
        last = null
        lastNodes = emptyList()
    }

    private fun sameTree(first: List<BridgeNode>, second: List<BridgeNode>): Boolean =
        first.size == second.size && first.indices.all { sameNode(first[it], second[it]) }

    private fun sameContent(first: List<BridgeNode>, second: List<BridgeNode>): Boolean {
        if (first.size != second.size) return false
        val byRef = first.associateBy { it.ref }
        return second.all { node -> byRef[node.ref]?.let { sameNode(it, node) } == true }
    }

    private fun sameNode(first: BridgeNode, second: BridgeNode): Boolean =
        first.ref == second.ref &&
            first.role == second.role &&
            first.label == second.label &&
            first.text == second.text &&
            first.bounds == second.bounds &&
            first.flags == second.flags &&
            first.parent == second.parent &&
            first.packageName == second.packageName

    private fun refOrdinal(ref: String): Int = ref.removePrefix("n").toIntOrNull() ?: Int.MAX_VALUE
}

/**
 * Build-time coalescing for the snapshot worker: dirty flags coalesce for
 * [coalesceWindowMs] after the last event, at most [maxWaitMs] after the first one,
 * with sustained builds at most every [minBuildIntervalMs]. While the outbound queue
 * has no room, nothing is built and dirtiness keeps coalescing (the latest state is
 * never dropped; intermediate states are expendable by design).
 */
class SnapshotCoalescer(
    private val coalesceWindowMs: Long = BridgeProtocol.SNAPSHOT_COALESCE_MS,
    private val maxWaitMs: Long = BridgeProtocol.SNAPSHOT_MAX_WAIT_MS,
    private val minBuildIntervalMs: Long = BridgeProtocol.SNAPSHOT_MIN_BUILD_INTERVAL_MS,
) {
    private var pending = false
    private var firstDirtyAt = 0L
    private var lastDirtyAt = 0L
    private var lastBuildAt: Long? = null

    val hasPending: Boolean get() = pending

    fun markDirty(nowMs: Long) {
        if (!pending) {
            pending = true
            firstDirtyAt = nowMs
        }
        lastDirtyAt = nowMs
    }

    fun shouldBuild(nowMs: Long, queueHasRoom: Boolean = true): Boolean {
        if (!pending || !queueHasRoom) return false
        if (nowMs - firstDirtyAt >= maxWaitMs) return true
        val lastBuild = lastBuildAt
        return nowMs - lastDirtyAt >= coalesceWindowMs &&
            (lastBuild == null || nowMs - lastBuild >= minBuildIntervalMs)
    }

    fun onBuilt(nowMs: Long) {
        pending = false
        firstDirtyAt = 0L
        lastDirtyAt = 0L
        lastBuildAt = nowMs
    }

    fun reset() {
        pending = false
        firstDirtyAt = 0L
        lastDirtyAt = 0L
        lastBuildAt = null
    }
}
