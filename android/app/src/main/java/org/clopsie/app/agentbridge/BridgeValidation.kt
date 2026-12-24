package org.clopsie.app.agentbridge

import java.util.Base64
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.asLong

/**
 * Strict inbound validators with the same allow-lists as
 * `packages/agent-bridge/src/validation.ts`. Every violation is a
 * [BridgeProtocolException]; the session treats it as fatal.
 *
 * [capabilities] are the negotiated capabilities the *sender* may use: the
 * phone passes what it advertised when validating PC messages (scroll/focus
 * actions), and what the PC advertised when checking phone-bound fields.
 */
object BridgeValidation {
    private val PLATFORMS = setOf("android", "windows", "linux", "macos", "unknown")
    private val ACTION_NAMES =
        setOf(
            "tap", "longPress", "swipe", "type", "scroll", "focus", "back", "home", "recents",
            "launchApp", "openUrl", "notificationShade", "imeAction",
        )
    private val SCROLL_DIRECTIONS = setOf("forward", "backward", "left", "right")
    private val BASE64_PATTERN = Regex("^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$")
    private const val MAX_SCREENSHOT_BASE64_CHARS = ((BridgeProtocol.MAX_SCREENSHOT_BYTES + 2) / 3) * 4

    fun validate(
        message: JsonValue.Obj,
        capabilities: Set<String> = BridgeProtocol.BASE_CAPABILITIES.toSet(),
    ): BridgeMessage {
        val type = message.stringField("type", 64)
        return when (type) {
            "hello" -> validateHello(message)
            "subscribe" -> validateSubscribe(message)
            "snapshot" -> validateSnapshot(message, capabilities)
            "event" -> validateEvent(message)
            "screenshot" -> validateScreenshot(message, capabilities)
            "capture" -> validateCapture(message)
            "action" -> validateAction(message, capabilities)
            "action.result" -> validateActionResult(message, capabilities)
            "ping" -> {
                message.rejectUnknownKeys(setOf("type", "nonce"), "ping")
                PingMessage(message.nonceField())
            }
            "pong" -> {
                message.rejectUnknownKeys(setOf("type", "nonce"), "pong")
                PongMessage(message.nonceField())
            }
            "error" -> validateError(message)
            else -> fail("unknown message type \"$type\"")
        }
    }

    fun requireRef(value: JsonValue?, field: String = "ref"): String {
        val text = (value as? JsonValue.Str)?.value
            ?: fail("$field must match ${BridgeProtocol.REF_PATTERN.pattern}")
        if (text.length > BridgeProtocol.MAX_REF_CHARS || !BridgeProtocol.REF_PATTERN.matches(text)) {
            fail("$field must match ${BridgeProtocol.REF_PATTERN.pattern}")
        }
        return text
    }

    /** Validates that nodes form a single acyclic tree by parent refs. */
    fun validateNodeTree(nodes: Iterable<BridgeNode>): Map<String, BridgeNode> {
        val map = LinkedHashMap<String, BridgeNode>()
        for (node in nodes) {
            if (map.put(node.ref, node) != null) fail("duplicate node ref \"${node.ref}\"")
        }
        for (node in map.values) {
            val parent = node.parent ?: continue
            if (!map.containsKey(parent)) fail("node \"${node.ref}\" references missing parent \"$parent\"")
        }
        val visiting = HashSet<String>()
        val done = HashSet<String>()
        for (node in map.values) {
            if (node.ref in done) continue
            var current: BridgeNode? = node
            while (current != null) {
                if (current.ref in done) break
                if (!visiting.add(current.ref)) fail("node parent cycle at \"${current.ref}\"")
                current = current.parent?.let { map[it] }
            }
            done += visiting
            visiting.clear()
        }
        return map
    }

    private fun validateHello(obj: JsonValue.Obj): HelloMessage {
        obj.rejectUnknownKeys(setOf("type", "protocol", "device", "capabilities"), "hello")
        val protocol = obj.longField("protocol")
        if (protocol != BridgeProtocol.VERSION.toLong()) fail("unsupported protocol version: $protocol")
        val device = validateDevice(obj.fields["device"])
        val capabilitiesValue = obj.fields["capabilities"] ?: fail("capabilities is required")
        val array = capabilitiesValue as? JsonValue.Arr ?: fail("capabilities must be an array of up to 64 strings")
        if (array.items.size > 64) fail("capabilities must be an array of up to 64 strings")
        val capabilities = array.items.mapIndexed { index, value ->
            val text = (value as? JsonValue.Str)?.value ?: fail("capabilities[$index] must be a string")
            if (text.isEmpty() || text.length > 128) fail("capabilities must contain non-empty strings up to 128 chars")
            text
        }
        return HelloMessage(protocol.toInt(), device, capabilities)
    }

