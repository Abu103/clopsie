package org.clopsie.app.interactions

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Context
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import org.clopsie.app.AppGraph

/**
 * Optional accessibility source for interaction capture. It does nothing
 * unless a Clopsie recording is active; it never reads the clipboard, window
 * contents, or password/editable field text.
 */
class InteractionAccessibilityService : AccessibilityService() {
    override fun onServiceConnected() {
        super.onServiceConnected()
    }

    override fun onInterrupt() = Unit

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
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
