package org.clopsie.app.interactions

import kotlin.math.hypot
import kotlin.math.max

/** Linux input event types used by touchscreen decoding. */
object EvdevTypes {
    const val EV_SYN = 0
    const val EV_KEY = 1
    const val EV_REL = 2
    const val EV_ABS = 3
    const val EV_MSC = 4
    const val EV_SW = 5
    const val EV_LED = 0x11
    const val EV_SND = 0x12
    const val EV_REP = 0x14
    const val EV_FF = 0x15
}

/** Linux input event codes used by touchscreen decoding. */
object EvdevCodes {
    const val SYN_REPORT = 0
    const val SYN_DROPPED = 3
    const val ABS_X = 0x00
    const val ABS_Y = 0x01
    const val ABS_MT_SLOT = 0x2f
    const val ABS_MT_POSITION_X = 0x35
    const val ABS_MT_POSITION_Y = 0x36
    const val ABS_MT_TRACKING_ID = 0x39
    const val ABS_MT_PRESSURE = 0x3a
    const val BTN_TOUCH = 0x14a
}

data class EvdevEvent(
    val timeMs: Long,
    val device: String?,
    val type: Int,
    val code: Int,
    val value: Int,
) {
    val isSynReport: Boolean get() = type == EvdevTypes.EV_SYN && code == EvdevCodes.SYN_REPORT
    val isSynDropped: Boolean get() = type == EvdevTypes.EV_SYN && code == EvdevCodes.SYN_DROPPED
}

/**
 * Parses `getevent -lt` lines. Timestamps use the kernel CLOCK_MONOTONIC
 * seconds.microseconds format; numeric tokens are hex as printed by getevent,
 * and symbolic DOWN/UP values are accepted when `-l` is active.
 */
object GeteventParser {
    private val timestampRegex = Regex("""^\s*\[\s*(\d+)\.(\d+)\]\s*(.*)$""")
    private val devicePrefixRegex = Regex("""^(/dev/input/event\d+):\s*(.*)$""")
    private val whitespace = Regex("""\s+""")

    private val typeNames = mapOf(
        "EV_SYN" to EvdevTypes.EV_SYN,
        "EV_KEY" to EvdevTypes.EV_KEY,
        "EV_REL" to EvdevTypes.EV_REL,
        "EV_ABS" to EvdevTypes.EV_ABS,
        "EV_MSC" to EvdevTypes.EV_MSC,
        "EV_SW" to EvdevTypes.EV_SW,
        "EV_LED" to EvdevTypes.EV_LED,
        "EV_SND" to EvdevTypes.EV_SND,
        "EV_REP" to EvdevTypes.EV_REP,
        "EV_FF" to EvdevTypes.EV_FF,
    )

    private val synNames = mapOf(
        "SYN_REPORT" to EvdevCodes.SYN_REPORT,
        "SYN_DROPPED" to EvdevCodes.SYN_DROPPED,
    )

    private val absNames = mapOf(
        "ABS_X" to EvdevCodes.ABS_X,
        "ABS_Y" to EvdevCodes.ABS_Y,
        "ABS_MT_SLOT" to EvdevCodes.ABS_MT_SLOT,
        "ABS_MT_POSITION_X" to EvdevCodes.ABS_MT_POSITION_X,
        "ABS_MT_POSITION_Y" to EvdevCodes.ABS_MT_POSITION_Y,
        "ABS_MT_TRACKING_ID" to EvdevCodes.ABS_MT_TRACKING_ID,
        "ABS_MT_PRESSURE" to EvdevCodes.ABS_MT_PRESSURE,
        "ABS_PRESSURE" to 0x18,
        "ABS_MT_TOUCH_MAJOR" to 0x30,
        "ABS_MT_WIDTH_MAJOR" to 0x31,
        "ABS_MT_TOOL_TYPE" to 0x37,
        "ABS_MT_TOOL_X" to 0x3c,
        "ABS_MT_TOOL_Y" to 0x3d,
    )

    private val keyNames = mapOf(
        "BTN_TOUCH" to EvdevCodes.BTN_TOUCH,
        "BTN_TOOL_FINGER" to 0x145,
        "BTN_TOOL_DOUBLETAP" to 0x14d,
        "BTN_TOOL_TRIPLETAP" to 0x14e,
        "BTN_TOOL_QUADTAP" to 0x14f,
        "KEY_POWER" to 0x74,
        "KEY_VOLUMEUP" to 0x73,
        "KEY_VOLUMEDOWN" to 0x72,
    )