    private fun validateDevice(value: JsonValue?): BridgeDevice {
        val obj = value as? JsonValue.Obj ?: fail("device must be an object")
        obj.rejectUnknownKeys(setOf("id", "name", "platform", "version"), "device")
        val id = obj.stringField("id", 128)
        val name = obj.stringField("name", 256)
        val platform = obj.stringField("platform", 32)
        if (platform !in PLATFORMS) fail("device.platform is not a known platform")
        val version = obj.stringField("version", 128, allowEmpty = true)
        return BridgeDevice(id, name, platform, version)
    }

    private fun validateSubscribe(obj: JsonValue.Obj): SubscribeMessage {
        obj.rejectUnknownKeys(setOf("type", "includeScreenshots", "maxFps", "maxEvents"), "subscribe")
        val includeScreenshots = (obj.fields["includeScreenshots"] as? JsonValue.Bool)?.value
            ?: fail("includeScreenshots must be a boolean")
        val maxFps = obj.nonNegativeSafeInt("maxFps")
        if (maxFps < 1 || maxFps > BridgeProtocol.MAX_FPS_LIMIT) {
            fail("maxFps must be an integer between 1 and ${BridgeProtocol.MAX_FPS_LIMIT}")
        }
        val maxEvents = obj.nonNegativeSafeInt("maxEvents")
        if (maxEvents < 1 || maxEvents > BridgeProtocol.MAX_EVENTS_LIMIT) {
            fail("maxEvents must be an integer between 1 and ${BridgeProtocol.MAX_EVENTS_LIMIT}")
        }
        return SubscribeMessage(includeScreenshots, maxFps.toInt(), maxEvents.toInt())
    }

    private fun validateSnapshot(obj: JsonValue.Obj, capabilities: Set<String>): SnapshotMessage {
        val allowed = mutableSetOf("type", "seq", "timestamp", "package", "screen", "nodes", "diff")
        if ("snapshot-truncated" in capabilities) allowed += "truncated"
        obj.rejectUnknownKeys(allowed, "snapshot")
        val seq = obj.nonNegativeSafeInt("seq")
        val timestamp = obj.timestampField()
        val packageName = obj.stringField("package", BridgeProtocol.MAX_PACKAGE_CHARS)
        val screen = validateScreen(obj.fields["screen"])
        val nodesValue = obj.fields["nodes"] ?: fail("nodes is required")
        val nodesArray = nodesValue as? JsonValue.Arr ?: fail("nodes must be an array")
        if (nodesArray.items.size > BridgeProtocol.MAX_NODES) {
            fail("nodes exceeds limit ${BridgeProtocol.MAX_NODES}")
        }
        val nodes = ArrayList<BridgeNode>(nodesArray.items.size)
        val seen = HashSet<String>()
        nodesArray.items.forEachIndexed { index, nodeValue ->
            val node = validateNode(nodeValue, "nodes[$index]", capabilities)
            if (!seen.add(node.ref)) fail("duplicate node ref \"${node.ref}\"")
            nodes += node
        }
        val diff = obj.fields["diff"]?.let { validateDiff(it) }
        if (diff == null) validateNodeTree(nodes)
        var truncated = false
        if ("snapshot-truncated" in capabilities && obj.fields.containsKey("truncated")) {
            truncated = (obj.fields["truncated"] as? JsonValue.Bool)?.value ?: fail("truncated must be a boolean")
        }
        return SnapshotMessage(seq, timestamp, packageName, screen, nodes, diff, truncated)
    }

    private fun validateScreen(value: JsonValue?): BridgeScreen {
        val obj = value as? JsonValue.Obj ?: fail("screen must be an object")
        obj.rejectUnknownKeys(setOf("width", "height"), "screen")
        return BridgeScreen(obj.dimensionField("width"), obj.dimensionField("height"))
    }

