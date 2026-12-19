@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui.power

import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.io.File
import org.clopsie.app.AppGraph
import org.clopsie.app.bridge.BridgeManager
import org.clopsie.app.bridge.BridgeSessionUi
import org.clopsie.app.bridge.BridgeState
import org.clopsie.app.bridge.JournalEntry
import org.clopsie.app.bridge.PlanView
import org.clopsie.app.bridge.commands.PackageUid
import org.clopsie.app.bridge.store.PowerSettings
import org.clopsie.app.core.Json
import org.clopsie.app.ui.MessageText
import org.clopsie.app.ui.PillTone
import org.clopsie.app.ui.ScreenList
import org.clopsie.app.ui.ScreenTitle
import org.clopsie.app.ui.SectionCard
import org.clopsie.app.ui.StatusPill

enum class PowerRoute {
    GATE,
    HUB,
    DEBLOAT,
    PERMISSIONS,
    APPOPS,
    NETWORK,
    BACKUP,
    LOGS,
    INPUT,
    RECORDING_NOTE,
    ROOT_HELPER,
    AUDIT,
    RESTORE,
}

@Composable
fun PowerPanelScreen(graph: AppGraph, onBack: () -> Unit) {
    PowerSensitiveEffect()
    val session by graph.bridge.state.collectAsStateWithLifecycle()
    val ack by graph.bridge.powerSettings.ackVersion.collectAsStateWithLifecycle()
    var routeName by rememberSaveable { mutableStateOf<String?>(null) }
    val effective = routeName ?: if (ack >= PowerSettings.CURRENT_ACK_VERSION) PowerRoute.HUB.name else PowerRoute.GATE.name
    val route = PowerRoute.entries.firstOrNull { it.name == effective } ?: PowerRoute.HUB
    val navigate: (PowerRoute) -> Unit = { routeName = it.name }
    when (route) {
        PowerRoute.GATE -> GateScreen(
            onAcknowledge = {
                graph.bridge.powerSettings.setAckVersion(PowerSettings.CURRENT_ACK_VERSION)
                navigate(PowerRoute.HUB)
            },
            onBack = onBack,
        )
        PowerRoute.HUB -> HubScreen(
            graph = graph,
            session = session,
            onBack = onBack,
            onNavigate = navigate,
        )
        PowerRoute.DEBLOAT -> DebloatScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.PERMISSIONS -> PermissionsScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.APPOPS -> AppOpsScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.NETWORK -> NetworkScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.BACKUP -> BackupScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.LOGS -> LogsScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.INPUT -> InputAutomationScreen(graph.bridge, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
        PowerRoute.RECORDING_NOTE -> RecordingNoteScreen(onBack = onBack)
        PowerRoute.ROOT_HELPER -> RootHelperScreen(graph, onBack = onBack)
        PowerRoute.AUDIT -> AuditLogScreen(graph, onBack = onBack)
        PowerRoute.RESTORE -> RestoreListsScreen(graph, session, onBack = onBack, onOpenHub = { navigate(PowerRoute.HUB) })
    }
}

@Composable
fun PowerSensitiveEffect() {
    val view = LocalView.current
    DisposableEffect(view) {
        val previousFilter = view.filterTouchesWhenObscured
        view.filterTouchesWhenObscured = true
        var accessibilitySet = false
        if (Build.VERSION.SDK_INT >= 34) {
            try {
                val setter = android.view.View::class.java.getMethod(
                    "setAccessibilityDataSensitive",
                    java.lang.Boolean.TYPE,
                )
                setter.invoke(view, true)
                accessibilitySet = true
            } catch (_: Exception) {
                // API signature unavailable on this build; touch filtering still applies.
            }
        }
        onDispose {
            view.filterTouchesWhenObscured = previousFilter
            if (accessibilitySet) {
                try {
                    android.view.View::class.java.getMethod(
                        "setAccessibilityDataSensitive",
                        java.lang.Boolean.TYPE,
                    ).invoke(view, false)
                } catch (_: Exception) {
                    // ignore
                }
            }
        }
    }
}

@Composable
fun PowerHeader(title: String, subtitle: String, onBack: () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        OutlinedButton(onClick = onBack) { Text("Back") }
        ScreenTitle(title = title, subtitle = subtitle)
    }
}

