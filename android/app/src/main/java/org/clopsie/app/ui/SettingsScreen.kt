@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.agentbridge.AgentBridgeService
import org.clopsie.app.agentbridge.BridgeDisclaimer
import org.clopsie.app.agentbridge.BridgeProtocol
import org.clopsie.app.bridge.BridgeState
import org.clopsie.app.core.Formats
import org.clopsie.app.interactions.InteractionAccessibilityService
import org.clopsie.app.link.sanitizeDisplayText
import org.clopsie.app.ui.power.PowerPanelScreen
import org.clopsie.app.privilege.BackendResolver
import org.clopsie.app.privilege.RecordingBackendPreference
import org.clopsie.app.privilege.RootStatusKind
import org.clopsie.app.privilege.ShizukuStatus
import org.clopsie.app.recording.RecordingProfile
import org.clopsie.app.settings.ThemeMode

@Composable
fun SettingsScreen(graph: AppGraph) {
    val context = LocalContext.current
    val settings by graph.settings.settings.collectAsStateWithLifecycle()
    val shizukuStatus by graph.privilege.shizukuStatus.collectAsStateWithLifecycle()
    val rootStatus by graph.privilege.rootStatus.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val dynamicColorSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
    var backendMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var bridgeMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var showPowerPanel by rememberSaveable { mutableStateOf(false) }
    val bridgeState by graph.bridge.state.collectAsStateWithLifecycle()
    val agentBridgeState by graph.agentBridge.state.collectAsStateWithLifecycle()
    val linkState by graph.link.state.collectAsStateWithLifecycle()
    val pairedPeers = linkState.pairedPeers
    val allowedControlFingerprints by graph.agentBridge.controlConsentAllowed.collectAsStateWithLifecycle()
    val disclaimerAcknowledged by graph.agentBridge.disclaimerAcknowledged.collectAsStateWithLifecycle()
    val auditEntries by graph.agentBridge.actionAudit.collectAsStateWithLifecycle()
    if (showPowerPanel) {
        PowerPanelScreen(graph = graph, onBack = { showPowerPanel = false })
        return
    }
    var checkingRoot by remember { mutableStateOf(false) }
    var accessibilityEnabled by remember {
        mutableStateOf(InteractionAccessibilityService.isEnabled(context))
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                accessibilityEnabled = InteractionAccessibilityService.isEnabled(context)
                // Completing the documented flow: the Agent Bridge setting was
                // left on while accessibility was off; returning here after
                // enabling it starts the listener. Enabling accessibility never
                // starts the listener by itself otherwise.
                if (settings.agentBridgeEnabled && accessibilityEnabled && !agentBridgeState.listening) {
                    AgentBridgeService.start(context)
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val effectiveBackend = BackendResolver.resolve(
        settings.recordingBackend,
        shizukuStatus,
        rootStatus,
    )

    LaunchedEffect(Unit) {
        graph.privilege.refreshShizukuAsync()
        // Cached after the first probe; RecordScreen and this screen share it.
        graph.privilege.refreshRoot()
    }

    ScreenList(verticalSpacing = 12.dp) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                BrandWordmark()
                Spacer(Modifier.weight(1f))
                StatusPill("CLOPSIE 0.1.0", PillTone.NEUTRAL)
            }
        }
        item {
            ScreenTitle(
                title = "Settings",
                subtitle = "Appearance, recording defaults, optional privileged backends, and what stays on this device.",
            )
        }

        item {
            SectionCard(
                title = "Power tools",
                subtitle = "Explicit privileged actions with restore lists, auditing, and a persistent kill switch. " +
                    "Not reachable from Link, AI, Agent Bridge, or PC callers.",
            ) {
                val status = when (bridgeState.state) {
                    BridgeState.ACTIVE -> (
                        "Bridge active · " + (if (bridgeState.backendLabel == "root") "Root (UID 0)" else "Shell (UID 2000)")
                        ) to PillTone.PRIMARY
                    BridgeState.STARTING -> "Bridge starting" to PillTone.TERTIARY
                    BridgeState.STOPPING -> "Bridge stopping" to PillTone.TERTIARY
                    BridgeState.KILLED -> "Kill switch used" to PillTone.TERTIARY
                    BridgeState.STOPPED -> if (bridgeState.error != null) "Stopped with error" to PillTone.ERROR else "Off" to PillTone.NEUTRAL
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Status",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(label = status.first.uppercase(), tone = status.second)
                }
                Button(
                    onClick = { showPowerPanel = true },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Open Power tools")
                }
            }
        }

        item {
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
        }

        item {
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
        }

        item {
            SectionCard(
                title = "Recording backend (power user)",
                subtitle = "Optional privileged screenrecord backends next to the standard MediaProjection flow. " +
                    "Auto prefers Shizuku/Sui, then root, then MediaProjection. Explicit Shizuku or Root never falls back silently.",
            ) {
                Text(
                    text = "Preferred backend",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                ChoiceChips(
                    options = RecordingBackendPreference.entries.toList(),
                    selected = settings.recordingBackend,
                    label = { it.label },
                    onSelect = {
                        backendMessage = null
                        graph.settings.setRecordingBackend(it)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    text = settings.recordingBackend.description,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Effective now",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(
                        label = (effectiveBackend?.label ?: "Not ready").uppercase(),
                        tone = when {
                            effectiveBackend == null -> PillTone.ERROR
                            effectiveBackend.isPrivileged -> PillTone.PRIMARY
                            else -> PillTone.NEUTRAL
                        },
                    )
                }
                if (effectiveBackend == null) {
                    Text(
                        text = "The selected backend is not ready. Record will show inline fix actions instead of " +
                            "silently falling back to MediaProjection.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        }

        item {
            SectionCard(
                title = "Interaction capture",
                subtitle = "Optional interaction events in interactions.json while a recording is running. " +
                    "Off by default; nothing is captured outside a recording.",
            ) {
                SettingSwitchRow(
                    title = "Interaction capture",
                    subtitle = "Uses an optional Android accessibility service to record taps, long presses, " +
                        "scrolls, focus changes, and window switches. Never reads clipboard contents or passwords.",
                    checked = settings.interactionCapture,
                    onCheckedChange = { checked ->
                        backendMessage = null
                        graph.settings.setInteractionCapture(checked)
                        if (checked && !accessibilityEnabled) {
                            if (!openAccessibilitySettings(context)) {
                                backendMessage = "No Accessibility settings screen could be opened. Enable " +
                                    "\"Clopsie interaction capture\" in Android Settings > Accessibility."
                            }
                        }
                    },
                )
                val status = when {
                    settings.interactionCapture && accessibilityEnabled ->
                        "ENABLED" to PillTone.PRIMARY
                    settings.interactionCapture ->
                        "NEEDS SYSTEM ACCESS" to PillTone.TERTIARY
                    accessibilityEnabled ->
                        "SERVICE ON · PAUSED" to PillTone.NEUTRAL
                    else -> "OFF" to PillTone.NEUTRAL
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Accessibility service",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(label = status.first, tone = status.second)
                }
                Text(
                    text = when {
                        settings.interactionCapture && accessibilityEnabled ->
                            "Enabled in Clopsie and Android Accessibility. Capture starts with a recording and stops with it."
                        settings.interactionCapture ->
                            "The preference is on, but Android has not enabled Clopsie interaction capture. " +
                                "Open Accessibility settings and turn on \"Clopsie interaction capture\"."
                        accessibilityEnabled ->
                            "The service is enabled in Android settings, but the Clopsie preference is off, so nothing is recorded."
                        else ->
                            "Off. MediaProjection without accessibility or a privileged backend writes 0 events with an honest gap note."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (settings.interactionCapture && !accessibilityEnabled) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
                SettingSwitchRow(
                    title = "Capture text changes (redacted)",
                    subtitle = "Opt-in. Records that text changed with the label \"[redacted]\", never the typed " +
                        "characters. Password fields are always skipped.",
                    checked = settings.interactionTextCapture,
                    onCheckedChange = { graph.settings.setInteractionTextCapture(it) },
                    enabled = settings.interactionCapture,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedButton(
                        onClick = {
                            backendMessage = null
                            if (!openAccessibilitySettings(context)) {
                                backendMessage = "No Accessibility settings screen could be opened."
                            }
                        },
                        modifier = Modifier.weight(1f),
                    ) {
                        Text("Open Accessibility settings")
                    }
                    TextButton(
                        onClick = {
                            accessibilityEnabled = InteractionAccessibilityService.isEnabled(context)
                        },
                    ) {
                        Text("Refresh")
                    }
                }
                Text(
                    text = "When Interaction capture is on and Shizuku or root is ready, Clopsie also reads " +
                        "touchscreen getevent events for raw taps, long presses, swipes, and scrolls, and merges " +
                        "matching accessibility events into one merged event.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        item {
            SectionCard(
                title = "Agent Bridge",
                subtitle = "Remote control for AI agents over a pinned TLS connection that reuses Link pairing. " +
                    "Independent of interaction capture; off by default. Each PC needs its own on-phone " +
                    "remote-control consent; Link file and text transfer never need it.",
            ) {
                SettingSwitchRow(
                    title = "Agent Bridge",
                    subtitle = "Let a paired PC see and control this screen for AI agents. " +
                        "Only PCs paired in Link can connect.",
                    checked = settings.agentBridgeEnabled,
                    onCheckedChange = { checked ->
                        bridgeMessage = null
                        graph.settings.setAgentBridgeEnabled(checked)
                        if (checked) {
                            if (accessibilityEnabled) {
                                AgentBridgeService.start(context)
                            } else {
                                if (!openAccessibilitySettings(context)) {
                                    bridgeMessage = "No Accessibility settings screen could be opened. Enable " +
                                        "\"Clopsie interaction capture\" in Android Settings > Accessibility."
                                } else {
                                    bridgeMessage = "Turn on \"Clopsie interaction capture\" in Android " +
                                        "Accessibility, then return here."
                                }
                            }
                        } else {
                            graph.agentBridge.setSettingEnabled(false)
                            AgentBridgeService.stop(context)
                        }
                    },
                )
                val activePeer = agentBridgeState.controllingPeerName ?: agentBridgeState.connectedPeerName
                val status = when {
                    !settings.agentBridgeEnabled -> "OFF" to PillTone.NEUTRAL
                    !accessibilityEnabled -> "NEEDS SYSTEM ACCESS" to PillTone.ERROR
                    activePeer != null -> "CONNECTED" to PillTone.PRIMARY
                    agentBridgeState.listening -> "LISTENING" to PillTone.PRIMARY
                    else -> "STOPPED" to PillTone.TERTIARY
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Status",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(label = status.first, tone = status.second)
                }
                Text(
                    text = when {
                        !settings.agentBridgeEnabled ->
                            "No listener is running. Nothing leaves this phone."
                        !accessibilityEnabled ->
                            "Open Accessibility settings and turn on \"Clopsie interaction capture\"."
                        activePeer != null ->
                            "Listening for a paired PC. Connected: $activePeer."
                        agentBridgeState.listening ->
                            "Only paired PCs allowed for remote control can connect on port " +
                                "${BridgeProtocol.DEFAULT_PORT}. Passwords are never typed by the bridge, and " +
                                "Clopsie excludes its own screen."
                        else ->
                            "The listener is starting or stopped. Toggle the switch off and on to retry."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = if (settings.agentBridgeEnabled && !accessibilityEnabled) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (settings.agentBridgeEnabled) {
                        OutlinedButton(
                            onClick = {
                                bridgeMessage = null
                                if (!openAccessibilitySettings(context)) {
                                    bridgeMessage = "No Accessibility settings screen could be opened."
                                }
                            },
                            modifier = Modifier.weight(1f),
                        ) {
                            Text("Open Accessibility settings")
                        }
                        TextButton(
                            onClick = {
                                accessibilityEnabled = InteractionAccessibilityService.isEnabled(context)
                            },
                        ) {
                            Text("Refresh")
                        }
                    }
                    if (settings.agentBridgeEnabled && accessibilityEnabled) {
                        Button(
                            onClick = {
                                bridgeMessage = null
                                graph.settings.setAgentBridgeEnabled(false)
                                graph.agentBridge.setSettingEnabled(false)
                                AgentBridgeService.stop(context)
                            },
                        ) {
                            Text("Stop")
                        }
                    }
                }
                Text(
                    text = "Misuse disclaimer",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = BridgeDisclaimer.TEXT,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Disclaimer",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(
                        label = if (disclaimerAcknowledged) "ACKNOWLEDGED" else "NOT ACKNOWLEDGED",
                        tone = if (disclaimerAcknowledged) PillTone.PRIMARY else PillTone.ERROR,
                    )
                }
                SettingSwitchRow(
                    title = "Acknowledge misuse disclaimer",
                    subtitle = if (disclaimerAcknowledged) {
                        "Acknowledged. You can grant remote control to paired PCs below."
                    } else {
                        "Required before any PC can be granted remote control. Turning it off closes live sessions."
                    },
                    checked = disclaimerAcknowledged,
                    onCheckedChange = { checked ->
                        bridgeMessage = null
                        scope.launch {
                            val ok = withContext(Dispatchers.IO) {
                                if (checked) {
                                    graph.agentBridge.acknowledgeDisclaimer()
                                } else {
                                    graph.agentBridge.withdrawDisclaimer()
                                    true
                                }
                            }
                            if (checked && !ok) {
                                bridgeMessage = "Could not save the disclaimer acknowledgement. It is still " +
                                    "not acknowledged."
                            }
                        }
                    },
                )
                Text(
                    text = "Remote control consent",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = "Off by default. A Link pairing made for file or text transfer does not grant " +
                        "remote control. Turning a peer on asks for confirmation in a dialog naming it; " +
                        "turning it off closes its live bridge session immediately.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (pairedPeers.isEmpty()) {
                    Text(
                        text = "No paired PCs yet. Pair a PC in Link first; file and text transfer need no consent.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    pairedPeers.forEach { peer ->
                        val allowed = peer.fingerprint in allowedControlFingerprints
                        val safeName = sanitizeDisplayText(peer.name, maxCodePoints = 80).ifBlank { "Paired PC" }
                        SettingSwitchRow(
                            title = safeName,
                            subtitle = "Pinned fp ${peer.fingerprint.take(16)}… · " +
                                (if (allowed) "Allowed to control this phone" else "Not allowed (default off)"),
                            checked = allowed,
                            enabled = disclaimerAcknowledged,
                            onCheckedChange = { checked ->
                                bridgeMessage = null
                                scope.launch {
                                    withContext(Dispatchers.IO) {
                                        if (checked) {
                                            graph.agentBridge.requestControlConsent(peer.fingerprint)
                                        } else {
                                            graph.agentBridge.revokeControlConsent(peer.fingerprint)
                                        }
                                    }
                                }
                            },
                        )
                    }
                }

                Text(
                    text = "Action audit",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = "Bounded append-only record of timestamps, action, peer, and result/code. " +
                        "Typed text, passwords, and node labels are never recorded.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (auditEntries.isEmpty()) {
                    Text(
                        text = "No audit entries yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        auditEntries.takeLast(20).reversed().forEach { entry ->
                            val result = if (entry.code != null) "${entry.result} · ${entry.code}" else entry.result
                            Text(
                                text = "${Formats.localDateTime(entry.timestampMs)} · ${entry.action} · " +
                                    "${entry.peer} · $result",
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
                OutlinedButton(
                    onClick = {
                        bridgeMessage = null
                        scope.launch {
                            withContext(Dispatchers.IO) { graph.agentBridge.clearActionAudit() }
                        }
                    },
                    enabled = auditEntries.isNotEmpty(),
                    modifier = Modifier.testTag("bridge_audit_clear"),
                ) {
                    Text("Clear audit")
                }

                agentBridgeState.lastError?.let { error ->
                    Text(
                        text = error,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }
        }

        item { MessageText(bridgeMessage, isError = true) }

        item {
            SectionCard(
                title = "Shizuku / Sui / compatible forks",
                subtitle = "Detected only through the Shizuku binder API (Shizuku.pingBinder()), never by package name, " +
                    "so Shizuku, Sui, HSSkyBoy forks and other compatible servers all work.",
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Status",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(
                        label = shizukuStatus.label.uppercase(),
                        tone = when (shizukuStatus) {
                            ShizukuStatus.READY -> PillTone.PRIMARY
                            ShizukuStatus.PERMISSION_NEEDED -> PillTone.TERTIARY
                            ShizukuStatus.NOT_RUNNING -> PillTone.ERROR
                            ShizukuStatus.NOT_DETECTED -> PillTone.NEUTRAL
                        },
                    )
                }
                Text(
                    text = shizukuStatusHelp(shizukuStatus),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "Recommended server: Shizuku-Next (github.com/rushiranpise/Shizuku-Next).\n" +
                        "Alternative server: Shizuku+ (github.com/thejaustin/ShizukuPlus).\n" +
                        "Sui, HSSkyBoy forks and the original Rikka Shizuku remain compatible.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = {
                            backendMessage = null
                            graph.privilege.requestShizukuPermission()
                        },
                        enabled = shizukuStatus == ShizukuStatus.PERMISSION_NEEDED,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(
                            if (shizukuStatus == ShizukuStatus.READY) {
                                "Shizuku permission granted"
                            } else {
                                "Grant Shizuku permission"
                            },
                        )
                    }
                    OutlinedButton(
                        onClick = {
                            backendMessage = null
                            if (!graph.privilege.openShizukuApp()) {
                                backendMessage = "No Shizuku/Sui manager app could be opened. " +
                                    "Start Shizuku-Next, Shizuku+, Sui or your fork manually."
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Open Shizuku / Sui app")
                    }
                    OutlinedButton(
                        onClick = {
                            backendMessage = null
                            if (!openExternalUrl(context, SHIZUKU_NEXT_URL)) {
                                backendMessage = "No browser app could open $SHIZUKU_NEXT_URL"
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Open Shizuku-Next (recommended) on GitHub")
                    }
                    OutlinedButton(
                        onClick = {
                            backendMessage = null
                            if (!openExternalUrl(context, SHIZUKU_PLUS_URL)) {
                                backendMessage = "No browser app could open $SHIZUKU_PLUS_URL"
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Open Shizuku+ (alternative) on GitHub")
                    }
                    TextButton(
                        onClick = {
                            backendMessage = null
                            graph.privilege.refreshShizukuAsync()
                        },
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Refresh Shizuku status")
                    }
                }
            }
        }

        item {
            SectionCard(
                title = "Root (su)",
                subtitle = "Direct root recording runs screenrecord through su -c. Root stays supported alongside Shizuku and Sui.",
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = "Status",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    StatusPill(
                        label = rootStatus.kind.label.uppercase(),
                        tone = when (rootStatus.kind) {
                            RootStatusKind.READY -> PillTone.PRIMARY
                            RootStatusKind.UNKNOWN -> PillTone.NEUTRAL
                            RootStatusKind.NOT_FOUND, RootStatusKind.NOT_ROOT -> PillTone.ERROR
                        },
                    )
                }
                Text(
                    text = rootStatus.detail ?: when (rootStatus.kind) {
                        RootStatusKind.UNKNOWN -> "Not checked yet. Tap Refresh root status to probe su -c id."
                        RootStatusKind.NOT_FOUND -> "No su binary was found in the usual locations or on PATH."
                        RootStatusKind.NOT_ROOT -> "su was found, but it did not return uid=0 in time."
                        RootStatusKind.READY -> "su returned uid=0."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (!rootStatus.suPath.isNullOrBlank()) {
                    Text(
                        text = "su binary: ${rootStatus.suPath}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Button(
                    onClick = {
                        if (!checkingRoot) {
                            checkingRoot = true
                            scope.launch {
                                try {
                                    graph.privilege.refreshRoot(force = true)
                                } finally {
                                    checkingRoot = false
                                }
                            }
                        }
                    },
                    enabled = !checkingRoot,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (checkingRoot) "Checking root…" else "Refresh root status")
                }
            }
        }

        item {
            SectionCard(
                title = "Privileged capture notes",
                subtitle = "What Shizuku and root screenrecord can and cannot do.",
            ) {
                Text(
                    text = "• No microphone track: privileged screenrecord is always silent; capture.json records " +
                        "audio=false and the AREC sidecar explains the gap.\n" +
                        "• Quality: --size and --bit-rate come from the chosen RecordingProfile scaling, with " +
                        "--time-limit 180 seconds.\n" +
                        "• Segments: some Android versions cap a single screenrecord invocation. If one ends on its own " +
                        "after 60 seconds or more while still recording, Clopsie chains recording-part-N.mp4 segments " +
                        "and lists them in capture.json and recording.arec.\n" +
                        "• Storage: root writes into app recordings storage directly; Shizuku shell writes under " +
                        "/sdcard/Movies/Clopsie and copies into app storage. Part 1 is published to Movies/Clopsie.\n" +
                        "• Link: a recording bundle sends recording.mp4 (part 1), any later recording-part-N.mp4 " +
                        "segments, and the AREC sidecars.\n" +
                        "• Raw input: when Interaction capture is on and Shizuku or root is ready during a " +
                        "recording, Clopsie runs getevent -lt only for selected touchscreen devices and maps taps, " +
                        "long presses, swipes, and scrolls to screen coordinates. Accessibility and raw events for " +
                        "the same gesture are merged.\n" +
                        "• Stop: pkill -INT screenrecord, falling back to killall -INT screenrecord.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        item { MessageText(backendMessage, isError = true) }

        item {
            SectionCard(
                title = "Privacy and network",
                subtitle = "No telemetry, ads, or hosted Clopsie service.",
            ) {
                Text(
                    text = "• Recording: MediaProjection + MediaRecorder by default; optional privileged screenrecord " +
                        "through Shizuku/Sui/compatible forks or root (su). Everything is saved locally; privileged " +
                        "captures have no microphone track.\n" +
                        "• AI: catalog browsing is offline. Test connection and Analyze text/AREC run only on tap. " +
                        "Video MP4 is never uploaded.\n" +
                        "• Link: network and mDNS run only while the Link server is on, and only pinned, paired devices " +
                        "can send text or files.\n" +
                        "• Interaction capture: local only and active only during recording; the optional accessibility " +
                        "service never reads clipboard contents or passwords, text changes are opt-in and stored as " +
                        "[redacted], and privileged raw input reads only selected touchscreen devices.\n" +
                        "• API keys: Android Keystore AES-GCM; memory-only fallback when Keystore is unavailable.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        item {
            SectionCard(
                title = "About and notices",
                subtitle = "Clopsie for Android · application ID org.clopsie.app",
            ) {
                Text(
                    text = "License: Apache-2.0 for original Clopsie code.\n" +
                        "Third-party: models.dev catalog data (MIT); Shizuku-API dev.rikka.shizuku:api and " +
                        "dev.rikka.shizuku:provider 13.1.5 (MIT, Copyright (c) 2021 RikkaW); AndroidX, Jetpack Compose, " +
                        "Material, Kotlin, and kotlinx libraries (Apache-2.0). FFmpeg is not bundled with Android.\n" +
                        "Link protocol: version 1 (docs/contracts/link-v1.md).",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

private const val SHIZUKU_NEXT_URL = "https://github.com/rushiranpise/Shizuku-Next"
private const val SHIZUKU_PLUS_URL = "https://github.com/thejaustin/ShizukuPlus"

private fun shizukuStatusHelp(status: ShizukuStatus): String = when (status) {
    ShizukuStatus.NOT_DETECTED ->
        "No Shizuku-compatible binder was detected. Install and start Shizuku-Next (recommended) or " +
            "Shizuku+ (alternative), or use Sui, HSSkyBoy or the original Rikka Shizuku which remain compatible."
    ShizukuStatus.NOT_RUNNING ->
        "The Shizuku binder is not running. Start the server in the manager app (wireless debugging on " +
            "Android 11+, or ADB/root), then refresh."
    ShizukuStatus.PERMISSION_NEEDED ->
        "The binder is running and waiting for permission. Tap Grant Shizuku permission and approve the prompt. " +
            "If no prompt appears, enable Clopsie in the manager app's permitted apps."
    ShizukuStatus.READY ->
        "The binder is running and Clopsie has permission. Shizuku screenrecord is ready (no microphone track)."
}

private fun openAccessibilitySettings(context: Context): Boolean = try {
    val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(intent)
    true
} catch (_: Exception) {
    false
}

private fun openExternalUrl(context: Context, url: String): Boolean = try {
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    context.startActivity(intent)
    true
} catch (_: Exception) {
    false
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