    private fun validateDiff(value: JsonValue): SnapshotDiff {
        val obj = value as? JsonValue.Obj ?: fail("diff must be an object")
        obj.rejectUnknownKeys(setOf("baseSeq", "removed"), "snapshot.diff")
        val baseSeq = obj.nonNegativeSafeInt("baseSeq")
        val removedValue = obj.fields["removed"] ?: fail("diff.removed is required")
        val removedArray = removedValue as? JsonValue.Arr ?: fail("diff.removed must be an array of refs")
        if (removedArray.items.size > BridgeProtocol.MAX_NODES) fail("diff.removed exceeds node limit")
        val removed = ArrayList<String>()
        val seen = HashSet<String>()
        for ((index, item) in removedArray.items.withIndex()) {
            val ref = requireRef(item, "diff.removed[$index]")
            if (seen.add(ref)) removed += ref
        }
        return SnapshotDiff(baseSeq, removed)
    }

    private fun validateNode(value: JsonValue, context: String, capabilities: Set<String>): BridgeNode {
        val obj = value as? JsonValue.Obj ?: fail("$context must be an object")
        val allowed = mutableSetOf("ref", "role", "label", "flags", "bounds", "parent", "text")
        if ("node-package" in capabilities) allowed += "package"
        obj.rejectUnknownKeys(allowed, context)
        val ref = requireRef(obj.fields["ref"], "$context.ref")
        val role = obj.stringField("role", BridgeProtocol.MAX_ROLE_CHARS)
        val flags = obj.fields["flags"]?.let { flagsValue ->
            val array = flagsValue as? JsonValue.Arr ?: fail("$context.flags must be an array of strings")
            if (array.items.size > BridgeProtocol.MAX_FLAGS) fail("$context.flags has too many entries")
            array.items.mapIndexed { index, flagValue ->
                val flag = (flagValue as? JsonValue.Str)?.value
                    ?: fail("$context.flags[$index] must be a string")
                if (flag.isEmpty() || flag.length > BridgeProtocol.MAX_FLAG_CHARS) {
                    fail("$context.flags must contain non-empty strings up to ${BridgeProtocol.MAX_FLAG_CHARS} chars")
                }
                flag
            }
        } ?: emptyList()
        val label = obj.fields["label"]?.let { labelValue ->
            val text = (labelValue as? JsonValue.Str)?.value ?: fail("$context.label must be a string")
            if (text.length > BridgeProtocol.MAX_LABEL_CHARS) fail("$context.label is too long")
            text
        }
        val text = obj.fields["text"]?.let { textValue ->
            val value = (textValue as? JsonValue.Str)?.value ?: fail("$context.text must be a string")
            if (value.length > BridgeProtocol.MAX_TEXT_CHARS) fail("$context.text is too long")
            value
        }
        val bounds = validateBounds(obj.fields["bounds"], context)
        val parent = obj.fields["parent"]?.takeUnless { it is JsonValue.Null }?.let {
            val parentRef = requireRef(it, "$context.parent")
            if (parentRef == ref) fail("$context.parent must not reference itself")
            parentRef
        }
        val packageName = if ("node-package" in capabilities) {
            obj.fields["package"]?.let { packageValue ->
                val value = (packageValue as? JsonValue.Str)?.value ?: fail("$context.package must be a string")
                if (value.isEmpty() || value.length > BridgeProtocol.MAX_PACKAGE_CHARS) {
                    fail("$context.package must be 1-${BridgeProtocol.MAX_PACKAGE_CHARS} chars")
                }
                value
            }
        } else {
            null
        }
        return BridgeNode(ref, role, flags, bounds, label, parent, text, packageName)
    }

    private fun validateBounds(value: JsonValue?, context: String): BridgeBounds {
        val array = value as? JsonValue.Arr ?: fail("$context.bounds must be [left, top, right, bottom]")
        if (array.items.size != 4) fail("$context.bounds must be [left, top, right, bottom]")
        val coordinates = array.items.mapIndexed { index, item ->
            val number = item as? JsonValue.Num ?: fail("$context.bounds[$index] must be a number")
            // Deliberately stricter than the PC, which accepts any finite coordinate:
            // the phone emits whole pixels and [BridgeBounds] is Int-based, so a
            // fraction could only be accepted by silently truncating it.
            val long = try {
                number.asLong()
            } catch (_: JsonException) {
                fail("$context.bounds must contain finite numbers within +/-${BridgeProtocol.MAX_BOUNDS_VALUE}")
            }
            if (long < -BridgeProtocol.MAX_BOUNDS_VALUE.toLong() || long > BridgeProtocol.MAX_BOUNDS_VALUE.toLong()) {
                fail("$context.bounds must contain finite numbers within +/-${BridgeProtocol.MAX_BOUNDS_VALUE}")
            }
            long.toInt()
        }
        if (coordinates[2] < coordinates[0] || coordinates[3] < coordinates[1]) {
            fail("$context.bounds must have right >= left and bottom >= top")
        }
        return BridgeBounds(coordinates[0], coordinates[1], coordinates[2], coordinates[3])
    }