@Composable
fun BridgeRequiredCard(onOpenHub: () -> Unit) {
    SectionCard(
        title = "Privileged bridge needed",
        subtitle = "The bridge is stopped. Clopsie cannot make privileged changes until you start it.",
    ) {
        Button(onClick = onOpenHub, modifier = Modifier.fillMaxWidth()) {
            Text("Open bridge controls")
        }
    }
}

@Composable
fun GateScreen(onAcknowledge: () -> Unit, onBack: () -> Unit) {
    var checked by rememberSaveable { mutableStateOf(false) }
    ScreenList(verticalSpacing = 16.dp) {
        item { PowerHeader("Power tools", "A warning before any privileged action.", onBack) }
        item {
            SectionCard(
                title = "Power tools",
                subtitle = "These tools use a privileged bridge started only by you.",
            ) {
                Text(
                    text = "Power tools use a privileged bridge to change device settings: disabling apps, changing " +
                        "app permissions and app-ops, restricting background data, scripted taps and typing, and with " +
                        "root, backing up and restoring app data. A wrong change can break apps, hide system settings, " +
                        "or erase app data. Every change is logged. Reversible changes keep a restore entry.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = "The bridge is a safety and audit layer for this app, not isolation from Clopsie's own app UID. " +
                        "On Android 13 and older, overlay and tapjacking protection for confirmation dialogs is best-effort; " +
                        "close untrusted overlays before confirming changes.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = checked, onCheckedChange = { checked = it })
                    Text(
                        text = "I understand these actions can break apps or lose data, and I choose every target myself.",
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
                Button(
                    onClick = onAcknowledge,
                    enabled = checked,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Continue to Power tools")
                }
                TextButton(onClick = onBack, modifier = Modifier.fillMaxWidth()) { Text("Not now") }
            }
        }
    }
}

@Composable
fun HubScreen(
    graph: AppGraph,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onNavigate: (PowerRoute) -> Unit,
) {
    val bridge = graph.bridge
    val active = session.state == BridgeState.ACTIVE
    val capabilities = session.capabilities
    val backendLabel = when (session.backendLabel) {
        "root" -> "Root (UID 0)"
        "shell" -> "Shell (UID 2000)"
        else -> if (session.uid >= 0) "UID ${session.uid}" else ""
    }
    val backupAvailable = active && capabilities?.rootUid == true && capabilities?.backupRestoreAvailable == true
    ScreenList(verticalSpacing = 14.dp) {
        item { PowerHeader("Power tools", "Explicit, audited privileged actions with restore lists.", onBack) }
        item {
            SectionCard(title = "Privileged bridge") {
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
                    when (session.state) {
                        BridgeState.ACTIVE -> StatusPill(
                            label = "${backendLabel.uppercase()} · ${session.transport.ifBlank { "socket" }}".uppercase(),
                            tone = if (capabilities?.rootUid == true) PillTone.PRIMARY else PillTone.TERTIARY,
                        )
                        BridgeState.STARTING -> StatusPill("STARTING", PillTone.TERTIARY)
                        BridgeState.STOPPING -> StatusPill("STOPPING", PillTone.TERTIARY)
                        BridgeState.KILLED -> StatusPill("KILL SWITCH USED", PillTone.ERROR)
                        BridgeState.STOPPED -> StatusPill("STOPPED", PillTone.NEUTRAL)
                    }
                }
                Text(
                    text = when {
                        active -> "The bridge runs only for this session. Root (UID 0) can read and change everything, " +
                            "including app data. Shell (UID 2000) can change packages, permissions, app-ops, network " +
                            "policy, logs, input, and recording, but cannot read app data."
                        session.state == BridgeState.KILLED ->
                            "Bridge stopped. Pending actions were cancelled. Changes already applied are kept in Restore lists."
                        session.state == BridgeState.STARTING ->
                            "Starting the bridge. Approve the root manager or Shizuku prompt on this device."
                        else -> "The bridge is stopped. Clopsie cannot make privileged changes until you start it."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (active && capabilities?.backupRestoreAvailable == false) {
                    Text(
                        text = capabilities.backupBlockReason ?: "App data backup and restore are unavailable on this session.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                if (session.rejectedConnections > 0) {
                    Text(
                        text = "${session.rejectedConnections} rejected connection attempt(s) were turned away by the broker.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (session.state == BridgeState.STARTING) {
                    Text("Starting… you can cancel below.", style = MaterialTheme.typography.bodySmall)
                }
                if (session.state == BridgeState.STOPPED || session.state == BridgeState.KILLED) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = { bridge.startWithRoot() },
                            modifier = Modifier.weight(1f),
                        ) { Text("Start with root (su)") }
                    }
                    OutlinedButton(
                        onClick = { bridge.startWithShizuku() },
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("Start with Shizuku (shell)") }
                }
                if (session.state == BridgeState.STARTING || session.state == BridgeState.ACTIVE || session.state == BridgeState.STOPPING) {
                    Button(
                        onClick = { bridge.stop() },
                        enabled = session.state != BridgeState.STOPPING,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = MaterialTheme.colorScheme.error,
                            contentColor = MaterialTheme.colorScheme.onError,
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(if (session.state == BridgeState.STOPPING) "Stopping…" else "Stop bridge")
                    }
                    Text(
                        text = "Stopping does not undo changes already applied. Restore lists remain available.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                MessageText(session.error, isError = true)
            }
        }
        item {
            HubEntry(
                title = "Restore lists",
                subtitle = "Undo reversible changes with conflict checks.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.RESTORE) },
            )
        }
        item {
            HubEntry(
                title = "Debloat",
                subtitle = "Disable and restore apps with a safety blocklist.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.DEBLOAT) },
            )
        }
        item {
            HubEntry(
                title = "Permission firewall",
                subtitle = "Grant or revoke runtime permissions with flag restore.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.PERMISSIONS) },
            )
        }
        item {
            HubEntry(
                title = "App-ops",
                subtitle = "Change curated app-op modes for camera, mic, location and more.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.APPOPS) },
            )
        }
        item {
            HubEntry(
                title = "Background network",
                subtitle = "Data Saver and per-app background data lists.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.NETWORK) },
            )
        }
        item {
            HubEntry(
                title = "Backup and restore",
                subtitle = "Root-only app data backup with staging, labels and rollback.",
                pill = when {
                    backupAvailable -> "READY"
                    active -> "NEEDS ROOT"
                    else -> "NO BRIDGE"
                },
                tone = when {
                    backupAvailable -> PillTone.PRIMARY
                    active -> PillTone.TERTIARY
                    else -> PillTone.NEUTRAL
                },
                onClick = { onNavigate(PowerRoute.BACKUP) },
            )
        }
        item {
            HubEntry(
                title = "Logs and crashes",
                subtitle = "Dropbox crash reports and logcat, redacted locally.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.LOGS) },
            )
        }
        item {
            HubEntry(
                title = "Input automation",
                subtitle = "Taps, swipes and ASCII text through the input command.",
                pill = if (active) "READY" else "NO BRIDGE",
                tone = if (active) PillTone.PRIMARY else PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.INPUT) },
            )
        }
        item {
            HubEntry(
                title = "Screen-off recording",
                subtitle = "Honest limit: Android stops drawing frames when the screen is off.",
                pill = "NOT SUPPORTED",
                tone = PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.RECORDING_NOTE) },
            )
        }
        item {
            HubEntry(
                title = "Root detection helper",
                subtitle = "Report-only list of root traces. Never hides or spoofs root.",
                pill = "REPORT ONLY",
                tone = PillTone.TERTIARY,
                onClick = { onNavigate(PowerRoute.ROOT_HELPER) },
            )
        }
        item {
            HubEntry(
                title = "Audit log",
                subtitle = "Hash-chained log of intents and results with export.",
                pill = "LOCAL",
                tone = PillTone.NEUTRAL,
                onClick = { onNavigate(PowerRoute.AUDIT) },
            )
        }
        item {
            SectionCard(title = "Power-user acknowledgement") {
                Text(
                    text = "Resetting shows the warning gate again before any action.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                TextButton(
                    onClick = {
                        bridge.powerSettings.resetAck()
                        onNavigate(PowerRoute.GATE)
                    },
                ) { Text("Reset acknowledgement") }
            }
        }
    }
}

