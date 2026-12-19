package org.clopsie.app.interactions

/** Semantic interaction event before merging with raw input. */
enum class AccessibilityKind {
    CLICK,
    LONG_CLICK,
    SCROLL,
    TEXT_CHANGED,
    WINDOW,
    FOCUS,
    TOUCH_START,
    TOUCH_END,
}

/** Framework-free view of an AccessibilityEvent, safe to unit test on the JVM. */
data class AccessibilitySignal(
    val kind: AccessibilityKind,
    val tMs: Long,
    val packageName: String? = null,
    val className: String? = null,
    val label: String? = null,
    val isPassword: Boolean = false,
    val isEditable: Boolean = false,
    val bounds: IntBounds? = null,
    val scrollDx: Long = 0L,
    val scrollDy: Long = 0L,
    val textCaptureEnabled: Boolean = false,
)

/**
 * Maps accessibility signals to interaction events. Password and editable
 * fields never keep a label; text changes are opt-in and always redacted.
 */
object AccessibilityEventMapper {
    const val REDACTED_TEXT = "[redacted]"
    const val MAX_LABEL_LENGTH = 120
    private const val UNKNOWN_SCROLL_DELTA = -1L

    fun map(signal: AccessibilitySignal): InteractionEvent? {
        val bounds = signal.bounds?.takeIf { it.hasArea }
        val x = bounds?.centerX?.toLong()
        val y = bounds?.centerY?.toLong()
        val safeLabel = when {
            signal.isPassword || signal.isEditable -> null
            else -> sanitizeLabel(signal.label)
        }
        val event = when (signal.kind) {
            AccessibilityKind.CLICK -> InteractionEvent(
                type = InteractionTypes.TAP,
                tMs = signal.tMs,
                x = x,
                y = y,
                packageName = signal.packageName,
                label = safeLabel,
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
                bounds = bounds,
            )
            AccessibilityKind.LONG_CLICK -> InteractionEvent(
                type = InteractionTypes.LONG_PRESS,
                tMs = signal.tMs,
                x = x,
                y = y,
                packageName = signal.packageName,
                label = safeLabel,
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
                bounds = bounds,
            )
            AccessibilityKind.SCROLL -> InteractionEvent(
                type = InteractionTypes.SCROLL,
                tMs = signal.tMs,
                x = x,
                y = y,
                dx = signal.scrollDx,
                dy = signal.scrollDy,
                packageName = signal.packageName,
                label = safeLabel,
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
                bounds = bounds,
            )
            AccessibilityKind.TEXT_CHANGED -> {
                if (!signal.textCaptureEnabled || signal.isPassword) return null
                InteractionEvent(
                    type = InteractionTypes.TEXT,
                    tMs = signal.tMs,
                    x = x,
                    y = y,
                    packageName = signal.packageName,
                    label = REDACTED_TEXT,
                    source = InteractionSources.ACCESSIBILITY,
                    className = signal.className,
                    bounds = bounds,
                )
            }
            AccessibilityKind.WINDOW -> InteractionEvent(
                type = InteractionTypes.WINDOW,
                tMs = signal.tMs,
                packageName = signal.packageName,
                label = sanitizeLabel(signal.label),
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
            )
            AccessibilityKind.FOCUS -> InteractionEvent(
                type = InteractionTypes.FOCUS,
                tMs = signal.tMs,
                x = x,
                y = y,
                packageName = signal.packageName,
                label = safeLabel,
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
                bounds = bounds,
            )
            AccessibilityKind.TOUCH_START -> InteractionEvent(
                type = InteractionTypes.TOUCH_START,
                tMs = signal.tMs,
                packageName = signal.packageName,
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
            )
            AccessibilityKind.TOUCH_END -> InteractionEvent(
                type = InteractionTypes.TOUCH_END,
                tMs = signal.tMs,
                packageName = signal.packageName,
                source = InteractionSources.ACCESSIBILITY,
                className = signal.className,
            )
        }
        return event.copy(tMs = event.tMs.coerceAtLeast(0L))
    }

    /** Rejects the framework sentinel pair (-1, -1) when no scroll delta was populated. */
    fun sanitizeScrollDeltas(dx: Long, dy: Long): Pair<Long, Long> =
        if (dx == UNKNOWN_SCROLL_DELTA && dy == UNKNOWN_SCROLL_DELTA) 0L to 0L else dx to dy

    /** Collapses whitespace/control characters and bounds label length. */
    fun sanitizeLabel(raw: String?): String? {
        if (raw.isNullOrEmpty()) return null
        val cleaned = StringBuilder()
        var pendingSpace = false
        for (ch in raw) {
            if (ch.isWhitespace() || ch.code < 0x20 || ch.code == 0x7f) {
                if (cleaned.isNotEmpty()) pendingSpace = true
            } else {
                if (pendingSpace) {
                    cleaned.append(' ')
                    pendingSpace = false
                }
                cleaned.append(ch)
                if (cleaned.length >= MAX_LABEL_LENGTH) break
            }
        }
        return cleaned.toString().trim().takeIf { it.isNotEmpty() }
    }
}