    private val valueNames = mapOf(
        "UP" to 0,
        "DOWN" to 1,
        "REPEAT" to 2,
    )

    fun parseLine(line: String): EvdevEvent? {
        var text = line.trim()
        if (text.isEmpty()) return null
        var timeMs = 0L
        timestampRegex.matchEntire(text)?.let { match ->
            val seconds = match.groupValues[1].toLongOrNull() ?: return null
            val fraction = match.groupValues[2]
            val millis = fraction.padEnd(3, '0').take(3).toLongOrNull() ?: 0L
            timeMs = seconds * 1000L + millis
            text = match.groupValues[3].trim()
        }
        var device: String? = null
        devicePrefixRegex.matchEntire(text)?.let { match ->
            device = match.groupValues[1]
            text = match.groupValues[2].trim()
        }
        val tokens = text.split(whitespace).filter { it.isNotEmpty() }
        if (tokens.size < 3) return null
        val type = parseType(tokens[0]) ?: return null
        val code = parseCode(type, tokens[1]) ?: return null
        val value = parseValue(tokens[2]) ?: return null
        return EvdevEvent(timeMs, device, type, code, value)
    }

    private fun parseType(token: String): Int? =
        typeNames[token.uppercase()] ?: parseHexOrSigned(token)

    private fun parseCode(type: Int, token: String): Int? {
        val upper = token.uppercase()
        return when (type) {
            EvdevTypes.EV_SYN -> synNames[upper] ?: parseHexOrSigned(token)
            EvdevTypes.EV_ABS -> absNames[upper] ?: parseHexOrSigned(token)
            EvdevTypes.EV_KEY -> keyNames[upper] ?: parseHexOrSigned(token)
            else -> parseHexOrSigned(token)
        }
    }

    private fun parseValue(token: String): Int? {
        valueNames[token.uppercase()]?.let { return it }
        return parseHexOrSigned(token)
    }

    private fun parseHexOrSigned(token: String): Int? {
        val trimmed = token.trim()
        if (trimmed.isEmpty()) return null
        if (trimmed.startsWith("-")) {
            val magnitude = trimmed.substring(1).toLongOrNull(16) ?: return null
            return (-magnitude).toInt()
        }
        val normalized = if (trimmed.startsWith("0x", ignoreCase = true)) trimmed.substring(2) else trimmed
        if (normalized.isEmpty() || normalized.any { it !in '0'..'9' && it !in 'a'..'f' && it !in 'A'..'F' }) {
            return null
        }
        return normalized.toLong(16).toInt()
    }
}

data class InputDeviceInfo(
    val path: String,
    val name: String,
    val xRange: InputCoordinateRange?,
    val yRange: InputCoordinateRange?,
    val hasMtPosition: Boolean,
    val hasMtTrackingId: Boolean,
    val hasBtnTouch: Boolean,
    val isDirect: Boolean,
) {
    /** Touchscreen devices expose both axes and either MT/direct or BTN_TOUCH. */
    val isTouchscreen: Boolean
        get() = path.matches(DEVICE_PATH) &&
            xRange != null &&
            yRange != null &&
            xRange.span > 0 &&
            yRange.span > 0 &&
            (hasMtPosition || hasBtnTouch || isDirect)

    companion object {
        val DEVICE_PATH = Regex("""/dev/input/event\d+""")
    }
}

/** Parses `getevent -pl` output and selects only touchscreen input devices. */
object GeteventDevices {
    private val addDeviceRegex = Regex("""^\s*add device\s+\d+:\s*(/dev/input/event\d+)\s*$""")
    private val nameRegex = Regex("""^\s*name:\s*"(.*)"\s*$""")
    private val sectionRegex = Regex(
        """^\s*(ABS|KEY|REL|MSC|SW|LED|SND|REP|FF|PWR)\s*\(([0-9a-fA-F]+)\):\s*(.*)$""",
    )
    private val absDescriptorRegex = Regex(
        """([A-Z][A-Z0-9_]*|[0-9a-fA-F]{4})\s*:\s*value\s+(-?\d+),\s*min\s+(-?\d+),\s*max\s+(-?\d+)""",
    )
    private val whitespace = Regex("""\s+""")

