package org.clopsie.app.agentbridge

import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonInt
import org.clopsie.app.core.jsonString

/**
 * Agent Bridge v1 limits, capability strings and message models, mirrored from
 * `packages/agent-bridge/src/protocol.ts`. Wire contract: `docs/contracts/agent-bridge-v1.md`.
 *
 * Pure Kotlin only: no Android framework types, so every rule here is unit-testable on the JVM.
 */
object BridgeProtocol {
    const val VERSION = 1
    const val DEFAULT_PORT = 47924

    /** Frame kind `J` (UTF-8 JSON), the only kind in this version. */
    const val FRAME_JSON = 0x4A
    const val FRAME_HEADER_BYTES = 5
    const val MAX_FRAME_BYTES = 1024 * 1024
    const val MAX_JSON_BYTES = MAX_FRAME_BYTES

    const val DEFAULT_MAX_EVENTS = 500
    const val MAX_EVENTS_LIMIT = 5000
    const val DEFAULT_MAX_FPS = 5
    const val MAX_FPS_LIMIT = 60

    /** PC validator node limit. */
    const val MAX_NODES = 10_000

    /** Phone-side node cap: the A03 performance budget from the design. */
    const val PHONE_MAX_NODES = 2_000

    /** Accessibility tree depth cap. */
    const val MAX_DEPTH = 64

    const val MAX_SCREEN_DIMENSION = 32_768
    const val MAX_BOUNDS_VALUE = 10_000_000
    const val MAX_REF_CHARS = 64
    const val MAX_ROLE_CHARS = 128

    /** Wire label cap (PC validator). The phone caps labels at [PHONE_LABEL_CHARS]. */
    const val MAX_LABEL_CHARS = 4096
    const val PHONE_LABEL_CHARS = 512

    /** Wire text cap (PC validator). The phone caps text at [PHONE_TEXT_CHARS]. */
    const val MAX_TEXT_CHARS = 16_384
    const val PHONE_TEXT_CHARS = 1024

    const val MAX_FLAGS = 32
    const val MAX_FLAG_CHARS = 64
    const val MAX_PACKAGE_CHARS = 256

    /** v1.2 launchApp package field bound (contract: 1-255 chars). */
    const val MAX_LAUNCH_PACKAGE_CHARS = 255

    /** v1.2 openUrl field bound (contract: 1-2048 chars). */
    const val MAX_URL_CHARS = 2048

    /** v1.2 imeAction is advertised only on API 30 and later. */
    const val MIN_API_IME_ACTION = 30

    /** v1.2 notificationShade dismiss is supported only on API 31 and later. */
    const val MIN_API_DISMISS_SHADE = 31
    const val MAX_EVENT_NAME_CHARS = 128
    const val MAX_EVENT_DETAIL_BYTES = 8 * 1024
    const val MAX_ACTION_TEXT_BYTES = 16 * 1024
    const val MAX_ACTION_COORDINATE = 1_000_000
    const val MAX_DURATION_MS = 60_000
    const val MAX_ERROR_MESSAGE_CHARS = 1024
    const val MAX_ERROR_CODE_CHARS = 64
    const val MAX_NONCE_CHARS = 128
    const val MAX_ID_CHARS = 128
    const val MAX_SCREENSHOT_BYTES = 1024 * 1024
    const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

    /** Diff payload budget; a larger diff is replaced by a full snapshot. */
    const val MAX_DIFF_BYTES = 256 * 1024

    /** Snapshot coalescing: quiet window after the last dirty event. */
    const val SNAPSHOT_COALESCE_MS = 100L

    /** Snapshot coalescing: maximum wait measured from the first dirty event. */
    const val SNAPSHOT_MAX_WAIT_MS = 250L

    /** Sustained snapshot build interval (5 builds per second after a burst). */
    const val SNAPSHOT_MIN_BUILD_INTERVAL_MS = 200L

    val REF_PATTERN = Regex("^[A-Za-z0-9_.:-]{1,64}$")
    val ID_PATTERN = Regex("^[A-Za-z0-9_.:-]{1,128}$")

    /** Base v1 capabilities every peer implements. */
    val BASE_CAPABILITIES: List<String> = listOf("snapshot", "diff", "events", "screenshot", "actions")

