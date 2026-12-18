package org.clopsie.app

import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import org.clopsie.app.settings.ThemeMode
import org.clopsie.app.ui.ClopsieApp
import org.clopsie.app.ui.theme.ClopsieTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        val graph = AppGraph.get(applicationContext)
        setContent {
            val settings by graph.settings.settings.collectAsState()
            val context = LocalContext.current
            var systemAnimatorScale by remember { mutableFloatStateOf(1f) }
            LaunchedEffect(Unit) {
                systemAnimatorScale = try {
                    Settings.Global.getFloat(
                        context.contentResolver,
                        Settings.Global.ANIMATOR_DURATION_SCALE,
                        1f,
                    )
                } catch (_: Exception) {
                    1f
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
                ClopsieApp(graph)
            }
        }
    }
}