    private fun validateEvent(obj: JsonValue.Obj): EventMessage {
        obj.rejectUnknownKeys(setOf("type", "seq", "timestamp", "event", "package", "detail"), "event")
        val seq = obj.nonNegativeSafeInt("seq")
        val timestamp = obj.timestampField()
        val event = obj.stringField("event", BridgeProtocol.MAX_EVENT_NAME_CHARS)
        val packageName = obj.stringField("package", BridgeProtocol.MAX_PACKAGE_CHARS)
        val detail = obj.fields["detail"]?.let { value ->
            validateJsonValue(value, 0, "detail")
            if (Json.stringify(value).toByteArray(Charsets.UTF_8).size > BridgeProtocol.MAX_EVENT_DETAIL_BYTES) {
                fail("detail exceeds ${BridgeProtocol.MAX_EVENT_DETAIL_BYTES} bytes")
            }
            value
        }
        return EventMessage(seq, timestamp, event, packageName, detail)
    }

    private fun validateJsonValue(value: JsonValue, depth: Int, field: String) {
        if (depth > 8) fail("$field is nested too deeply")
        when (value) {
            is JsonValue.Null, is JsonValue.Bool, is JsonValue.Str -> return
            is JsonValue.Num -> if (!value.value.isFinite()) fail("$field contains a non-finite number")
            is JsonValue.Arr -> {
                if (value.items.size > 1000) fail("$field has too many entries")
                for (entry in value.items) validateJsonValue(entry, depth + 1, field)
            }
            is JsonValue.Obj -> {
                if (value.fields.size > 256) fail("$field has too many keys")
                for ((key, entry) in value.fields) {
                    if (key.length > 128) fail("$field has a key longer than 128 chars")
                    validateJsonValue(entry, depth + 1, field)
                }
            }
        }
    }

    private fun validateScreenshot(obj: JsonValue.Obj, capabilities: Set<String>): ScreenshotMessage {
        val allowed = mutableSetOf("type", "seq", "timestamp", "format", "width", "height", "data")
        if ("capture-id" in capabilities) allowed += "captureId"
        obj.rejectUnknownKeys(allowed, "screenshot")
        val seq = obj.nonNegativeSafeInt("seq")
        val timestamp = obj.timestampField()
        val format = obj.stringField("format")
        if (format != "jpeg") fail("format must be \"jpeg\"")
        val width = obj.dimensionField("width")
        val height = obj.dimensionField("height")
        val data = validateScreenshotData(obj.fields["data"])
        val captureId = if ("capture-id" in capabilities) {
            obj.fields["captureId"]?.let { requireId(it, "captureId") }
        } else {
            null
        }
        return ScreenshotMessage(seq, timestamp, width, height, data, captureId)
    }

    private fun validateScreenshotData(value: JsonValue?): String {
        val text = (value as? JsonValue.Str)?.value ?: fail("data must be a base64 string")
        if (text.isEmpty() || text.length % 4 != 0 || text.length > MAX_SCREENSHOT_BASE64_CHARS) {
            fail("data must be valid non-empty base64 within the screenshot size limit")
        }
        if (!BASE64_PATTERN.matches(text)) fail("data must be valid base64")
        val bytes = try {
            Base64.getDecoder().decode(text)
        } catch (_: IllegalArgumentException) {
            fail("data must be valid base64")
        }
        if (bytes.isEmpty() || bytes.size > BridgeProtocol.MAX_SCREENSHOT_BYTES) fail("screenshot data exceeds size limit")
        if (bytes.size < 3 || bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte() || bytes[2] != 0xFF.toByte()) {
            fail("screenshot data is not a JPEG")
        }
        return text
    }

    private fun validateCapture(obj: JsonValue.Obj): CaptureMessage {
        obj.rejectUnknownKeys(setOf("type", "id"), "capture")
        return CaptureMessage(requireId(obj.fields["id"], "id"))
    }

