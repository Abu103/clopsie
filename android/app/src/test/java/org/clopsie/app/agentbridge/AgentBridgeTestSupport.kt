package org.clopsie.app.agentbridge

import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.obj

/** Shared JVM fixtures for the Agent Bridge protocol-core tests. */

fun bridgeJson(text: String): JsonValue.Obj = Json.parse(text).obj("json")

fun rawNode(
    className: String = "android.widget.FrameLayout",
    packageName: String = "com.example.app",
    contentDescription: String? = null,
    hintText: String? = null,
    text: String? = null,
    bounds: BridgeBounds = BridgeBounds(0, 0, 1080, 2400),
    clickable: Boolean = false,
    longClickable: Boolean = false,
    editable: Boolean = false,
    focusable: Boolean = false,
    scrollable: Boolean = false,
    checkable: Boolean = false,
    checked: Boolean = false,
    enabled: Boolean = true,
    focused: Boolean = false,
    accessibilityFocused: Boolean = false,
    selected: Boolean = false,
    password: Boolean = false,
    visibleToUser: Boolean = true,
    children: List<RawNode> = emptyList(),
): RawNode = RawNode(
    className = className,
    packageName = packageName,
    contentDescription = contentDescription,
    hintText = hintText,
    text = text,
    bounds = bounds,
    clickable = clickable,
    longClickable = longClickable,
    editable = editable,
    focusable = focusable,
    scrollable = scrollable,
    checkable = checkable,
    checked = checked,
    enabled = enabled,
    focused = focused,
    accessibilityFocused = accessibilityFocused,
    selected = selected,
    password = password,
    visibleToUser = visibleToUser,
    children = children,
)

fun rawWindow(
    packageName: String = "com.example.app",
    root: RawNode = rawNode(packageName = packageName),
    kind: RawWindowKind = RawWindowKind.APPLICATION,
    focused: Boolean = true,
    active: Boolean = true,
): RawWindow = RawWindow(packageName, root, kind, focused, active)

fun snapshotNode(
    parentIndex: Int? = null,
    role: String = "button",
    packageName: String = "com.example.app",
    label: String? = null,
    text: String? = null,
    bounds: BridgeBounds = BridgeBounds(0, 0, 10, 10),
    flags: List<String> = listOf("enabled"),
    depth: Int = 0,
): SnapshotNode = SnapshotNode(parentIndex, depth, role, packageName, label, text, bounds, flags)

fun snapshotTree(
    vararg nodes: SnapshotNode,
    packageName: String = "com.example.app",
    screen: BridgeScreen = BridgeScreen(1080, 2400),
    truncated: Boolean = false,
): SnapshotTree = SnapshotTree(packageName, screen, nodes.toList(), truncated)

fun wireNode(
    ref: String,
    role: String = "button",
    bounds: BridgeBounds = BridgeBounds(0, 0, 10, 10),
    label: String? = null,
    text: String? = null,
    parent: String? = null,
    packageName: String? = "com.example.app",
    flags: List<String> = listOf("enabled"),
): BridgeNode = BridgeNode(ref, role, flags, bounds, label, parent, text, packageName)

fun assignedSnapshot(
    vararg nodes: BridgeNode,
    packageName: String = "com.example.app",
    screen: BridgeScreen = BridgeScreen(1080, 2400),
    truncated: Boolean = false,
): AssignedSnapshot = AssignedSnapshot(
    packageName = packageName,
    screen = screen,
    nodes = nodes.mapIndexed { index, node -> AssignedNode(node, index.toString()) },
    truncated = truncated,
)
