package org.clopsie.app

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Build
import android.os.Bundle
import android.os.StrictMode
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.clopsie.app.settings.ThemeMode
import org.clopsie.app.ui.ClopsieApp
import org.clopsie.app.ui.theme.ClopsieTheme

class MainActivity : ComponentActivity() {
    /** Set by a notification's content intent; consumed once the Link tab is selected. */
    private val openLinkRequest = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        if (isDebuggableBuild()) {
            StrictMode.setThreadPolicy(
                StrictMode.ThreadPolicy.Builder()
                    .detectDiskReads()
                    .detectDiskWrites()
                    .detectNetwork()
                    .detectCustomSlowCalls()
                    .detectResourceMismatches()
                    .penaltyLog()
                    .build(),
            )
            StrictMode.setVmPolicy(
                StrictMode.VmPolicy.Builder()
                    .detectLeakedClosableObjects()
                    .detectLeakedRegistrationObjects()
                    .penaltyLog()
                    .build(),
            )
        }
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        // Cold start from a notification tap: onNewIntent only fires when the
        // activity is already on top.
        openLinkRequest.value = intent?.getStringExtra(EXTRA_OPEN_LINK)
        val graph = AppGraph.get(applicationContext)
        setContent {
            val settings by graph.settings.settings.collectAsStateWithLifecycle()
            val context = LocalContext.current
            var systemAnimatorScale by remember { mutableFloatStateOf(1f) }
            LaunchedEffect(Unit) {
                systemAnimatorScale = withContext(Dispatchers.IO) {
                    try {
                        Settings.Global.getFloat(
                            context.contentResolver,
                            Settings.Global.ANIMATOR_DURATION_SCALE,
                            1f,
                        )
                    } catch (_: Exception) {
                        1f
                    }
                }
            }
            val systemDark = isSystemInDarkTheme()
            val darkTheme = when (settings.themeMode) {
                ThemeMode.SYSTEM -> systemDark
                ThemeMode.LIGHT -> false
                ThemeMode.DARK -> true
            }
            val reducedMotion = settings.reducedMotion || systemAnimatorScale == 0f
            ClopsieTheme(
                darkTheme = darkTheme,
                dynamicColor = settings.dynamicColor,
                reducedMotion = reducedMotion,
            ) {
                ClopsieApp(
                    graph = graph,
                    openLinkTransferId = openLinkRequest.value,
                    onOpenLinkHandled = { openLinkRequest.value = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openLinkRequest.value = intent.getStringExtra(EXTRA_OPEN_LINK)
    }

    private fun isDebuggableBuild(): Boolean =
        (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    companion object {
        const val EXTRA_OPEN_LINK = "org.clopsie.app.extra.OPEN_LINK"
    }
}
