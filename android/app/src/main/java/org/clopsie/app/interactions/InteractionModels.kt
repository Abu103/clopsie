package org.clopsie.app.interactions

import org.clopsie.app.privilege.EffectiveBackend
import kotlin.math.roundToInt

/** Event types written to the clopsie.interactions.v1 sidecar. */
object InteractionTypes {
    const val TAP = "tap"
    const val LONG_PRESS = "long_press"
    const val SWIPE = "swipe"
    const val SCROLL = "scroll"
    const val TEXT = "text"
    const val WINDOW = "window"
    const val FOCUS = "focus"
    const val TOUCH_START = "touch_start"
    const val TOUCH_END = "touch_end"
}

/** Where an interaction event came from. */
object InteractionSources {
    const val ACCESSIBILITY = "accessibility"
    const val INPUT = "input"
    const val MERGED = "merged"
}

/** One captured interaction, with timestamps relative to the recording start. */
data class InteractionEvent(
    val type: String,
    val tMs: Long,
    val x: Long? = null,
    val y: Long? = null,
    val dx: Long = 0L,
    val dy: Long = 0L,
    val packageName: String? = null,
    val label: String? = null,
    val source: String,
    val className: String? = null,
    val bounds: IntBounds? = null,
)

/** Screen bounds in pixels, as reported by accessibility nodes. */
data class IntBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    val hasArea: Boolean get() = right > left && bottom > top
    val centerX: Int get() = (left + right) / 2
    val centerY: Int get() = (top + bottom) / 2
}

/** Inclusive raw coordinate range reported by getevent for one ABS axis. */
data class InputCoordinateRange(
    val min: Int,
    val max: Int,
) {
    val span: Int get() = max - min
}

data class ScreenPoint(
    val x: Int,
    val y: Int,
)

/** Current display size and rotation (degrees clockwise from natural portrait). */
data class ScreenMetrics(
    val width: Int,
    val height: Int,
    val rotationDegrees: Int = 0,
)

/**
 * Decides which interaction sources may run. Every source is gated on the
 * user's "Interaction capture" setting: when it is off, neither the
 * accessibility source nor the privileged raw `getevent` source starts, even
 * when a privileged recording backend is active.
 */
object InteractionCapturePolicy {
    /** Accessibility capture needs both the Clopsie setting and the Android service enabled. */
    fun accessibilityEnabled(
        interactionCaptureSetting: Boolean,
        accessibilityServiceEnabled: Boolean,
    ): Boolean = interactionCaptureSetting && accessibilityServiceEnabled

    /** Text labels are captured only when interaction capture and text capture are both on. */
    fun textCaptureEnabled(
        interactionCaptureSetting: Boolean,
        textCaptureSetting: Boolean,
    ): Boolean = interactionCaptureSetting && textCaptureSetting

    /**
     * The backend raw input capture may use, or null when it must not run.
     * A privileged recording backend is reused when the setting is on;
     * otherwise Shizuku and root are only used when they are ready.
     */
    fun rawBackend(
        interactionCaptureSetting: Boolean,
        recordingBackend: EffectiveBackend,
        shizukuReady: Boolean,
        rootReady: Boolean,
    ): EffectiveBackend? {
        if (!interactionCaptureSetting) return null
        if (recordingBackend.isPrivileged) return recordingBackend
        return when {
            shizukuReady -> EffectiveBackend.SHIZUKU
            rootReady -> EffectiveBackend.ROOT
            else -> null
        }
    }
}

/** Maps raw touchscreen coordinates to current screen pixels across rotations. */
object CoordinateMapper {
    fun map(
        rawX: Int,
        rawY: Int,
        xRange: InputCoordinateRange,
        yRange: InputCoordinateRange,
        metrics: ScreenMetrics,
    ): ScreenPoint {
        val u = normalize(rawX, xRange)
        val v = normalize(rawY, yRange)
        val (ux, uy) = when (((metrics.rotationDegrees % 360) + 360) % 360) {
            90 -> (1f - v) to u
            180 -> (1f - u) to (1f - v)
            270 -> v to (1f - u)
            else -> u to v
        }
        val maxX = (metrics.width - 1).coerceAtLeast(0)
        val maxY = (metrics.height - 1).coerceAtLeast(0)
        return ScreenPoint(
            x = (ux * metrics.width.coerceAtLeast(0)).roundToInt().coerceIn(0, maxX),
            y = (uy * metrics.height.coerceAtLeast(0)).roundToInt().coerceIn(0, maxY),
        )
    }

    private fun normalize(value: Int, range: InputCoordinateRange): Float {
        if (range.span <= 0) return 0f
        return ((value - range.min).toFloat() / range.span.toFloat()).coerceIn(0f, 1f)
    }
}
