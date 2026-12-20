package org.clopsie.app.interactions

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import org.clopsie.app.AppGraph
import org.clopsie.app.agentbridge.AccessibilityBridgeSensor
import org.clopsie.app.agentbridge.BridgeRuntime

/**
 * Optional accessibility source for interaction capture and the Agent Bridge.
 * One service serves both consumers (design section 2.1): the recording
 * capture path below is byte-for-byte behaviourally identical to the issue
 * #33 version, and the bridge consumer fans out through a cheap volatile gate
 * before any node metadata is read. It never reads the clipboard, and it never
 * reads password or editable field text.
 */
class InteractionAccessibilityService : AccessibilityService() {
    @Volatile
    private var bridgeRuntime: BridgeRuntime? = null

    @Volatile
    private var bridgeSensor: AccessibilityBridgeSensor? = null

    override fun onServiceConnected() {
        super.onServiceConnected()
        if (bridgeRuntime != null) return // already registered
        val runtime = try {
            AppGraph.get(applicationContext).agentBridge
        } catch (_: Exception) {
            return
        }
        val sensor = try {
            AccessibilityBridgeSensor(this).also { bridgeSensor = it }
        } catch (_: Exception) {
            return
        }
        bridgeRuntime = runtime
        try {
            runtime.onSensorConnected(sensor)
        } catch (_: Exception) {
            // The capture path is unaffected by a bridge registration failure.
        }
    }

    override fun onUnbind(intent: Intent?): Boolean {
        detachBridge()
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        detachBridge()
        super.onDestroy()
    }

    override fun onInterrupt() {
        // Mark the bridge consumer degraded (no snapshot builds, actions fail
        // with the accessibility permission state) until onServiceConnected
        // runs again. Never crash; the capture path is unaffected.
        try {
            bridgeRuntime?.onSensorInterrupted()
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun detachBridge() {
        try {
            bridgeSensor?.close()
        } catch (_: Exception) {
            // ignore
        }
        bridgeSensor = null
        val runtime = bridgeRuntime
        bridgeRuntime = null
        try {
            runtime?.onSensorDisconnected()
        } catch (_: Exception) {
            // ignore
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        // Bridge consumer first: the cheap volatile gate answers before any
        // event.source or window reads (issue #33 invariant, design 2.1).
        val bridge = bridgeRuntime
        if (bridge != null && bridge.isBridgeConsumerActive) {
            val title = if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
                windowTitleOf(event)
            } else {
                null
            }
            try {
                bridge.onBridgeEvent(title)
            } catch (_: Exception) {
                // The bridge never crashes the accessibility service.
            }
        }
        // Capture consumer: the issue #33 gate, unchanged.
        val runtime = try {
            AppGraph.get(applicationContext).interactions
        } catch (_: Exception) {
            return
        }
        val session = runtime.activeSession() ?: return
        // Gate the source before reading any node metadata, not after.
        if (!session.accessibilityActive) return
        val signal = try {
            AccessibilityEventAdapter.toSignal(
                event = event,
                originUptimeMs = session.originUptimeMs,
                textCaptureEnabled = session.textCaptureEnabled,
            )
        } catch (_: Exception) {
            null
        } ?: return
        session.onAccessibilitySignal(signal)
    }

    /** Sanitized window label for bridge window events; same source rules as the capture adapter. */
    private fun windowTitleOf(event: AccessibilityEvent): String? {
        return try {
            event.text?.joinToString(" ") { it?.toString().orEmpty() }?.takeIf { it.isNotBlank() }
                ?: event.contentDescription?.toString()?.takeIf { it.isNotBlank() }
                ?: event.className?.toString()?.takeIf { it.isNotBlank() }
        } catch (_: Exception) {
            null
        }
    }

    companion object {
        fun isEnabled(context: Context): Boolean {
            val appContext = context.applicationContext
            val manager = appContext.getSystemService(AccessibilityManager::class.java) ?: return false
            if (!manager.isEnabled) return false
            val expected = ComponentName(appContext, InteractionAccessibilityService::class.java)
            val services = try {
                manager.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK)
            } catch (_: Exception) {
                return false
            }
            return services.any { info ->
                val serviceInfo = info.resolveInfo?.serviceInfo
                if (serviceInfo != null) {
                    serviceInfo.packageName == expected.packageName &&
                        serviceInfo.name == expected.className
                } else {
                    val id = info.id ?: return@any false
                    id.contains(expected.packageName) && id.contains("InteractionAccessibilityService")
                }
            }
        }
    }
}