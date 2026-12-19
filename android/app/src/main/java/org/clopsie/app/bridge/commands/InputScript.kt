package org.clopsie.app.bridge.commands

import org.clopsie.app.bridge.BridgeProtocolException
import org.clopsie.app.bridge.BridgeFraming
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString

data class InputStep(
    val type: String,
    val x1: Int? = null,
    val y1: Int? = null,
    val x2: Int? = null,
    val y2: Int? = null,
    val durationMs: Int? = null,
    val text: String? = null,
    val keyCode: Int? = null,
    val waitMs: Int? = null,
) {
    fun toJson(): JsonValue.Obj = buildJson {
        put("type", type)
        x1?.let { put("x1", it) }
        y1?.let { put("y1", it) }
        x2?.let { put("x2", it) }
        y2?.let { put("y2", it) }
        durationMs?.let { put("durationMs", it) }
        text?.let { put("text", it) }
        keyCode?.let { put("keyCode", it) }
        waitMs?.let { put("waitMs", it) }
    }
}

object InputScript {
    const val MAX_STEPS = 100
    const val MAX_TOTAL_MS = 120_000
    const val MAX_TEXT = 200
    const val MIN_WAIT_MS = 1
    const val MAX_WAIT_MS = 5_000
    const val MIN_SWIPE_MS = 1
    const val MAX_SWIPE_MS = 10_000

    private val textRegex = Regex("^[A-Za-z0-9 .,@_:/+-]{1,200}$")

    val allowedKeys: Map<String, Int> = linkedMapOf(
        "KEYCODE_BACK" to 4,
        "KEYCODE_HOME" to 3,
        "KEYCODE_ENTER" to 66,
        "KEYCODE_DEL" to 67,
        "KEYCODE_TAB" to 61,
        "KEYCODE_DPAD_UP" to 19,
        "KEYCODE_DPAD_DOWN" to 20,
        "KEYCODE_DPAD_LEFT" to 21,
        "KEYCODE_DPAD_RIGHT" to 22,
        "KEYCODE_DPAD_CENTER" to 23,
        "KEYCODE_APP_SWITCH" to 187,
    )

    val allowedKeyCodes: Set<Int> = allowedKeys.values.toSet()

    fun validateText(raw: String): String? = when {
        raw.isEmpty() -> "Text must not be empty."
        raw.length > MAX_TEXT -> "Text is longer than $MAX_TEXT characters."
        raw.any { it == '\n' || it == '\r' || it == '\u0000' || it == '%' } ->
            "Text contains unsupported characters. Use the Accessibility backend for Unicode or escaped text."
        !textRegex.matches(raw) -> "Text may only use letters, digits, spaces and .,@_:/+- characters."
        else -> null
    }

    fun encodeText(raw: String): String = raw.replace(" ", "%s")

    fun keyNameForCode(code: Int): String? = allowedKeys.entries.firstOrNull { it.value == code }?.key

    fun validate(steps: List<InputStep>, width: Int, height: Int): String? {
        if (steps.isEmpty()) return "Script has no steps."
        if (steps.size > MAX_STEPS) return "Script has more than $MAX_STEPS steps."
        if (width <= 0 || height <= 0) return "Display bounds are unavailable."
        var total = 0L
        for ((index, step) in steps.withIndex()) {
            val prefix = "Step ${index + 1}: "
            when (step.type) {
                "tap" -> {
                    val x = step.x1
                    val y = step.y1
                    if (x == null || y == null) return "${prefix}tap needs x and y."
                    if (x !in 0 until width || y !in 0 until height) {
                        return "${prefix}tap coordinates are outside the display (${width}x$height)."
                    }
                    total += 50
                }
                "swipe" -> {
                    val x1 = step.x1
                    val y1 = step.y1
                    val x2 = step.x2
                    val y2 = step.y2
                    val duration = step.durationMs
                    if (x1 == null || y1 == null || x2 == null || y2 == null || duration == null) {
                        return "${prefix}swipe needs two points and a duration."
                    }
                    if (x1 !in 0 until width || x2 !in 0 until width || y1 !in 0 until height || y2 !in 0 until height) {
                        return "${prefix}swipe coordinates are outside the display (${width}x$height)."
                    }
                    if (duration !in MIN_SWIPE_MS..MAX_SWIPE_MS) {
                        return "${prefix}swipe duration must be $MIN_SWIPE_MS..$MAX_SWIPE_MS ms."
                    }
                    total += duration.toLong() + 100
                }
                "text" -> {
                    val error = validateText(step.text ?: return "${prefix}text is missing.")
                    if (error != null) return prefix + error
                    total += 250
                }
                "key" -> {
                    val code = step.keyCode
                    if (code == null || code !in allowedKeyCodes) {
                        return "${prefix}key code is not in the navigation/text allowlist."
                    }
                    total += 50
                }
                "wait" -> {
                    val wait = step.waitMs
                    if (wait == null || wait !in MIN_WAIT_MS..MAX_WAIT_MS) {
                        return "${prefix}wait must be $MIN_WAIT_MS..$MAX_WAIT_MS ms."
                    }
                    total += wait.toLong()
                }
                else -> return "${prefix}unknown step type."
            }
            if (total > MAX_TOTAL_MS) return "Script exceeds ${MAX_TOTAL_MS / 1000} seconds total wall time."
        }
        return null
    }

    fun toJson(steps: List<InputStep>): JsonValue.Obj = buildJson {
        put("steps", jsonArr(steps.map { it.toJson() }))
    }

    fun parseSteps(value: JsonValue.Obj?): List<InputStep> {
        val arr = value?.fields?.get("steps") as? JsonValue.Arr
            ?: throw BridgeProtocolException("missing steps array")
        if (arr.items.size > MAX_STEPS + 1) throw BridgeProtocolException("too many script steps")
        return arr.items.mapIndexed { index, item ->
            val obj = try {
                item.obj("steps[$index]")
            } catch (error: JsonException) {
                throw BridgeProtocolException("steps[$index] must be an object")
            }
            try {
                InputStep(
                    type = obj.requireString("type"),
                    x1 = obj.optLong("x1")?.toInt(),
                    y1 = obj.optLong("y1")?.toInt(),
                    x2 = obj.optLong("x2")?.toInt(),
                    y2 = obj.optLong("y2")?.toInt(),
                    durationMs = obj.optLong("durationMs")?.toInt(),
                    text = obj.optString("text"),
                    keyCode = obj.optLong("keyCode")?.toInt(),
                    waitMs = obj.optLong("waitMs")?.toInt(),
                )
            } catch (error: JsonException) {
                throw BridgeProtocolException("invalid step at index $index: ${error.message}")
            }
        }
    }

    /** Audit-safe summary of a step: never includes text content. */
    fun auditTarget(step: InputStep, index: Int): JsonValue.Obj = buildJson {
        put("step", index)
        put("type", step.type)
        when (step.type) {
            "tap" -> {
                put("x", step.x1 ?: -1)
                put("y", step.y1 ?: -1)
            }
            "swipe" -> {
                put("x1", step.x1 ?: -1)
                put("y1", step.y1 ?: -1)
                put("x2", step.x2 ?: -1)
                put("y2", step.y2 ?: -1)
                put("durationMs", step.durationMs ?: 0)
            }
            "text" -> put("textLength", step.text?.length ?: 0)
            "key" -> {
                put("keyCode", step.keyCode ?: 0)
                put("keyName", keyNameForCode(step.keyCode ?: 0) ?: "unknown")
            }
            "wait" -> put("waitMs", step.waitMs ?: 0)
        }
    }
}