    private class Builder(val path: String) {
        var name: String = ""
        var mtX: InputCoordinateRange? = null
        var mtY: InputCoordinateRange? = null
        var singleX: InputCoordinateRange? = null
        var singleY: InputCoordinateRange? = null
        var hasMtPosition = false
        var hasMtTrackingId = false
        var hasBtnTouch = false
        var isDirect = false

        fun build(): InputDeviceInfo {
            val x = mtX ?: singleX
            val y = mtY ?: singleY
            return InputDeviceInfo(
                path = path,
                name = name,
                xRange = x,
                yRange = y,
                hasMtPosition = hasMtPosition,
                hasMtTrackingId = hasMtTrackingId,
                hasBtnTouch = hasBtnTouch,
                isDirect = isDirect,
            )
        }
    }

    fun parse(output: String): List<InputDeviceInfo> {
        val devices = ArrayList<InputDeviceInfo>()
        var current: Builder? = null
        var section: String? = null
        for (rawLine in output.lineSequence()) {
            val line = rawLine.trimEnd()
            val addMatch = addDeviceRegex.matchEntire(line)
            if (addMatch != null) {
                current?.let { devices.add(it.build()) }
                current = Builder(addMatch.groupValues[1])
                section = null
                continue
            }
            val builder = current ?: continue
            val nameMatch = nameRegex.matchEntire(line)
            if (nameMatch != null) {
                builder.name = nameMatch.groupValues[1]
                continue
            }
            if (line.trim() == "input props:") {
                section = "PROPS"
                continue
            }
            val sectionMatch = sectionRegex.matchEntire(line)
            if (sectionMatch != null) {
                section = sectionMatch.groupValues[1]
                applySection(section, sectionMatch.groupValues[3], builder)
                continue
            }
            val trimmed = line.trim()
            if (trimmed == "INPUT_PROP_DIRECT") {
                builder.isDirect = true
                continue
            }
            val active = section ?: continue
            if (active == "PROPS" || active == "SW" || active == "REL" || active == "LED" ||
                active == "SND" || active == "REP" || active == "FF" || active == "MSC" || active == "PWR"
            ) {
                continue
            }
            applySection(active, trimmed, builder)
        }
        current?.let { devices.add(it.build()) }
        return devices
    }

    fun selectTouchDevices(devices: List<InputDeviceInfo>): List<InputDeviceInfo> =
        devices.filter { it.isTouchscreen }.sortedBy { it.path }

    private fun applySection(section: String, content: String, builder: Builder) {
        if (content.isBlank()) return
        when (section) {
            "ABS" -> {
                val descriptors = absDescriptorRegex.findAll(content).toList()
                if (descriptors.isNotEmpty()) {
                    for (match in descriptors) {
                        val token = match.groupValues[1]
                        val minimum = match.groupValues[3].toIntOrNull() ?: continue
                        val maximum = match.groupValues[4].toIntOrNull() ?: continue
                        if (maximum <= minimum) continue
                        val code = resolveAbsCode(token) ?: continue
                        val range = InputCoordinateRange(minimum, maximum)
                        when (code) {
                            EvdevCodes.ABS_MT_POSITION_X -> builder.mtX = range
                            EvdevCodes.ABS_MT_POSITION_Y -> builder.mtY = range
                            EvdevCodes.ABS_X -> builder.singleX = range
                            EvdevCodes.ABS_Y -> builder.singleY = range
                            EvdevCodes.ABS_MT_TRACKING_ID -> builder.hasMtTrackingId = true
                        }
                    }
                    if (builder.mtX != null && builder.mtY != null) builder.hasMtPosition = true
                } else {
                    val tokens = content.split(whitespace).filter { it.isNotEmpty() }
                    for (token in tokens) {
                        val code = resolveAbsCode(token) ?: continue
                        if (code == EvdevCodes.ABS_MT_POSITION_X || code == EvdevCodes.ABS_MT_POSITION_Y) {
                            builder.hasMtPosition = true
                        }
                        if (code == EvdevCodes.ABS_MT_TRACKING_ID) builder.hasMtTrackingId = true
                    }
                }
            }
            "KEY" -> {
                val tokens = content.split(whitespace).filter { it.isNotEmpty() }
                if (tokens.any { it.equals("BTN_TOUCH", ignoreCase = true) || it.equals("014a", ignoreCase = true) }) {
                    builder.hasBtnTouch = true
                }
            }
        }
    }

