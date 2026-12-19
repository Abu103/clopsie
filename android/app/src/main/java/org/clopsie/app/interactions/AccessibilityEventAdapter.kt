package org.clopsie.app.interactions

import android.graphics.Rect
import android.os.Build
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Converts framework AccessibilityEvents into framework-free signals. It only
 * reads event metadata and the source node bounds/class; editable and password
 * node text is never read, and clipboard APIs are never touched.
 */
object AccessibilityEventAdapter {
    @Suppress("DEPRECATION")
    fun toSignal(
        event: AccessibilityEvent,
        originUptimeMs: Long,
        textCaptureEnabled: Boolean,
    ): AccessibilitySignal? {
        val kind = when (event.eventType) {
            AccessibilityEvent.TYPE_VIEW_CLICKED -> AccessibilityKind.CLICK
            AccessibilityEvent.TYPE_VIEW_LONG_CLICKED -> AccessibilityKind.LONG_CLICK
            AccessibilityEvent.TYPE_VIEW_SCROLLED -> AccessibilityKind.SCROLL
            AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> AccessibilityKind.TEXT_CHANGED
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED -> AccessibilityKind.WINDOW
            AccessibilityEvent.TYPE_VIEW_FOCUSED -> AccessibilityKind.FOCUS
            AccessibilityEvent.TYPE_TOUCH_INTERACTION_START -> AccessibilityKind.TOUCH_START
            AccessibilityEvent.TYPE_TOUCH_INTERACTION_END -> AccessibilityKind.TOUCH_END
            else -> return null
        }
        val eventTime = event.eventTime.takeIf { it > 0L } ?: SystemClock.uptimeMillis()
        // Ignore events that happened before this recording started (for example
        // the permission dialog click that preceded the capture service start).
        if (eventTime < originUptimeMs) return null
        val source: AccessibilityNodeInfo? = try {
            event.source
        } catch (_: Exception) {
            null
        }
        try {
            val className = (source?.className ?: event.className)?.toString()?.takeIf { it.isNotBlank() }
            val packageName = event.packageName?.toString()?.takeIf { it.isNotBlank() }
            val isPassword = try {
                event.isPassword || source?.isPassword == true
            } catch (_: Exception) {
                false
            }
            val isEditable = try {
                source?.isEditable == true
            } catch (_: Exception) {
                false
            }
            val bounds = if (source != null) {
                try {
                    val rect = Rect()
                    source.getBoundsInScreen(rect)
                    if (rect.width() > 0 || rect.height() > 0) {
                        IntBounds(rect.left, rect.top, rect.right, rect.bottom)
                    } else {
                        null
                    }
                } catch (_: Exception) {
                    null
                }
            } else {
                null
            }
            val label = when {
                // Typed text is never read; text events become "[redacted]" downstream.
                kind == AccessibilityKind.TEXT_CHANGED -> null
                isPassword || isEditable -> null
                kind == AccessibilityKind.WINDOW ->
                    event.text?.joinToString(" ") { it?.toString().orEmpty() }?.takeIf { it.isNotBlank() }
                        ?: event.contentDescription?.toString()?.takeIf { it.isNotBlank() }
                        ?: event.className?.toString()?.takeIf { it.isNotBlank() }
                else -> {
                    val description = event.contentDescription?.toString()?.takeIf { it.isNotBlank() }
                        ?: try {
                            source?.contentDescription?.toString()?.takeIf { it.isNotBlank() }
                        } catch (_: Exception) {
                            null
                        }
                    description ?: event.text?.joinToString(" ") { it?.toString().orEmpty() }
                        ?.takeIf { it.isNotBlank() }
                }
            }
            var scrollDx = 0L
            var scrollDy = 0L
            if (kind == AccessibilityKind.SCROLL && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                scrollDx = try {
                    event.scrollDeltaX.toLong()
                } catch (_: Exception) {
                    0L
                }
                scrollDy = try {
                    event.scrollDeltaY.toLong()
                } catch (_: Exception) {
                    0L
                }
                val sanitized = AccessibilityEventMapper.sanitizeScrollDeltas(scrollDx, scrollDy)
                scrollDx = sanitized.first
                scrollDy = sanitized.second
            }
            val tMs = (eventTime - originUptimeMs).coerceAtLeast(0L)
            return AccessibilitySignal(
                kind = kind,
                tMs = tMs,
                packageName = packageName,
                className = className,
                label = label,
                isPassword = isPassword,
                isEditable = isEditable,
                bounds = bounds,
                scrollDx = scrollDx,
                scrollDy = scrollDy,
                textCaptureEnabled = textCaptureEnabled,
            )
        } finally {
            try {
                source?.recycle()
            } catch (_: Exception) {
                // ignore recycle failure
            }
        }
    }
}
