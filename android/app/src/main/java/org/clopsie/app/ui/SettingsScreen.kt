@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import android.os.Build
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.clopsie.app.AppGraph
import org.clopsie.app.recording.RecordingProfile
import org.clopsie.app.settings.ThemeMode

@Composable
fun SettingsScreen(graph: AppGraph) {
    val settings by graph.settings.settings.collectAsStateWithLifecycle()
    val dynamicColorSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

    ScreenColumn {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BrandWordmark()
            Spacer(Modifier.weight(1f))
            StatusPill("CLOPSIE 0.1.0", PillTone.NEUTRAL)
        }
        ScreenTitle(
            title = "Settings",
            subtitle = "Appearance, recording defaults, and what stays on this device.",
        )

        SectionCard(
            title = "Appearance",
            subtitle = "Material 3 Expressive with Material You dynamic color on Android 12+.",
        ) {
            Text(
                text = "Theme",
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
            )
            ChoiceChips(
                options = ThemeMode.entries.toList(),
                selected = settings.themeMode,
                label = { it.label },
                onSelect = { graph.settings.setThemeMode(it) },
                modifier = Modifier.fillMaxWidth(),
            )
            SettingSwitchRow(
                title = "Dynamic color",
                subtitle = if (dynamicColorSupported) {
                    "Use wallpaper-derived Material You colors. Changes apply immediately."
                } else {
                    "Requires Android 12 or newer; the expressive fallback palette is active."
                },
                checked = settings.dynamicColor && dynamicColorSupported,
                onCheckedChange = { graph.settings.setDynamicColor(it) },
                enabled = dynamicColorSupported,
            )
            SettingSwitchRow(
                title = "Reduced motion",
                subtitle = "Uses the standard motion scheme and disables custom pulse animations. " +
                    "A system animator scale of 0 is also respected.",
                checked = settings.reducedMotion,
                onCheckedChange = { graph.settings.setReducedMotion(it) },
            )
        }

        SectionCard(
            title = "Default recording quality",
            subtitle = "Used when you open Record; you can still choose a different profile per take.",
        ) {
            ChoiceChips(
                options = RecordingProfile.entries.toList(),
                selected = settings.defaultProfile,
                label = { it.label },
                onSelect = { graph.settings.setDefaultProfile(it) },
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                text = "${settings.defaultProfile.description} · up to ${settings.defaultProfile.maxLongEdge}px · " +
                    "${settings.defaultProfile.fps} fps · ${settings.defaultProfile.videoBitrateBps / 1_000_000} Mbps",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(
            title = "Privacy and network",
            subtitle = "No telemetry, ads, or hosted Clopsie service.",
        ) {
            Text(
                text = "• Recording: MediaProjection + MediaRecorder only; saved locally.\n" +
                    "• AI: catalog browsing is offline. Test connection and Analyze text/AREC run only on tap. " +
                    "Video MP4 is never uploaded.\n" +
                    "• Link: network and mDNS run only while the Link server is on, and only pinned, paired devices " +
                    "can send text or files.\n" +
                    "• API keys: Android Keystore AES-GCM; memory-only fallback when Keystore is unavailable.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(
            title = "About and notices",
            subtitle = "Clopsie for Android · application ID org.clopsie.app",
        ) {
            Text(
                text = "License: Apache-2.0 for original Clopsie code.\n" +
                    "Third-party: models.dev catalog data (MIT); AndroidX, Jetpack Compose, Material, Kotlin, " +
                    "and kotlinx libraries (Apache-2.0). FFmpeg is not bundled with Android.\n" +
                    "Link protocol: version 1 (docs/contracts/link-v1.md).",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun SettingSwitchRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    enabled: Boolean = true,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.bodyLarge,
                color = if (enabled) {
                    MaterialTheme.colorScheme.onSurface
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Switch(
            checked = checked,
            onCheckedChange = onCheckedChange,
            enabled = enabled,
        )
    }
}