    private fun resolveAbsCode(token: String): Int? {
        val upper = token.uppercase()
        return when (upper) {
            "ABS_X" -> EvdevCodes.ABS_X
            "ABS_Y" -> EvdevCodes.ABS_Y
            "ABS_MT_POSITION_X" -> EvdevCodes.ABS_MT_POSITION_X
            "ABS_MT_POSITION_Y" -> EvdevCodes.ABS_MT_POSITION_Y
            "ABS_MT_TRACKING_ID" -> EvdevCodes.ABS_MT_TRACKING_ID
            else -> {
                if (token.isEmpty() || token.any { it !in '0'..'9' && it !in 'a'..'f' && it !in 'A'..'F' }) {
                    null
                } else {
                    token.toLong(16).toInt()
                }
            }
        }
    }
}

/** A recognized raw gesture in screen pixels. */
data class InputGesture(
    val type: String,
    val x: Int,
    val y: Int,
    val dx: Int,
    val dy: Int,
    val durationMs: Long,
    val timestampMs: Long,
)

/**
 * Turns evdev touch frames into tap, long press, swipe and scroll gestures.
 * Coordinates are mapped to screen pixels as frames arrive, using the
 * supplied [mapPoint] so rotation changes are reflected.
 */
class EvdevGestureRecognizer(
    private val mapPoint: (Int, Int) -> ScreenPoint,
    private val slopPx: Float = DEFAULT_SLOP_PX,
    private val longPressMs: Long = DEFAULT_LONG_PRESS_MS,
    private val swipeMaxDurationMs: Long = DEFAULT_SWIPE_MAX_DURATION_MS,
    private val swipeMinVelocity: Float = DEFAULT_SWIPE_MIN_VELOCITY,
) {
    private class Slot(
        var trackingId: Int? = null,
        var x: Int? = null,
        var y: Int? = null,
        var downAtMs: Long = 0L,
    )

    private val slots = HashMap<Int, Slot>()
    private var currentSlot = 0
    private var btnTouch = false
    private var singleX: Int? = null
    private var singleY: Int? = null
    private var sawTrackingId = false
    private var lastEventTimeMs = 0L

    private var tracking = false
    private var primarySlot: Int? = null
    private var startPoint = ScreenPoint(0, 0)
    private var lastPoint = ScreenPoint(0, 0)
    private var lastRawX = 0
    private var lastRawY = 0
    private var downTimeMs = 0L
    private var lastMoveTimeMs = 0L
    private var maxDistancePx = 0f

    fun onEvent(event: EvdevEvent): List<InputGesture> {
        if (event.timeMs > 0L) lastEventTimeMs = event.timeMs
        if (event.isSynDropped) {
            resetTracking()
            return emptyList()
        }
        when (event.type) {
            EvdevTypes.EV_ABS -> handleAbs(event)
            EvdevTypes.EV_KEY -> {
                if (event.code == EvdevCodes.BTN_TOUCH) btnTouch = event.value != 0
            }
            EvdevTypes.EV_SYN -> {
                if (event.code == EvdevCodes.SYN_REPORT) {
                    return onFrame(lastEventTimeMs)
                }
            }
        }
        return emptyList()
    }

    private fun handleAbs(event: EvdevEvent) {
        when (event.code) {
            EvdevCodes.ABS_MT_SLOT -> currentSlot = event.value.coerceAtLeast(0)
            EvdevCodes.ABS_MT_TRACKING_ID -> {
                sawTrackingId = true
                val slot = slots.getOrPut(currentSlot) { Slot() }
                if (event.value < 0) {
                    slot.trackingId = null
                } else {
                    slot.trackingId = event.value
                    slot.x = null
                    slot.y = null
                    slot.downAtMs = event.timeMs
                }
            }
            EvdevCodes.ABS_MT_POSITION_X -> {
                slots.getOrPut(currentSlot) { Slot() }.x = event.value
            }
            EvdevCodes.ABS_MT_POSITION_Y -> {
                slots.getOrPut(currentSlot) { Slot() }.y = event.value
            }
            EvdevCodes.ABS_X -> singleX = event.value
            EvdevCodes.ABS_Y -> singleY = event.value
        }
    }

    private fun onFrame(frameTimeMs: Long): List<InputGesture> {
        if (!sawTrackingId) {
            val rawX = singleX ?: slots[currentSlot]?.x
            val rawY = singleY ?: slots[currentSlot]?.y
            val active = btnTouch && rawX != null && rawY != null
            if (!tracking && active) {
                begin(rawX!!, rawY!!, frameTimeMs)
            } else if (tracking) {
                if (btnTouch && rawX != null && rawY != null) {
                    update(rawX, rawY, frameTimeMs)
                } else {
                    return finish(frameTimeMs)
                }
            }
            return emptyList()
        }
        if (!tracking) {
            val activeSlot = slots.entries
                .filter { it.value.trackingId != null && it.value.x != null && it.value.y != null }
                .minByOrNull { it.key }
                ?: return emptyList()
            primarySlot = activeSlot.key
            val slot = activeSlot.value
            val downAt = slot.downAtMs.takeIf { it > 0L } ?: frameTimeMs
            begin(slot.x!!, slot.y!!, downAt)
            return emptyList()
        }
        val slot = slots[primarySlot]
        if (slot == null || slot.trackingId == null) {
            return finish(frameTimeMs)
        }
        val x = slot.x
        val y = slot.y
        if (x != null && y != null) update(x, y, frameTimeMs)
        return emptyList()
    }

    private fun begin(rawX: Int, rawY: Int, downAtMs: Long) {
        tracking = true
        val mapped = mapPoint(rawX, rawY)
        startPoint = mapped
        lastPoint = mapped
        lastRawX = rawX
        lastRawY = rawY
        downTimeMs = downAtMs
        lastMoveTimeMs = max(downAtMs, lastEventTimeMs)
        maxDistancePx = 0f
    }

    private fun update(rawX: Int, rawY: Int, frameTimeMs: Long) {
        val mapped = mapPoint(rawX, rawY)
        lastRawX = rawX
        lastRawY = rawY
        lastPoint = mapped
        lastMoveTimeMs = max(lastMoveTimeMs, frameTimeMs)
        val distance = hypot((mapped.x - startPoint.x).toFloat(), (mapped.y - startPoint.y).toFloat())
        if (distance > maxDistancePx) maxDistancePx = distance
    }

    private fun finish(frameTimeMs: Long): List<InputGesture> {
        if (!tracking) return emptyList()
        val endPoint = mapPoint(lastRawX, lastRawY)
        lastPoint = endPoint
        val distance = hypot((endPoint.x - startPoint.x).toFloat(), (endPoint.y - startPoint.y).toFloat())
        if (distance > maxDistancePx) maxDistancePx = distance
        val endTime = max(max(lastMoveTimeMs, frameTimeMs), downTimeMs)
        val duration = (endTime - downTimeMs).coerceAtLeast(0L)
        val dx = endPoint.x - startPoint.x
        val dy = endPoint.y - startPoint.y
        val type = when {
            maxDistancePx <= slopPx && duration >= longPressMs -> InteractionTypes.LONG_PRESS
            maxDistancePx <= slopPx -> InteractionTypes.TAP
            duration <= swipeMaxDurationMs && (maxDistancePx / duration.coerceAtLeast(1L)) >= swipeMinVelocity ->
                InteractionTypes.SWIPE
            else -> InteractionTypes.SCROLL
        }
        val gesture = InputGesture(
            type = type,
            x = startPoint.x,
            y = startPoint.y,
            dx = dx,
            dy = dy,
            durationMs = duration,
            timestampMs = endTime,
        )
        resetTracking()
        return listOf(gesture)
    }

    private fun resetTracking() {
        tracking = false
        primarySlot = null
        maxDistancePx = 0f
        if (sawTrackingId) {
            slots.values.forEach { slot ->
                if (slot.trackingId == null) {
                    slot.x = null
                    slot.y = null
                }
            }
        }
    }

    companion object {
        const val DEFAULT_SLOP_PX = 24f
        const val DEFAULT_LONG_PRESS_MS = 500L
        const val DEFAULT_SWIPE_MAX_DURATION_MS = 350L
        const val DEFAULT_SWIPE_MIN_VELOCITY = 0.8f
    }
}
