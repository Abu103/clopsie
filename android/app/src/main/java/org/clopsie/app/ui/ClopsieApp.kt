package org.clopsie.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

enum class ClopsieTab(val label: String) {
    RECORD("Record"),
    LIBRARY("Library"),
    PROVIDERS("AI"),
    LINK("Link"),
    SETTINGS("Settings"),
}

@Composable
fun ClopsieApp() {
    var selectedIndex by rememberSaveable { mutableStateOf(0) }
    val selected = ClopsieTab.entries[selectedIndex]

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        bottomBar = {
            NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
                ClopsieTab.entries.forEachIndexed { index, tab ->
                    val isSelected = index == selectedIndex
                    NavigationBarItem(
                        selected = isSelected,
                        onClick = { selectedIndex = index },
                        icon = {
                            Box(
                                modifier = Modifier
                                    .size(if (isSelected) 12.dp else 9.dp)
                                    .background(
                                        color = if (isSelected) {
                                            MaterialTheme.colorScheme.primary
                                        } else {
                                            MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)
                                        },
                                        shape = CircleShape,
                                    ),
                            )
                        },
                        label = { Text(tab.label) },
                    )
                }
            }
        },
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            when (selected) {
                ClopsieTab.RECORD -> RecordScreen()
                ClopsieTab.LIBRARY -> LibraryScreen()
                ClopsieTab.PROVIDERS -> ProvidersScreen()
                ClopsieTab.LINK -> LinkScreen()
                ClopsieTab.SETTINGS -> SettingsScreen()
            }
        }
    }
}

@Composable
private fun ScreenColumn(content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        content = content,
    )
}

@Composable
private fun StatusPill(label: String) {
    Surface(
        shape = CircleShape,
        color = MaterialTheme.colorScheme.secondaryContainer,
        contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
    ) {
        Text(
            text = label,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Bold,
        )
    }
}

@Composable
private fun InfoCard(title: String, body: String) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Column(
            modifier = Modifier.padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(text = title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            Text(
                text = body,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun ScreenHeader(title: String, subtitle: String) {
    Text(
        text = title,
        style = MaterialTheme.typography.headlineMedium,
        fontWeight = FontWeight.Black,
    )
    Text(
        text = subtitle,
        style = MaterialTheme.typography.bodyLarge,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun RecordScreen() {
    var microphone by rememberSaveable { mutableStateOf(true) }
    var note by rememberSaveable {
        mutableStateOf("Foundation shell: the recorder service lands in the Android feature session.")
    }

    ScreenColumn {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Box(
                modifier = Modifier
                    .size(10.dp)
                    .background(MaterialTheme.colorScheme.primary, CircleShape),
            )
            Spacer(Modifier.size(10.dp))
            Text(
                text = "CLOPSIE",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.ExtraBold,
            )
            Spacer(Modifier.weight(1f))
            StatusPill("FOUNDATION")
        }

        Text(
            text = "Record it. Send it. Ask AI about it.",
            style = MaterialTheme.typography.headlineLarge,
            fontWeight = FontWeight.Black,
        )
        Text(
            text = "A local-first screen recorder for Android and Windows 11. No account, no telemetry, no Clipy server.",
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Card(
            modifier = Modifier.fillMaxWidth(),
            shape = MaterialTheme.shapes.extraLarge,
            colors = CardDefaults.cardColors(
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
            ),
        ) {
            Column(
                modifier = Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text(
                    text = "Ready to record",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    text = "MediaProjection, H.264/AAC capture, the stop notification, and the AREC sidecar are wired next.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = "Microphone",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = "Capture the default microphone",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(checked = microphone, onCheckedChange = { microphone = it })
                }
                FilledTonalButton(
                    onClick = { note = "Recorder service is the next Android milestone." },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(56.dp),
                    shape = MaterialTheme.shapes.large,
                ) {
                    Text("Recorder status", fontWeight = FontWeight.Bold)
                }
                Text(
                    text = note,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        InfoCard(
            title = "Material You",
            body = "Dynamic wallpaper colors on Android 12+, with an expressive fallback for older devices and expressive spring motion throughout.",
        )
        InfoCard(
            title = "Link",
            body = "Transfer recordings and text to your Windows PC over ADB or the same local network, whichever measures faster and more reliable.",
        )
        InfoCard(
            title = "AI, only when asked",
            body = "The bundled models.dev catalog stays offline until you test a provider or analyze visible text or AREC metadata.",
        )
    }
}

@Composable
private fun LibraryScreen() {
    ScreenColumn {
        ScreenHeader("Library", "Recordings stored on this device.")
        InfoCard(
            title = "No recordings yet",
            body = "Finished takes will appear here as recording.mp4, recording.arec, interactions.json, and capture.json. Recording capture is wired in the Android feature session.",
        )
    }
}

@Composable
private fun ProvidersScreen() {
    ScreenColumn {
        ScreenHeader("AI providers", "Bring your own key. Browsing is offline.")
        InfoCard(
            title = "Bundled catalog",
            body = "332 providers and 10,353 model offerings from models.dev are bundled with the app. Connection testing, Keystore-protected keys, live refresh with rollback, and text/AREC analysis are added on top of this base.",
        )
        InfoCard(
            title = "Privacy",
            body = "Recording stays offline. Only text you explicitly analyze, or an explicit connection test, leaves the device.",
        )
    }
}

@Composable
private fun LinkScreen() {
    ScreenColumn {
        ScreenHeader("Link", "Phone and PC, one channel.")
        InfoCard(
            title = "ADB + LAN with automatic fallback",
            body = "Clopsie Link uses one framed protocol over an ADB loopback tunnel or a paired TLS 1.3 LAN session. It measures both paths and picks the faster, more reliable one for each payload.",
        )
        InfoCard(
            title = "Contract v1",
            body = "Pairing, transfer resume, checksums, recording bundles, and transport scoring are specified in docs/contracts/link-v1.md.",
        )
    }
}

@Composable
private fun SettingsScreen() {
    ScreenColumn {
        ScreenHeader("Settings", "Clopsie 0.1.0 foundation")
        InfoCard(
            title = "Appearance",
            body = "Material You dynamic color is enabled on Android 12+. Material 3 Expressive motion is active for the whole app.",
        )
        InfoCard(
            title = "License",
            body = "Apache-2.0. Clopsie is a fork of Clipy Local, copyright its contributors, with fork-specific work also under Apache-2.0.",
        )
        InfoCard(
            title = "Third-party notices",
            body = "models.dev catalog data is MIT. AndroidX, Jetpack Compose, Material, and Kotlin are Apache-2.0. See THIRD_PARTY_NOTICES.md in the source repository.",
        )
    }
}