    /** v1.1 capability strings; each one is advertised only when implemented. */
    val V1_1_CAPABILITIES: List<String> =
        listOf("scroll", "focus", "capture-id", "node-package", "snapshot-truncated", "action-error-code")

    /** v1.2 capability strings; the phone advertises the v1.2 actions it accepts. */
    val V1_2_CAPABILITIES: List<String> =
        listOf("launch-app", "open-url", "notification-shade", "ime-action")

    /** v1.1 capabilities that gate fields the PC can receive (advertised in the PC hello). */
    val V1_1_RECEIVE_CAPABILITIES: List<String> =
        listOf("capture-id", "node-package", "snapshot-truncated", "action-error-code")

    val ACTION_ERROR_CODES: List<String> =
        listOf(
            "stale_ref", "password_refused", "secure_window", "own_app_refused", "locked", "busy", "failed",
            // v1.2 action codes.
            "app_not_found", "not_launchable", "invalid_url", "no_handler", "no_ime_target", "unsupported",
            "foreground_unknown",
        )

    /** Unknown codes degrade to `failed`, matching the PC contract. */
    fun normalizeActionErrorCode(value: String): String = if (value in ACTION_ERROR_CODES) value else "failed"

    /** Phone capability a capability-gated action requires, or null for base v1 actions. */
    fun requiredCapability(action: String): String? = when (action) {
        "scroll" -> "scroll"
        "focus" -> "focus"
        "launchApp" -> "launch-app"
        "openUrl" -> "open-url"
        "notificationShade" -> "notification-shade"
        "imeAction" -> "ime-action"
        else -> null
    }

    /**
     * Platform-gated v1.2 capabilities for a device at [apiLevel]: launch-app,
     * open-url and notification-shade always; ime-action only on API 30+.
     */
    fun v12CapabilitiesForApi(apiLevel: Int): Set<String> {
        val capabilities = linkedSetOf("launch-app", "open-url", "notification-shade")
        if (apiLevel >= MIN_API_IME_ACTION) capabilities += "ime-action"
        return capabilities
    }
}

data class BridgeDevice(
    val id: String,
    val name: String,
    val platform: String,
    val version: String,
)

data class BridgeScreen(
    val width: Int,
    val height: Int,
)

/** Screen bounds in pixels. Kept independent of capture models so the protocol core stays pure. */
data class BridgeBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    val hasArea: Boolean get() = right > left && bottom > top
    val centerX: Int get() = (left + right) / 2
    val centerY: Int get() = (top + bottom) / 2

    fun toList(): List<Int> = listOf(left, top, right, bottom)

    /** Keeps the wire validator happy: coordinates bounded, right >= left, bottom >= top. */
    fun normalized(): BridgeBounds {
        val limit = BridgeProtocol.MAX_BOUNDS_VALUE
        val l = left.coerceIn(-limit, limit)
        val t = top.coerceIn(-limit, limit)
        val r = right.coerceIn(-limit, limit)
        val b = bottom.coerceIn(-limit, limit)
        return BridgeBounds(l, t, maxOf(l, r), maxOf(t, b))
    }

    companion object {
        fun fromList(values: List<Int>): BridgeBounds {
            require(values.size == 4) { "bounds need four values" }
            return BridgeBounds(values[0], values[1], values[2], values[3])
        }
    }
}

data class BridgeNode(
    val ref: String,
    val role: String,
    val flags: List<String> = emptyList(),
    val bounds: BridgeBounds,
    val label: String? = null,
    val parent: String? = null,
    val text: String? = null,
    /** Owning window package; serialized only when the peer advertised `node-package`. */
    val packageName: String? = null,
)

data class SnapshotDiff(
    val baseSeq: Long,
    val removed: List<String>,
)

sealed interface BridgeMessage {
    val type: String
}

data class HelloMessage(
    val protocol: Int,
    val device: BridgeDevice,
    val capabilities: List<String>,
) : BridgeMessage {
    override val type: String get() = "hello"
}

data class SubscribeMessage(
    val includeScreenshots: Boolean,
    val maxFps: Int,
    val maxEvents: Int,
) : BridgeMessage {
    override val type: String get() = "subscribe"
}