    private fun validateAction(obj: JsonValue.Obj, capabilities: Set<String>): ActionMessage {
        val actionName = obj.stringField("action")
        val requiredCapability = BridgeProtocol.requiredCapability(actionName)
        if (requiredCapability != null && requiredCapability !in capabilities) {
            fail("action $actionName requires peer capability \"$requiredCapability\"")
        }
        if (actionName !in ACTION_NAMES) {
            fail(
                "action must be tap, longPress, swipe, type, scroll, focus, back, home, recents, " +
                    "launchApp, openUrl, notificationShade, or imeAction",
            )
        }
        val id = requireId(obj.fields["id"], "id")
        when (actionName) {
            "launchApp" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "package"), "launchApp")
                val packageValue = obj.fields["package"] as? JsonValue.Str
                    ?: fail("launchApp requires a string package")
                val packageName = packageValue.value
                if (!BridgeLaunchPolicy.isValidPackageName(packageName)) {
                    fail(
                        "launchApp package must be a dotted Android package name of " +
                            "1-${BridgeProtocol.MAX_LAUNCH_PACKAGE_CHARS} characters",
                    )
                }
                return ActionMessage(id = id, action = actionName, packageName = packageName)
            }
            "openUrl" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "url"), "openUrl")
                val urlValue = obj.fields["url"] as? JsonValue.Str
                    ?: fail("openUrl requires a string url")
                val canonicalUrl = BridgeLaunchPolicy.validateUrl(urlValue.value)
                    ?: fail(
                        "openUrl url must be an absolute http or https URL with a host and no credentials, " +
                            "whitespace, control characters, or backslash",
                    )
                return ActionMessage(id = id, action = actionName, url = canonicalUrl)
            }
            "notificationShade" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "mode"), "notificationShade")
                val mode = obj.stringField("mode")
                if (!BridgeLaunchPolicy.isValidShadeMode(mode)) {
                    fail("notificationShade mode must be open or dismiss")
                }
                return ActionMessage(id = id, action = actionName, mode = mode)
            }
            "imeAction" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action"), "imeAction")
                return ActionMessage(id = id, action = actionName)
            }
            "tap", "longPress" -> {
                val allowed = if (actionName == "longPress") {
                    setOf("type", "id", "action", "ref", "x", "y", "durationMs")
                } else {
                    setOf("type", "id", "action", "ref", "x", "y")
                }
                obj.rejectUnknownKeys(allowed, actionName)
                val hasRef = obj.fields.containsKey("ref")
                val hasX = obj.fields.containsKey("x")
                val hasY = obj.fields.containsKey("y")
                if (hasRef && (hasX || hasY)) fail("$actionName must use ref or x/y, not both")
                var ref: String? = null
                var x: Int? = null
                var y: Int? = null
                if (hasRef) {
                    ref = requireRef(obj.fields["ref"])
                } else if (hasX && hasY) {
                    x = validateCoordinate(obj.fields["x"], "x")
                    y = validateCoordinate(obj.fields["y"], "y")
                } else {
                    fail("$actionName requires ref or both x and y")
                }
                val duration = if (actionName == "longPress") obj.fields["durationMs"]?.let { validateDuration(it) } else null
                return ActionMessage(id = id, action = actionName, ref = ref, x = x, y = y, durationMs = duration)
            }
            "swipe" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "x", "y", "durationMs"), "swipe")
                val x = validatePointPair(obj.fields["x"], "x")
                val y = validatePointPair(obj.fields["y"], "y")
                return ActionMessage(
                    id = id,
                    action = actionName,
                    x = x.first,
                    x2 = x.second,
                    y = y.first,
                    y2 = y.second,
                    durationMs = obj.fields["durationMs"]?.let { validateDuration(it) },
                )
            }
            "type" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "text", "ref"), "type")
                val text = (obj.fields["text"] as? JsonValue.Str)?.value ?: fail("type action requires text")
                if (text.toByteArray(Charsets.UTF_8).size > BridgeProtocol.MAX_ACTION_TEXT_BYTES) {
                    fail("type action text exceeds ${BridgeProtocol.MAX_ACTION_TEXT_BYTES} bytes UTF-8")
                }
                val ref = obj.fields["ref"]?.let { requireRef(it) }
                return ActionMessage(id = id, action = actionName, ref = ref, text = text)
            }
            "scroll" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "direction", "ref", "x", "y"), "scroll")
                val direction = obj.stringField("direction")
                if (direction !in SCROLL_DIRECTIONS) fail("scroll direction must be forward, backward, left, or right")
                val hasRef = obj.fields.containsKey("ref")
                val hasX = obj.fields.containsKey("x")
                val hasY = obj.fields.containsKey("y")
                if (hasRef && (hasX || hasY)) fail("scroll must use ref or x/y anchor, not both")
                if (hasX != hasY) fail("scroll requires both x and y for an anchor")
                val ref = if (hasRef) requireRef(obj.fields["ref"]) else null
                val x = if (hasX) validateCoordinate(obj.fields["x"], "x") else null
                val y = if (hasY) validateCoordinate(obj.fields["y"], "y") else null
                return ActionMessage(id = id, action = actionName, ref = ref, x = x, y = y, direction = direction)
            }
            "focus" -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action", "ref"), "focus")
                val ref = obj.fields["ref"] ?: fail("focus action requires ref")
                return ActionMessage(id = id, action = actionName, ref = requireRef(ref))
            }
            else -> {
                obj.rejectUnknownKeys(setOf("type", "id", "action"), actionName)
                return ActionMessage(id = id, action = actionName)
            }
        }
    }

    private fun validateCoordinate(value: JsonValue?, field: String): Int {
        val number = value as? JsonValue.Num
            ?: fail("$field must be an integer between 0 and ${BridgeProtocol.MAX_ACTION_COORDINATE}")
        val long = try {
            number.asLong()
        } catch (_: JsonException) {
            fail("$field must be an integer between 0 and ${BridgeProtocol.MAX_ACTION_COORDINATE}")
        }
        if (long < 0 || long > BridgeProtocol.MAX_ACTION_COORDINATE.toLong()) {
            fail("$field must be an integer between 0 and ${BridgeProtocol.MAX_ACTION_COORDINATE}")
        }
        return long.toInt()
    }

    private fun validatePointPair(value: JsonValue?, field: String): Pair<Int, Int> {
        val array = value as? JsonValue.Arr ?: fail("$field must be a [from, to] coordinate pair for swipe")
        if (array.items.size != 2) fail("$field must be a [from, to] coordinate pair for swipe")
        return validateCoordinate(array.items[0], "$field[0]") to validateCoordinate(array.items[1], "$field[1]")
    }

    private fun validateDuration(value: JsonValue): Int {
        val number = value as? JsonValue.Num ?: fail("durationMs must be an integer between 1 and ${BridgeProtocol.MAX_DURATION_MS}")
        val long = try {
            number.asLong()
        } catch (_: JsonException) {
            fail("durationMs must be an integer between 1 and ${BridgeProtocol.MAX_DURATION_MS}")
        }
        if (long < 1 || long > BridgeProtocol.MAX_DURATION_MS.toLong()) {
            fail("durationMs must be an integer between 1 and ${BridgeProtocol.MAX_DURATION_MS}")
        }
        return long.toInt()
    }

    private fun validateActionResult(obj: JsonValue.Obj, capabilities: Set<String>): ActionResultMessage {
        val allowed = mutableSetOf("type", "id", "ok", "error")
        if ("action-error-code" in capabilities) allowed += setOf("code", "elapsedMs")
        obj.rejectUnknownKeys(allowed, "action.result")
        val id = requireId(obj.fields["id"], "id")
        val ok = (obj.fields["ok"] as? JsonValue.Bool)?.value ?: fail("ok must be a boolean")
        val error = obj.fields["error"]?.let { errorValue ->
            val text = (errorValue as? JsonValue.Str)?.value
                ?: fail("error must be a string up to ${BridgeProtocol.MAX_ERROR_MESSAGE_CHARS} chars")
            if (text.length > BridgeProtocol.MAX_ERROR_MESSAGE_CHARS) {
                fail("error must be a string up to ${BridgeProtocol.MAX_ERROR_MESSAGE_CHARS} chars")
            }
            text
        }
        var code: String? = null
        var elapsedMs: Long? = null
        if ("action-error-code" in capabilities) {
            code = obj.fields["code"]?.let { codeValue ->
                val text = (codeValue as? JsonValue.Str)?.value
                    ?: fail("code must be a non-empty string up to ${BridgeProtocol.MAX_ERROR_CODE_CHARS} chars")
                if (text.isEmpty() || text.length > BridgeProtocol.MAX_ERROR_CODE_CHARS) {
                    fail("code must be a non-empty string up to ${BridgeProtocol.MAX_ERROR_CODE_CHARS} chars")
                }
                BridgeProtocol.normalizeActionErrorCode(text)
            }
            elapsedMs = obj.fields["elapsedMs"]?.let { elapsedValue ->
                val number = elapsedValue as? JsonValue.Num ?: fail("elapsedMs must be a non-negative safe integer")
                val long = try {
                    number.asLong()
                } catch (_: JsonException) {
                    fail("elapsedMs must be a non-negative safe integer")
                }
                if (long < 0 || long > BridgeProtocol.MAX_SAFE_INTEGER) fail("elapsedMs must be a non-negative safe integer")
                long
            }
        }
        return ActionResultMessage(id, ok, error, code, elapsedMs)
    }

    private fun validateError(obj: JsonValue.Obj): ErrorMessage {
        obj.rejectUnknownKeys(setOf("type", "code", "message"), "error")
        return ErrorMessage(
            code = obj.stringField("code", BridgeProtocol.MAX_ERROR_CODE_CHARS),
            message = obj.stringField("message", BridgeProtocol.MAX_ERROR_MESSAGE_CHARS),
        )
    }

    private fun JsonValue.Obj.nonceField(): String = stringField("nonce", BridgeProtocol.MAX_NONCE_CHARS)

    private fun JsonValue.Obj.rejectUnknownKeys(allowed: Collection<String>, context: String) {
        for (key in fields.keys) {
            if (key !in allowed) fail("unexpected field \"$key\" in $context")
        }
    }

    private fun JsonValue.Obj.stringField(key: String, maxChars: Int = 1024, allowEmpty: Boolean = false): String {
        val value = fields[key] ?: fail("$key is required")
        val text = (value as? JsonValue.Str)?.value ?: fail("$key must be a string")
        if (!allowEmpty && text.isEmpty()) fail("$key must not be empty")
        if (text.length > maxChars) fail("$key is too long")
        return text
    }

    private fun JsonValue.Obj.longField(key: String): Long {
        val value = fields[key] ?: fail("$key is required")
        val number = value as? JsonValue.Num ?: fail("$key must be a number")
        return try {
            number.asLong()
        } catch (_: JsonException) {
            fail("$key must be an integer")
        }
    }

    private fun JsonValue.Obj.nonNegativeSafeInt(key: String): Long {
        val value = longField(key)
        if (value < 0 || value > BridgeProtocol.MAX_SAFE_INTEGER) fail("$key must be a non-negative safe integer")
        return value
    }

    /**
     * Timestamps are phone-to-PC fields and the phone always emits whole milliseconds.
     * The PC validator accepts any finite non-negative number (`requireTimestamp` in
     * `packages/agent-bridge/src/validation.ts`), but this side is deliberately
     * stricter: [Long] cannot represent a fraction without silent loss, and no
     * PC-to-phone message carries a timestamp. `BridgeValidationTest`
     * `fractionalTimestampAndBoundsAreDeliberatelyRejected` pins this.
     */
    private fun JsonValue.Obj.timestampField(key: String = "timestamp"): Long {
        val value = longField(key)
        if (value < 0) fail("$key must be a non-negative finite number")
        return value
    }

    private fun JsonValue.Obj.dimensionField(key: String): Int {
        val value = longField(key)
        if (value < 1 || value > BridgeProtocol.MAX_SCREEN_DIMENSION) {
            fail("$key must be an integer between 1 and ${BridgeProtocol.MAX_SCREEN_DIMENSION}")
        }
        return value.toInt()
    }

    private fun requireId(value: JsonValue?, field: String = "id"): String {
        val text = (value as? JsonValue.Str)?.value
            ?: fail("$field must be 1-${BridgeProtocol.MAX_ID_CHARS} safe ASCII identifier characters")
        if (text.length > BridgeProtocol.MAX_ID_CHARS || !BridgeProtocol.ID_PATTERN.matches(text)) {
            fail("$field must be 1-${BridgeProtocol.MAX_ID_CHARS} safe ASCII identifier characters")
        }
        return text
    }

    private fun fail(message: String): Nothing = throw BridgeProtocolException("invalid bridge message: $message")
}