data class InteractionSnapshot(
    val events: List<InteractionEvent>,
    val droppedEvents: Int,
)

/**
 * Bounded, thread-safe interaction store for one recording. Raw and semantic
 * events that describe the same gesture within a short window are merged into
 * one event carrying both; once finished it ignores late callbacks.
 */
class InteractionRecorder(
    private val mergeWindowMs: Long = DEFAULT_MERGE_WINDOW_MS,
    private val mergeDistancePx: Double = DEFAULT_MERGE_DISTANCE_PX,
    private val maxEvents: Int = DEFAULT_MAX_EVENTS,
) {
    private val lock = Any()
    private val events = ArrayList<InteractionEvent>()
    private var dropped = 0
    private var closed = false

    fun record(event: InteractionEvent): Boolean {
        val normalized = normalize(event)
        synchronized(lock) {
            if (closed) return false
            val mergeIndex = findMergeIndex(normalized)
            if (mergeIndex >= 0) {
                events[mergeIndex] = merge(events[mergeIndex], normalized)
                return true
            }
            while (events.size >= maxEvents) {
                events.removeAt(0)
                dropped++
            }
            events.add(normalized)
            return true
        }
    }

    fun snapshot(): InteractionSnapshot = synchronized(lock) {
        InteractionSnapshot(events.sortedBy { it.tMs }, dropped)
    }

    fun finish(): InteractionSnapshot {
        synchronized(lock) { closed = true }
        return snapshot()
    }

    private fun normalize(event: InteractionEvent): InteractionEvent {
        val label = if (event.type == InteractionTypes.TEXT) {
            AccessibilityEventMapper.REDACTED_TEXT
        } else {
            AccessibilityEventMapper.sanitizeLabel(event.label)
        }
        return event.copy(
            tMs = event.tMs.coerceAtLeast(0L),
            label = label,
            packageName = event.packageName?.takeIf { it.isNotBlank() },
            className = event.className?.takeIf { it.isNotBlank() },
        )
    }

    private fun findMergeIndex(incoming: InteractionEvent): Int {
        if (incoming.source == InteractionSources.MERGED) return -1
        for (index in events.indices.reversed()) {
            val existing = events[index]
            if (existing.source == InteractionSources.MERGED) continue
            if (existing.source == incoming.source) continue
            if (kotlin.math.abs(existing.tMs - incoming.tMs) > mergeWindowMs) continue
            if (!compatibleTypes(existing.type, incoming.type)) continue
            if (!coordinatesClose(existing, incoming)) continue
            return index
        }
        return -1
    }

    private fun compatibleTypes(first: String, second: String): Boolean {
        if (first == second && (first == InteractionTypes.TAP || first == InteractionTypes.LONG_PRESS)) {
            return true
        }
        val scrollPair = (first == InteractionTypes.SCROLL && second == InteractionTypes.SCROLL) ||
            (first == InteractionTypes.SCROLL && second == InteractionTypes.SWIPE) ||
            (first == InteractionTypes.SWIPE && second == InteractionTypes.SCROLL)
        return scrollPair
    }

    private fun coordinatesClose(first: InteractionEvent, second: InteractionEvent): Boolean {
        if (first.type == InteractionTypes.SCROLL || second.type == InteractionTypes.SCROLL) {
            return true
        }
        val ax = first.x ?: return true
        val ay = first.y ?: return true
        val bx = second.x ?: return true
        val by = second.y ?: return true
        val dx = (ax - bx).toDouble()
        val dy = (ay - by).toDouble()
        return dx * dx + dy * dy <= mergeDistancePx * mergeDistancePx
    }

    private fun merge(existing: InteractionEvent, incoming: InteractionEvent): InteractionEvent {
        val semantic = if (existing.source == InteractionSources.ACCESSIBILITY) existing else incoming
        val input = if (existing.source == InteractionSources.INPUT) existing else incoming
        val mergedType = when {
            existing.type == InteractionTypes.SCROLL ||
                incoming.type == InteractionTypes.SCROLL ||
                existing.type == InteractionTypes.SWIPE ||
                incoming.type == InteractionTypes.SWIPE ->
                InteractionTypes.SCROLL
            else -> semantic.type
        }
        val semanticHasDelta = semantic.dx != 0L || semantic.dy != 0L
        return InteractionEvent(
            type = mergedType,
            tMs = minOf(existing.tMs, incoming.tMs),
            x = input.x ?: semantic.x,
            y = input.y ?: semantic.y,
            dx = if (semanticHasDelta) semantic.dx else input.dx,
            dy = if (semanticHasDelta) semantic.dy else input.dy,
            packageName = semantic.packageName ?: input.packageName,
            label = semantic.label ?: input.label,
            source = InteractionSources.MERGED,
            className = semantic.className ?: input.className,
            bounds = semantic.bounds ?: input.bounds,
        )
    }

    companion object {
        const val DEFAULT_MERGE_WINDOW_MS = 320L
        const val DEFAULT_MERGE_DISTANCE_PX = 220.0
        const val DEFAULT_MAX_EVENTS = 2000
    }
}