data class SnapshotMessage(
    val seq: Long,
    val timestamp: Long,
    val packageName: String,
    val screen: BridgeScreen,
    val nodes: List<BridgeNode>,
    val diff: SnapshotDiff? = null,
    val truncated: Boolean = false,
) : BridgeMessage {
    override val type: String get() = "snapshot"
}

data class EventMessage(
    val seq: Long,
    val timestamp: Long,
    val event: String,
    val packageName: String,
    val detail: JsonValue? = null,
) : BridgeMessage {
    override val type: String get() = "event"
}

data class ScreenshotMessage(
    val seq: Long,
    val timestamp: Long,
    val width: Int,
    val height: Int,
    val data: String,
    /** Echoes `capture.id`; serialized only when the peer advertised `capture-id`. */
    val captureId: String? = null,
) : BridgeMessage {
    override val type: String get() = "screenshot"
}

data class CaptureMessage(val id: String) : BridgeMessage {
    override val type: String get() = "capture"
}

/**
 * Wire action. For tap/longPress [x]/[y] are pixels; for swipe [x]/[x2] and
 * [y]/[y2] are the from/to pairs the wire encodes as `[from, to]`; scroll
 * requires [direction] and targets [ref] xor the ([x], [y]) anchor. v1.2:
 * launchApp requires [packageName], openUrl requires [url], notificationShade
 * requires [mode], and imeAction has no fields.
 */
data class ActionMessage(
    val id: String,
    val action: String,
    val ref: String? = null,
    val x: Int? = null,
    val y: Int? = null,
    val x2: Int? = null,
    val y2: Int? = null,
    val text: String? = null,
    val durationMs: Int? = null,
    val direction: String? = null,
    /** v1.2 launchApp target package. */
    val packageName: String? = null,
    /** v1.2 openUrl target with a lower-case scheme. */
    val url: String? = null,
    /** v1.2 notificationShade mode: open or dismiss. */
    val mode: String? = null,
) : BridgeMessage {
    override val type: String get() = "action"
}

data class ActionResultMessage(
    val id: String,
    val ok: Boolean,
    val error: String? = null,
    /** Machine-readable code; serialized only when the peer advertised `action-error-code`. */
    val code: String? = null,
    val elapsedMs: Long? = null,
) : BridgeMessage {
    override val type: String get() = "action.result"
}

data class PingMessage(val nonce: String) : BridgeMessage {
    override val type: String get() = "ping"
}

data class PongMessage(val nonce: String) : BridgeMessage {
    override val type: String get() = "pong"
}

data class ErrorMessage(val code: String, val message: String) : BridgeMessage {
    override val type: String get() = "error"
}

/**
 * Encodes messages to the contract JSON shape. [capabilities] are the
 * capabilities the *receiver* advertised: v1.1 fields are omitted unless the
 * receiver can parse them (a v1.0 PC validator rejects unknown keys).
 */
object BridgeMessageEncoder {
    fun encode(message: BridgeMessage, capabilities: Set<String> = emptySet()): JsonValue.Obj = when (message) {
        is HelloMessage -> buildJson {
            put("type", message.type)
            put("protocol", message.protocol)
            put("device", encodeDevice(message.device))
            put("capabilities", jsonArr(message.capabilities.map { jsonString(it) }))
        }
        is SubscribeMessage -> buildJson {
            put("type", message.type)
            put("includeScreenshots", message.includeScreenshots)
            put("maxFps", message.maxFps)
            put("maxEvents", message.maxEvents)
        }
        is SnapshotMessage -> buildJson {
            put("type", message.type)
            put("seq", message.seq)
            put("timestamp", message.timestamp)
            put("package", message.packageName)
            put("screen", buildJson {
                put("width", message.screen.width)
                put("height", message.screen.height)
            })
            put("nodes", jsonArr(message.nodes.map { encodeNode(it, capabilities) }))
            message.diff?.let { diff ->
                put("diff", buildJson {
                    put("baseSeq", diff.baseSeq)
                    put("removed", jsonArr(diff.removed.map { jsonString(it) }))
                })
            }
            if (message.truncated && "snapshot-truncated" in capabilities) put("truncated", true)
        }
        is EventMessage -> buildJson {
            put("type", message.type)
            put("seq", message.seq)
            put("timestamp", message.timestamp)
            put("event", message.event)
            put("package", message.packageName)
            message.detail?.let { put("detail", it) }
        }
        is ScreenshotMessage -> buildJson {
            put("type", message.type)
            put("seq", message.seq)
            put("timestamp", message.timestamp)
            put("format", "jpeg")
            put("width", message.width)
            put("height", message.height)
            put("data", message.data)
            if ("capture-id" in capabilities) message.captureId?.let { put("captureId", it) }
        }
        is CaptureMessage -> buildJson {
            put("type", message.type)
            put("id", message.id)
        }
        is ActionMessage -> encodeAction(message)
        is ActionResultMessage -> buildJson {
            put("type", message.type)
            put("id", message.id)
            put("ok", message.ok)
            message.error?.let { put("error", it) }
            if ("action-error-code" in capabilities) {
                message.code?.let { put("code", BridgeProtocol.normalizeActionErrorCode(it)) }
                message.elapsedMs?.let { put("elapsedMs", it) }
            }
        }
        is PingMessage -> buildJson {
            put("type", message.type)
            put("nonce", message.nonce)
        }
        is PongMessage -> buildJson {
            put("type", message.type)
            put("nonce", message.nonce)
        }
        is ErrorMessage -> buildJson {
            put("type", message.type)
            put("code", message.code)
            put("message", message.message)
        }
    }