@Composable
private fun HubEntry(
    title: String,
    subtitle: String,
    pill: String,
    tone: PillTone,
    onClick: () -> Unit,
) {
    OutlinedButton(onClick = onClick, modifier = Modifier.fillMaxWidth()) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(text = title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                StatusPill(label = pill, tone = tone)
            }
            Text(text = subtitle, style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
fun PlanConfirmDialog(
    plan: PlanView,
    busy: Boolean,
    dialogError: String?,
    onConfirm: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    var confirmText by remember(plan.planId) { mutableStateOf("") }
    val destructive = plan.items.any { it.consentTier == "destructive" }
    val typed = plan.typedConfirm
    val canConfirm = !busy && (typed == null || confirmText == typed)
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("Confirm changes") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                PowerSensitiveEffect()
                Text(text = plan.summary, style = MaterialTheme.typography.bodyMedium)
                for (item in plan.items) {
                    Text(
                        text = "Target: ${item.targetLet()}",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                    )
                    Text(text = item.summary, style = MaterialTheme.typography.bodySmall)
                    Text(
                        text = "Before: ${Json.stringify(item.before)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = "After: ${Json.stringify(item.after)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (destructive) {
                    Text(
                        text = "This action can have side effects that cannot be undone.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
                if (typed != null) {
                    Text(
                        text = "Type \"$typed\" to confirm.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    OutlinedTextField(
                        value = confirmText,
                        onValueChange = { confirmText = it },
                        label = { Text("Confirmation") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions.Default,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                MessageText(dialogError, isError = true)
            }
        },
        confirmButton = {
            Button(
                onClick = { onConfirm(if (typed != null) confirmText else null) },
                enabled = canConfirm,
            ) { Text(if (busy) "Applying…" else "Apply changes") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text("Cancel") }
        },
    )
}

private fun org.clopsie.app.bridge.PlanItemView.targetLet(): String {
    val pkg = target.fields["package"]?.let { (it as? org.clopsie.app.core.JsonValue.Str)?.value }
    if (pkg != null) return pkg
    val permission = target.fields["permission"]?.let { (it as? org.clopsie.app.core.JsonValue.Str)?.value }
    if (permission != null) return permission
    val appOp = target.fields["appOp"]?.let { (it as? org.clopsie.app.core.JsonValue.Str)?.value }
    if (appOp != null) return appOp
    return Json.stringify(target)
}

@Composable
fun rememberActivePackages(bridge: BridgeManager, session: BridgeSessionUi, filter: String): List<PackageUid> {
    var packages by remember { mutableStateOf<List<PackageUid>>(emptyList()) }
    LaunchedEffect(filter, session.state) {
        packages = if (session.state == BridgeState.ACTIVE) {
            try {
                bridge.listPackages(filter)
            } catch (_: Exception) {
                emptyList()
            }
        } else {
            emptyList()
        }
    }
    return packages
}

@Composable
fun PackageFilterChips(filter: String, onFilter: (String) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((id, label) in listOf("user" to "User apps", "system" to "System apps", "all" to "All")) {
            if (filter == id) {
                Button(onClick = { onFilter(id) }) { Text(label) }
            } else {
                OutlinedButton(onClick = { onFilter(id) }) { Text(label) }
            }
        }
    }
}

@Composable
fun PackageRow(
    packageName: String,
    selected: Boolean,
    enabled: Boolean,
    onToggle: (Boolean) -> Unit,
    badge: String? = null,
    badgeTone: PillTone = PillTone.NEUTRAL,
    detail: String? = null,
) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Checkbox(
            checked = selected,
            onCheckedChange = onToggle,
            enabled = enabled,
        )
        Column(modifier = Modifier.weight(1f)) {
            Text(text = packageName, style = MaterialTheme.typography.bodyMedium)
            if (detail != null) {
                Text(
                    text = detail,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        if (badge != null) StatusPill(label = badge, tone = badgeTone)
    }
}

fun shareLocalFile(context: Context, file: File, mimeType: String): Boolean {
    return try {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        context.startActivity(Intent.createChooser(intent, "Share").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (_: Exception) {
        false
    }
}
