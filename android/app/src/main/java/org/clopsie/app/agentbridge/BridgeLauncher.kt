package org.clopsie.app.agentbridge

import android.accessibilityservice.AccessibilityService
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.annotation.RequiresApi
import java.util.Locale

/**
 * Android implementation of the v1.2 [BridgeAppLauncher] seam: launchApp,
 * openUrl, and notificationShade (design sections 3 and 5).
 *
 * Every Intent is constructed here: no component name, extras, flags, or data
 * from the PC is attached, and Intent.parseUri is never used. Package and URL
 * values are re-validated against [BridgeLaunchPolicy] as defense in depth.
 * Own-package refusals are checked on both the requested package and the
 * resolved target package.
 */
class AndroidAppLauncher(
    private val context: Context,
    private val ownPackage: String,
) : BridgeAppLauncher {

    @Suppress("DEPRECATION")
    override fun launchApp(packageName: String): BridgeAppResult {
        if (!BridgeLaunchPolicy.isValidPackageName(packageName)) return BridgeAppResult.FAILED
        if (packageName == ownPackage) return BridgeAppResult.OWN_APP_REFUSED
        return try {
            val pm = context.packageManager
            try {
                pm.getPackageInfo(packageName, 0)
            } catch (_: PackageManager.NameNotFoundException) {
                return BridgeAppResult.APP_NOT_FOUND
            }
            val intent = pm.getLaunchIntentForPackage(packageName)
                ?: return BridgeAppResult.NOT_LAUNCHABLE
            val launchComponent = intent.component
                ?: return BridgeAppResult.NOT_LAUNCHABLE
            val resolvedComponent = intent.resolveActivity(pm)
                ?: return BridgeAppResult.NOT_LAUNCHABLE
            if (resolvedComponent.packageName == ownPackage || launchComponent.packageName == ownPackage) {
                return BridgeAppResult.OWN_APP_REFUSED
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            BridgeAppResult.OK
        } catch (_: ActivityNotFoundException) {
            BridgeAppResult.FAILED
        } catch (_: SecurityException) {
            BridgeAppResult.FAILED
        } catch (_: IllegalArgumentException) {
            BridgeAppResult.FAILED
        } catch (_: Exception) {
            BridgeAppResult.FAILED
        }
    }

    override fun openUrl(url: String): BridgeAppResult {
        val canonicalUrl = BridgeLaunchPolicy.validateUrl(url) ?: return BridgeAppResult.INVALID_URL
        return try {
            val uri = try {
                Uri.parse(canonicalUrl)
            } catch (_: Exception) {
                return BridgeAppResult.INVALID_URL
            }
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return BridgeAppResult.INVALID_URL
            if (scheme != "http" && scheme != "https") return BridgeAppResult.INVALID_URL
            if (uri.host.isNullOrBlank()) return BridgeAppResult.INVALID_URL
            if (uri.userInfo != null) return BridgeAppResult.INVALID_URL
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
            }
            val pm = context.packageManager
            val resolved = pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
                ?: return BridgeAppResult.NO_HANDLER
            val resolvedPackage = resolved.activityInfo?.packageName
                ?: return BridgeAppResult.NO_HANDLER
            if (resolvedPackage == ownPackage) return BridgeAppResult.OWN_APP_REFUSED
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(intent)
            BridgeAppResult.OK
        } catch (_: ActivityNotFoundException) {
            BridgeAppResult.NO_HANDLER
        } catch (_: SecurityException) {
            BridgeAppResult.FAILED
        } catch (_: IllegalArgumentException) {
            BridgeAppResult.FAILED
        } catch (_: Exception) {
            BridgeAppResult.FAILED
        }
    }

    override fun notificationShade(mode: String): BridgeAppResult = when (mode) {
        "open" -> performGlobalAction(AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS)
        "dismiss" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            performGlobalAction(dismissShadeAction())
        } else {
            BridgeAppResult.UNSUPPORTED
        }
        else -> BridgeAppResult.FAILED
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private fun dismissShadeAction(): Int = AccessibilityService.GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE

    private fun performGlobalAction(action: Int): BridgeAppResult {
        val service = context as? AccessibilityService ?: return BridgeAppResult.FAILED
        return try {
            if (service.performGlobalAction(action)) BridgeAppResult.OK else BridgeAppResult.FAILED
        } catch (_: Exception) {
            BridgeAppResult.FAILED
        }
    }
}