    fun encodeNode(node: BridgeNode, capabilities: Set<String> = emptySet()): JsonValue.Obj = buildJson {
        put("ref", node.ref)
        put("role", node.role)
        put("flags", jsonArr(node.flags.map { jsonString(it) }))
        put("bounds", jsonArr(node.bounds.toList().map { jsonInt(it) }))
        node.label?.let { put("label", it) }
        node.parent?.let { put("parent", it) }
        node.text?.let { put("text", it) }
        if ("node-package" in capabilities) node.packageName?.let { put("package", it) }
    }

    private fun encodeDevice(device: BridgeDevice): JsonValue.Obj = buildJson {
        put("id", device.id)
        put("name", device.name)
        put("platform", device.platform)
        put("version", device.version)
    }

    private fun encodeAction(message: ActionMessage): JsonValue.Obj = buildJson {
        put("type", message.type)
        put("id", message.id)
        put("action", message.action)
        when (message.action) {
            "swipe" -> {
                put("x", jsonArr(listOf(jsonInt(required(message.x, "x")), jsonInt(required(message.x2, "x2")))))
                put("y", jsonArr(listOf(jsonInt(required(message.y, "y")), jsonInt(required(message.y2, "y2")))))
                message.durationMs?.let { put("durationMs", it) }
            }
            "type" -> {
                put("text", message.text ?: throw BridgeProtocolException("type action is missing text"))
                message.ref?.let { put("ref", it) }
            }
            "scroll" -> {
                put("direction", message.direction ?: throw BridgeProtocolException("scroll action is missing direction"))
                val ref = message.ref
                if (ref != null) {
                    put("ref", ref)
                } else {
                    val x = message.x
                    val y = message.y
                    if (x != null && y != null) {
                        put("x", x)
                        put("y", y)
                    }
                }
            }
            "focus" -> put("ref", message.ref ?: throw BridgeProtocolException("focus action is missing ref"))
            "tap", "longPress" -> {
                val ref = message.ref
                if (ref != null) {
                    put("ref", ref)
                } else {
                    val x = message.x
                    val y = message.y
                    if (x != null && y != null) {
                        put("x", x)
                        put("y", y)
                    }
                }
                if (message.action == "longPress") message.durationMs?.let { put("durationMs", it) }
            }
            "launchApp" -> put(
                "package",
                message.packageName ?: throw BridgeProtocolException("launchApp action is missing package"),
            )
            "openUrl" -> put(
                "url",
                message.url ?: throw BridgeProtocolException("openUrl action is missing url"),
            )
            "notificationShade" -> put(
                "mode",
                message.mode ?: throw BridgeProtocolException("notificationShade action is missing mode"),
            )
            "imeAction" -> Unit
            else -> Unit
        }
    }

    private fun required(value: Int?, field: String): Int =
        value ?: throw BridgeProtocolException("action is missing $field")
}
