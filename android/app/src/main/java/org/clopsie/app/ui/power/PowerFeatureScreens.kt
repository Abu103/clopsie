@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui.power

import android.app.KeyguardManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.PowerManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.bridge.ApplyView
import org.clopsie.app.bridge.AuditEntry
import org.clopsie.app.bridge.BridgeException
import org.clopsie.app.bridge.BridgeManager
import org.clopsie.app.bridge.BridgeSessionUi
import org.clopsie.app.bridge.BridgeState
import org.clopsie.app.bridge.JournalEntry
import org.clopsie.app.bridge.JournalState
import org.clopsie.app.bridge.PlanView
import org.clopsie.app.bridge.PlannedOpRequest
import org.clopsie.app.bridge.commands.AppOpEntry
import org.clopsie.app.bridge.commands.AppOpsCatalog
import org.clopsie.app.bridge.commands.CommandBuilders
import org.clopsie.app.bridge.commands.InputScript
import org.clopsie.app.bridge.commands.InputStep
import org.clopsie.app.bridge.commands.PackageDetails
import org.clopsie.app.bridge.commands.PackageSafety
import org.clopsie.app.bridge.commands.PermissionCatalog
import org.clopsie.app.bridge.commands.SafetyDecision
import org.clopsie.app.bridge.redact.Redactor
import org.clopsie.app.bridge.store.BackupMeta
import org.clopsie.app.bridge.store.BackupStore
import org.clopsie.app.bridge.store.ReportMeta
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.clopsie.app.privilege.Finding
import org.clopsie.app.privilege.FindingStatus
import org.clopsie.app.privilege.RootExposureHelper
import org.clopsie.app.ui.MessageText
import org.clopsie.app.ui.PillTone
import org.clopsie.app.ui.ScreenList
import org.clopsie.app.ui.SectionCard
import org.clopsie.app.ui.StatusPill

private fun targetLabel(target: JsonValue.Obj): String {
    val pkg = target.optString("package")
    val permission = target.optString("permission")
    val appOp = target.optString("appOp")
    return when {
        pkg != null && permission != null -> "$pkg · $permission"
        pkg != null && appOp != null -> "$pkg · $appOp"
        pkg != null -> pkg
        else -> Json.stringify(target)
    }
}

private fun applySummary(view: ApplyView): String {
    val builder = StringBuilder()
    builder.append("Result: ${view.status}. ")
    for (item in view.items) {
        builder.append(if (item.ok) "OK " else "Failed ")
        builder.append(item.op)
        builder.append(' ')
        builder.append(targetLabel(item.target))
        if (!item.ok) {
            item.errorCode?.let { builder.append(" (").append(it).append(")") }
            item.message?.let { builder.append(": ").append(it.take(180)) }
        }
        builder.append(". ")
    }
    return builder.toString().trim()
}

private fun applyFailedMessages(view: ApplyView): String {
    val failures = view.items.filter { !it.ok }
    if (failures.isEmpty()) return ""
    return failures.joinToString("\n") { item ->
        val target = targetLabel(item.target)
        val code = item.errorCode ?: "FAILED"
        val message = item.message ?: "Operation failed."
        "$target: $code - $message"
    }
}

// ----------------------------------------------------------------------
// Debloat
// ----------------------------------------------------------------------

@Composable
fun DebloatScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("Debloat", "Disable apps with a restore list and a hard safety blocklist.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }
    val scope = rememberCoroutineScope()
    var filter by rememberSaveable { mutableStateOf("system") }
    var search by rememberSaveable { mutableStateOf("") }
    var selected by remember { mutableStateOf(setOf<String>()) }
    var plan by remember { mutableStateOf<PlanView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val packages = rememberActivePackages(bridge, session, filter)
    LaunchedEffect(filter) { selected = emptySet() }
    val filtered = packages.filter { search.isBlank() || it.packageName.contains(search.trim(), ignoreCase = true) }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Debloat", "Disabled apps stay installed and can be re-enabled from Restore lists.", onBack) }
        item {
            SectionCard(title = "Choose apps", subtitle = "No package is selected by default. Hard-blocked packages cannot be chosen.") {
                PackageFilterChips(filter, onFilter = { filter = it })
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    label = { Text("Search packages") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    text = "Disabling does not free storage, and OTA updates can re-enable packages. Blocked rows are skipped.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        items(filtered, key = { it.packageName }) { pkg ->
            val decision = PackageSafety.check(pkg.packageName)
            val blocked = decision is SafetyDecision.Blocked
            val badge = when (decision) {
                is SafetyDecision.Blocked -> "BLOCKED"
                is SafetyDecision.SoftBlocked -> "CAREFUL"
                is SafetyDecision.Allowed -> null
            }
            val tone = if (decision is SafetyDecision.Blocked) PillTone.ERROR else PillTone.TERTIARY
            val detail = when (decision) {
                is SafetyDecision.Blocked -> decision.reason
                is SafetyDecision.SoftBlocked -> decision.reason
                is SafetyDecision.Allowed -> null
            }
            PackageRow(
                packageName = pkg.packageName,
                selected = pkg.packageName in selected,
                enabled = !blocked,
                onToggle = { checked ->
                    selected = if (checked) selected + pkg.packageName else selected - pkg.packageName
                },
                badge = badge,
                badgeTone = tone,
                detail = detail,
            )
        }
        item {
            Button(
                onClick = {
                    val ops = selected.map { pkg ->
                        PlannedOpRequest(
                            "package.setEnabled",
                            buildJson {
                                put("package", pkg)
                                put("state", "disabled")
                            },
                        )
                    }
                    scope.launch {
                        busy = true
                        message = null
                        try {
                            plan = bridge.plan(ops)
                            dialogError = null
                        } catch (error: BridgeException) {
                            message = "${error.code}: ${error.message}"
                        } finally {
                            busy = false
                        }
                    }
                },
                enabled = selected.isNotEmpty() && !busy,
                modifier = Modifier.fillMaxWidth(),
            ) { Text(if (selected.isEmpty()) "Select at least one app" else "Disable ${selected.size} apps") }
            MessageText(message, isError = true)
        }
    }

    val activePlan = plan
    if (activePlan != null) {
        PlanConfirmDialog(
            plan = activePlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                scope.launch {
                    busy = true
                    dialogError = null
                    try {
                        val view = bridge.apply(activePlan, confirmText)
                        message = applySummary(view)
                        if (view.items.any { it.ok }) selected = emptySet()
                        plan = null
                    } catch (error: BridgeException) {
                        dialogError = "${error.code}: ${error.message}"
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = {
                if (!busy) {
                    plan = null
                    dialogError = null
                }
            },
        )
    }
}

// ----------------------------------------------------------------------
// Permission firewall
// ----------------------------------------------------------------------

@Composable
fun PermissionsScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("Permission firewall", "Grant or revoke runtime permissions with exact flag restore.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }
    val scope = rememberCoroutineScope()
    var filter by rememberSaveable { mutableStateOf("user") }
    var search by rememberSaveable { mutableStateOf("") }
    var selectedPkg by remember { mutableStateOf<String?>(null) }
    var details by remember { mutableStateOf<PackageDetails?>(null) }
    var changes by remember { mutableStateOf(mapOf<String, Boolean>()) }
    var refreshKey by remember { mutableStateOf(0) }
    var plan by remember { mutableStateOf<PlanView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val packages = rememberActivePackages(bridge, session, filter)
    val filtered = packages.filter { search.isBlank() || it.packageName.contains(search.trim(), ignoreCase = true) }
    LaunchedEffect(selectedPkg, refreshKey) {
        val pkg = selectedPkg
        if (pkg == null) {
            details = null
            return@LaunchedEffect
        }
        details = try {
            bridge.loadPermissions(pkg)
        } catch (error: BridgeException) {
            message = "${error.code}: ${error.message}"
            null
        }
    }
    LaunchedEffect(selectedPkg) { changes = emptyMap() }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Permission firewall", "Choose one app, then select the runtime permissions to change.", onBack) }
        item {
            SectionCard(title = "Choose an app", subtitle = "Selection starts empty.") {
                PackageFilterChips(filter, onFilter = {
                    filter = it
                    selectedPkg = null
                })
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    label = { Text("Search packages") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        if (selectedPkg == null) {
            items(filtered.take(120), key = { it.packageName }) { pkg ->
                PackageRow(
                    packageName = pkg.packageName,
                    selected = false,
                    enabled = true,
                    onToggle = { selectedPkg = pkg.packageName },
                )
            }
        }
        val currentDetails = details
        if (selectedPkg != null && currentDetails != null) {
            item {
                SectionCard(title = currentDetails.packageName, subtitle = "Runtime permissions from dumpsys package.") {
                    TextButton(onClick = { selectedPkg = null }) { Text("Choose a different app") }
                }
            }
            val permissions = currentDetails.runtimePermissions.values.sortedBy { it.permission }
            if (permissions.isEmpty()) {
                item { Text("This app reports no runtime permissions.", style = MaterialTheme.typography.bodySmall) }
            }
            items(permissions, key = { it.permission }) { state ->
                val info = PermissionCatalog.info(state.permission)
                val desired = changes[state.permission] ?: state.granted
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Checkbox(
                            checked = desired,
                            enabled = !state.isPolicyFixed,
                            onCheckedChange = { checked ->
                                changes = if (checked == state.granted) {
                                    changes - state.permission
                                } else {
                                    changes + (state.permission to checked)
                                }
                            },
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(text = info.label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                            Text(
                                text = state.permission,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text(
                                text = when {
                                    state.isPolicyFixed -> "Managed by policy (read-only)"
                                    state.isUserFixed -> "Don't ask again"
                                    desired -> "Allowed"
                                    else -> "Denied"
                                },
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                    Text(
                        text = info.description + " " + info.revokeWarning,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            item {
                Button(
                    onClick = {
                        val pkg = currentDetails.packageName
                        val ops = changes.map { (permission, grant) ->
                            PlannedOpRequest(
                                "permission.set",
                                buildJson {
                                    put("package", pkg)
                                    put("permission", permission)
                                    put("grant", grant)
                                },
                            )
                        }
                        scope.launch {
                            busy = true
                            message = null
                            try {
                                plan = bridge.plan(ops)
                                dialogError = null
                            } catch (error: BridgeException) {
                                message = "${error.code}: ${error.message}"
                            } finally {
                                busy = false
                            }
                        }
                    },
                    enabled = changes.isNotEmpty() && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (changes.isEmpty()) "Select at least one change" else "Review ${changes.size} change(s)") }
                MessageText(message, isError = true)
            }
        }
    }

    val activePlan = plan
    if (activePlan != null) {
        PlanConfirmDialog(
            plan = activePlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                scope.launch {
                    busy = true
                    dialogError = null
                    try {
                        val view = bridge.apply(activePlan, confirmText)
                        message = applySummary(view)
                        changes = emptyMap()
                        refreshKey++
                        plan = null
                    } catch (error: BridgeException) {
                        dialogError = "${error.code}: ${error.message}"
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = { if (!busy) { plan = null; dialogError = null } },
        )
    }
}

// ----------------------------------------------------------------------
// App-ops
// ----------------------------------------------------------------------

@Composable
fun AppOpsScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("App-ops", "Change curated app-op modes and verify the device accepted them.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }
    val scope = rememberCoroutineScope()
    var filter by rememberSaveable { mutableStateOf("user") }
    var search by rememberSaveable { mutableStateOf("") }
    var selectedPkg by remember { mutableStateOf<String?>(null) }
    var entries by remember { mutableStateOf<Map<String, AppOpEntry>>(emptyMap()) }
    var pending by remember { mutableStateOf(mapOf<String, String>()) }
    var refreshKey by remember { mutableStateOf(0) }
    var plan by remember { mutableStateOf<PlanView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val packages = rememberActivePackages(bridge, session, filter)
    val filtered = packages.filter { search.isBlank() || it.packageName.contains(search.trim(), ignoreCase = true) }
    LaunchedEffect(selectedPkg, refreshKey) {
        val pkg = selectedPkg
        entries = if (pkg == null) emptyMap() else try {
            bridge.loadAppOps(pkg)
        } catch (error: BridgeException) {
            message = "${error.code}: ${error.message}"
            emptyMap()
        }
    }
    LaunchedEffect(selectedPkg) { pending = emptyMap() }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("App-ops", "Curated ops can be edited. Other ops reported by the device are read-only.", onBack) }
        item {
            SectionCard(title = "Choose an app") {
                PackageFilterChips(filter, onFilter = {
                    filter = it
                    selectedPkg = null
                })
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    label = { Text("Search packages") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        if (selectedPkg == null) {
            items(filtered.take(100), key = { it.packageName }) { pkg ->
                PackageRow(
                    packageName = pkg.packageName,
                    selected = false,
                    enabled = true,
                    onToggle = { selectedPkg = pkg.packageName },
                )
            }
        } else {
            item { TextButton(onClick = { selectedPkg = null }) { Text("Choose a different app") } }
            val distinctEntries = entries.values.distinctBy { AppOpsCatalog.normalize(it.token) }
            val known = AppOpsCatalog.ops.mapNotNull { spec ->
                val entry = distinctEntries.firstOrNull { AppOpsCatalog.normalize(it.token) == spec.op }
                if (entry != null) spec to entry else null
            }
            val unknown = distinctEntries.filter { AppOpsCatalog.find(it.token) == null }
            if (known.isEmpty()) {
                item { Text("No curated ops were reported for this app.", style = MaterialTheme.typography.bodySmall) }
            }
            items(known, key = { it.first.op }) { (spec, entry) ->
                val selectedMode = pending[spec.op] ?: entry.mode.takeIf { it in spec.allowedModes } ?: "default"
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(text = spec.title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold)
                    Text(
                        text = "${spec.category} · ${entry.token} · current ${entry.mode}",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (mode in spec.allowedModes) {
                            if (mode == selectedMode) {
                                Button(onClick = {
                                    pending = if (mode == entry.mode) pending - spec.op else pending + (spec.op to mode)
                                }) { Text(mode) }
                            } else {
                                OutlinedButton(onClick = {
                                    pending = if (mode == entry.mode) pending - spec.op else pending + (spec.op to mode)
                                }) { Text(mode) }
                            }
                        }
                    }
                    Text(
                        text = spec.effect,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (unknown.isEmpty()) {
                item { Text("Other reported ops: none.", style = MaterialTheme.typography.bodySmall) }
            } else {
                item {
                    SectionCard(title = "Other reported ops (read-only)") {
                        for (entry in unknown) {
                            Text(
                                text = "${entry.token}: ${entry.mode}",
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                }
            }
            item {
                Button(
                    onClick = {
                        val pkg = selectedPkg
                        if (pkg != null) {
                            val ops = pending.map { (op, mode) ->
                                PlannedOpRequest(
                                    "appops.set",
                                    buildJson {
                                        put("package", pkg)
                                        put("op", op)
                                        put("mode", mode)
                                    },
                                )
                            }
                            scope.launch {
                                busy = true
                                message = null
                                try {
                                    plan = bridge.plan(ops)
                                    dialogError = null
                                } catch (error: BridgeException) {
                                    message = "${error.code}: ${error.message}"
                                } finally {
                                    busy = false
                                }
                            }
                        }
                    },
                    enabled = pending.isNotEmpty() && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (pending.isEmpty()) "Select at least one change" else "Review ${pending.size} change(s)") }
                MessageText(message, isError = true)
            }
        }
    }

    val activePlan = plan
    if (activePlan != null) {
        PlanConfirmDialog(
            plan = activePlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                scope.launch {
                    busy = true
                    dialogError = null
                    try {
                        val view = bridge.apply(activePlan, confirmText)
                        message = applySummary(view)
                        pending = emptyMap()
                        refreshKey++
                        plan = null
                    } catch (error: BridgeException) {
                        dialogError = "${error.code}: ${error.message}"
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = { if (!busy) { plan = null; dialogError = null } },
        )
    }
}

// ----------------------------------------------------------------------
// Background network
// ----------------------------------------------------------------------

@Composable
fun NetworkScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("Background network", "Data Saver and per-app metered background data policy.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }
    val scope = rememberCoroutineScope()
    var snapshot by remember { mutableStateOf<org.clopsie.app.bridge.NetPolicySnapshot?>(null) }
    var refreshKey by remember { mutableStateOf(0) }
    var filter by rememberSaveable { mutableStateOf("user") }
    var search by rememberSaveable { mutableStateOf("") }
    var selectedPkg by remember { mutableStateOf<String?>(null) }
    var pendingAccess by remember { mutableStateOf<String?>(null) }
    var plan by remember { mutableStateOf<PlanView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val allPackages = rememberActivePackages(bridge, session, "all")
    val packages = rememberActivePackages(bridge, session, filter)
    val filtered = packages.filter { search.isBlank() || it.packageName.contains(search.trim(), ignoreCase = true) }
    LaunchedEffect(session.state, refreshKey) {
        if (session.state == BridgeState.ACTIVE) {
            try {
                snapshot = bridge.loadNetPolicy()
            } catch (error: BridgeException) {
                message = "${error.code}: ${error.message}"
            }
        }
    }
    LaunchedEffect(selectedPkg, snapshot) { pendingAccess = null }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Background network", "Restricts metered background data only. Foreground use, Wi-Fi and OEM restrictions are not controlled here.", onBack) }
        item {
            SectionCard(
                title = "Data Saver (device-wide)",
                subtitle = "Blocks background data on metered networks for most apps. Affects all apps.",
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Data Saver", modifier = Modifier.weight(1f))
                    Switch(
                        checked = snapshot?.restrictBackground == true,
                        enabled = snapshot?.restrictBackground != null && !busy,
                        onCheckedChange = { desired ->
                            scope.launch {
                                busy = true
                                message = null
                                try {
                                    plan = bridge.plan(
                                        listOf(
                                            PlannedOpRequest(
                                                "netpolicy.setGlobal",
                                                buildJson { put("restrictBackground", desired) },
                                            ),
                                        ),
                                    )
                                    dialogError = null
                                } catch (error: BridgeException) {
                                    message = "${error.code}: ${error.message}"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                    )
                }
                MessageText(message, isError = true)
            }
        }
        item {
            SectionCard(
                title = "Per-app background data",
                subtitle = "Default follows Data Saver. Allow in Data Saver whitelists the app; Restrict removes background metered access.",
            ) {
                PackageFilterChips(filter, onFilter = {
                    filter = it
                    selectedPkg = null
                })
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    label = { Text("Search packages") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
        if (selectedPkg == null) {
            items(filtered.take(100), key = { it.packageName }) { pkg ->
                PackageRow(
                    packageName = pkg.packageName,
                    selected = false,
                    enabled = true,
                    onToggle = { selectedPkg = pkg.packageName },
                )
            }
        } else {
            val pkg = selectedPkg ?: ""
            val uid = allPackages.firstOrNull { it.packageName == pkg }?.uid
            val currentAccess = when {
                uid != null && uid in (snapshot?.whitelist ?: emptySet()) -> "whitelist"
                uid != null && uid in (snapshot?.blacklist ?: emptySet()) -> "blacklist"
                else -> "default"
            }
            val shownAccess = pendingAccess ?: currentAccess
            item {
                SectionCard(title = pkg, subtitle = if (uid != null) "UID $uid" else "UID unavailable") {
                    TextButton(onClick = { selectedPkg = null }) { Text("Choose a different app") }
                    Text("Current: $currentAccess", style = MaterialTheme.typography.bodySmall)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((id, label) in listOf(
                            "default" to "Default",
                            "whitelist" to "Allow in Data Saver",
                            "blacklist" to "Restrict background data",
                        )) {
                            if (shownAccess == id) {
                                Button(onClick = { pendingAccess = if (id == currentAccess) null else id }) { Text(label) }
                            } else {
                                OutlinedButton(onClick = { pendingAccess = if (id == currentAccess) null else id }) { Text(label) }
                            }
                        }
                    }
                    Button(
                        onClick = {
                            val access = pendingAccess
                            if (access != null) {
                                scope.launch {
                                    busy = true
                                    message = null
                                    try {
                                        plan = bridge.plan(
                                            listOf(
                                                PlannedOpRequest(
                                                    "netpolicy.setUid",
                                                    buildJson {
                                                        put("package", pkg)
                                                        put("access", access)
                                                    },
                                                ),
                                            ),
                                        )
                                        dialogError = null
                                    } catch (error: BridgeException) {
                                        message = "${error.code}: ${error.message}"
                                    } finally {
                                        busy = false
                                    }
                                }
                            }
                        },
                        enabled = pendingAccess != null && !busy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text(if (pendingAccess == null) "Select an access mode" else "Review change") }
                    MessageText(message, isError = true)
                }
            }
        }
    }

    val activePlan = plan
    if (activePlan != null) {
        PlanConfirmDialog(
            plan = activePlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                scope.launch {
                    busy = true
                    dialogError = null
                    try {
                        val view = bridge.apply(activePlan, confirmText)
                        message = applySummary(view)
                        pendingAccess = null
                        refreshKey++
                        plan = null
                    } catch (error: BridgeException) {
                        dialogError = "${error.code}: ${error.message}"
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = { if (!busy) { plan = null; dialogError = null } },
        )
    }
}

// ----------------------------------------------------------------------
// Backup and restore (root only)
// ----------------------------------------------------------------------

@Composable
fun BackupScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    val capabilities = session.capabilities
    val canBackup = session.state == BridgeState.ACTIVE &&
        capabilities?.rootUid == true &&
        capabilities?.backupRestoreAvailable == true
    if (!canBackup) {
        ScreenList {
            item { PowerHeader("Backup and restore", "Root-only app data backup with staging-first labels and rollback.", onBack) }
            if (session.state != BridgeState.ACTIVE) {
                item { BridgeRequiredCard(onOpenHub) }
            } else {
                item {
                    SectionCard(title = "Root required") {
                        Text(
                            text = capabilities?.backupBlockReason
                                ?: "App data backup needs root (UID 0). The shell bridge cannot read other apps' private data. Start the bridge with root to use this.",
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                }
            }
        }
        return
    }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val backups by bridge.backupStore.backups.collectAsStateWithLifecycle()
    var filter by rememberSaveable { mutableStateOf("user") }
    var search by rememberSaveable { mutableStateOf("") }
    var selected by remember { mutableStateOf(setOf<String>()) }
    var queue by remember { mutableStateOf(listOf<String>()) }
    var backupPlan by remember { mutableStateOf<PlanView?>(null) }
    var restorePlan by remember { mutableStateOf<PlanView?>(null) }
    var restoreMeta by remember { mutableStateOf<BackupMeta?>(null) }
    var deleteMeta by remember { mutableStateOf<BackupMeta?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }
    val packages = rememberActivePackages(bridge, session, filter)
    val filtered = packages.filter { search.isBlank() || it.packageName.contains(search.trim(), ignoreCase = true) }

    LaunchedEffect(queue, session.state) {
        if (session.state == BridgeState.ACTIVE && queue.isNotEmpty() && backupPlan == null && !busy) {
            val pkg = queue.first()
            busy = true
            try {
                val planned = bridge.plan(
                    listOf(PlannedOpRequest("backup.create", buildJson { put("package", pkg) })),
                )
                val estimate = planned.items.firstOrNull()?.before?.optLong("estimatedBytes") ?: 0L
                val free = bridge.backupStore.freeBytes()
                if (estimate > BackupStore.MAX_ARCHIVE_BYTES) {
                    message = "$pkg is larger than the 4 GiB archive limit. Skipped."
                    queue = queue.drop(1)
                } else if (free < estimate + BackupStore.FREE_SPACE_MARGIN_BYTES) {
                    message = "Not enough free space for $pkg: need ${(estimate + BackupStore.FREE_SPACE_MARGIN_BYTES) / (1024 * 1024)} MiB with margin, have ${free / (1024 * 1024)} MiB."
                    queue = queue.drop(1)
                } else {
                    backupPlan = planned
                    dialogError = null
                }
            } catch (error: BridgeException) {
                message = "${error.code}: ${error.message}"
                queue = queue.drop(1)
            } finally {
                busy = false
            }
        }
    }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Backup and restore", "Backups contain passwords and session tokens. They stay in Clopsie's private storage, unencrypted beyond device storage encryption.", onBack) }
        item {
            SectionCard(
                title = "Back up app data",
                subtitle = "Clopsie force-stops each app while copying. External app data, APKs, cache and lib are excluded.",
            ) {
                Text(
                    text = "Keystore-wrapped data restored after a reinstall will not decrypt because the original app signing/Keystore key is gone.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
                Text(
                    text = "A restore has no manual undo. If it is interrupted, Clopsie recovers the previous app data the next time the bridge starts.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                PackageFilterChips(filter, onFilter = {
                    filter = it
                    selected = emptySet()
                })
                OutlinedTextField(
                    value = search,
                    onValueChange = { search = it },
                    label = { Text("Search packages") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        queue = selected.toList()
                        selected = emptySet()
                        message = null
                    },
                    enabled = selected.isNotEmpty() && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (selected.isEmpty()) "Select at least one app" else "Back up ${selected.size} app(s)") }
                if (queue.isNotEmpty()) {
                    Text("Backup queue: ${queue.size} app(s) remaining", style = MaterialTheme.typography.bodySmall)
                }
                MessageText(message, isError = true)
            }
        }
        items(filtered.take(150), key = { it.packageName }) { pkg ->
            PackageRow(
                packageName = pkg.packageName,
                selected = pkg.packageName in selected,
                enabled = !busy,
                onToggle = { checked ->
                    selected = if (checked) selected + pkg.packageName else selected - pkg.packageName
                },
            )
        }
        item {
            SectionCard(title = "Saved backups", subtitle = "Stored only in Clopsie's private app storage. Delete after sharing is done.") {
                if (backups.isEmpty()) {
                    Text("No backups yet.", style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        items(backups, key = { it.id }) { meta ->
            SectionCard(title = meta.packageName, subtitle = "Version ${meta.versionCode} · ${meta.archiveSize / 1024} KiB · ${meta.createdAtMs}") {
                Text(
                    text = "SHA-256 ${meta.sha256.take(16)}… · context ${meta.rootContext}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = {
                            scope.launch {
                                busy = true
                                message = null
                                try {
                                    val planned = bridge.plan(
                                        listOf(
                                            PlannedOpRequest(
                                                "restore.apply",
                                                buildJson {
                                                    put("package", meta.packageName)
                                                    put("archiveSize", meta.archiveSize)
                                                    put("archiveSha256", meta.sha256)
                                                    put("versionCode", meta.versionCode)
                                                },
                                            ),
                                        ),
                                    )
                                    restorePlan = planned
                                    restoreMeta = meta
                                    dialogError = null
                                } catch (error: BridgeException) {
                                    message = "${error.code}: ${error.message}"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                        enabled = !busy,
                    ) { Text("Restore") }
                    OutlinedButton(onClick = { deleteMeta = meta }, enabled = !busy) { Text("Delete") }
                }
            }
        }
    }

    val activeBackupPlan = backupPlan
    if (activeBackupPlan != null) {
        PlanConfirmDialog(
            plan = activeBackupPlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                scope.launch {
                    busy = true
                    dialogError = null
                    try {
                        val view = bridge.apply(activeBackupPlan, confirmText)
                        message = applySummary(view)
                        if (view.status != "ok") message = applyFailedMessages(view).ifBlank { message }
                        backupPlan = null
                        if (view.status == "ok") queue = queue.drop(1) else queue = emptyList()
                    } catch (error: BridgeException) {
                        dialogError = "${error.code}: ${error.message}"
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = {
                if (!busy) {
                    backupPlan = null
                    dialogError = null
                    queue = emptyList()
                }
            },
        )
    }
    val activeRestorePlan = restorePlan
    if (activeRestorePlan != null) {
        PlanConfirmDialog(
            plan = activeRestorePlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                val meta = restoreMeta
                if (meta != null) {
                    scope.launch {
                        busy = true
                        dialogError = null
                        try {
                            val archive = bridge.backupStore.archiveFile(meta)
                            val view = bridge.apply(activeRestorePlan, confirmText, archive)
                            message = applySummary(view)
                            if (view.status != "ok") message = applyFailedMessages(view).ifBlank { message }
                            restorePlan = null
                            restoreMeta = null
                        } catch (error: BridgeException) {
                            dialogError = "${error.code}: ${error.message}"
                        } finally {
                            busy = false
                        }
                    }
                }
            },
            onDismiss = { if (!busy) { restorePlan = null; restoreMeta = null; dialogError = null } },
        )
    }
    val pendingDelete = deleteMeta
    if (pendingDelete != null) {
        AlertDialog(
            onDismissRequest = { deleteMeta = null },
            title = { Text("Delete backup?") },
            text = {
                Column {
                    PowerSensitiveEffect()
                    Text("Delete the backup of ${pendingDelete.packageName} (${pendingDelete.archiveSize / 1024} KiB)? This cannot be undone.")
                }
            },
            confirmButton = {
                Button(onClick = {
                    bridge.backupStore.delete(pendingDelete.id)
                    bridge.appendAudit(
                        op = "backup.delete",
                        result = "ok",
                        target = buildJson { put("package", pendingDelete.packageName) },
                        extra = buildJson { put("size", pendingDelete.archiveSize) },
                        consentTier = "destructive",
                    )
                    message = "Deleted backup for ${pendingDelete.packageName}."
                    deleteMeta = null
                }) { Text("Delete") }
            },
            dismissButton = { TextButton(onClick = { deleteMeta = null }) { Text("Cancel") } },
        )
    }
}

// ----------------------------------------------------------------------
// Logs and crash reports
// ----------------------------------------------------------------------

@Composable
fun LogsScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("Logs and crashes", "On-demand dropbox and logcat collection, redacted before saving.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val reports by bridge.reportStore.reports.collectAsStateWithLifecycle()
    var selectedTags by remember { mutableStateOf(setOf("data_app_crash")) }
    var filterPackage by rememberSaveable { mutableStateOf("") }
    var selectedBuffers by remember { mutableStateOf(setOf("crash", "main", "system")) }
    var logcatLines by rememberSaveable { mutableStateOf("2000") }
    var preview by remember { mutableStateOf<Pair<ReportMeta, String>?>(null) }
    var deleteReport by remember { mutableStateOf<ReportMeta?>(null) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Logs and crashes", "Nothing is captured in the background or uploaded. Reports are redacted line by line before saving.", onBack) }
        item {
            SectionCard(title = "Crash reports (dropbox)", subtitle = "Allowlisted tags only. System app crashes may not be attributable to one package.") {
                for (tag in CommandBuilders.dropboxTags) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(
                            checked = tag in selectedTags,
                            onCheckedChange = { checked ->
                                selectedTags = if (checked) selectedTags + tag else selectedTags - tag
                            },
                        )
                        Text(tag, style = MaterialTheme.typography.bodySmall)
                    }
                }
                OutlinedTextField(
                    value = filterPackage,
                    onValueChange = { filterPackage = it },
                    label = { Text("Optional package filter") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        scope.launch {
                            busy = true
                            message = null
                            var saved = 0
                            try {
                                for (tag in selectedTags) {
                                    val report = bridge.collectDropbox(tag, filterPackage.trim().ifBlank { null })
                                    if (report != null) saved++
                                }
                                message = if (saved == 0) "No matching crash entries were found." else "Saved $saved redacted crash report(s)."
                            } catch (error: BridgeException) {
                                message = "${error.code}: ${error.message}"
                            } finally {
                                busy = false
                            }
                        }
                    },
                    enabled = selectedTags.isNotEmpty() && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (busy) "Collecting…" else "Collect crash reports") }
            }
        }
        item {
            SectionCard(title = "Logcat", subtitle = "Newest lines first. If the app is not running, the crash buffer is filtered by package name (best effort).") {
                for (buffer in CommandBuilders.logcatBuffers) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(
                            checked = buffer in selectedBuffers,
                            onCheckedChange = { checked ->
                                selectedBuffers = if (checked) selectedBuffers + buffer else selectedBuffers - buffer
                            },
                        )
                        Text(buffer, style = MaterialTheme.typography.bodySmall)
                    }
                }
                OutlinedTextField(
                    value = logcatLines,
                    onValueChange = { logcatLines = it.filter { ch -> ch.isDigit() }.take(4) },
                    label = { Text("Max lines (1-5000)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = filterPackage,
                    onValueChange = { filterPackage = it },
                    label = { Text("Optional package filter") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        val lines = logcatLines.toIntOrNull()?.coerceIn(1, 5000) ?: 2000
                        scope.launch {
                            busy = true
                            message = null
                            try {
                                val report = bridge.collectLogcat(
                                    lines,
                                    CommandBuilders.logcatBuffers.filter { it in selectedBuffers },
                                    filterPackage.trim().ifBlank { null },
                                )
                                message = if (report == null) "No matching logcat lines were found." else "Saved redacted logcat report."
                            } catch (error: BridgeException) {
                                message = "${error.code}: ${error.message}"
                            } finally {
                                busy = false
                            }
                        }
                    },
                    enabled = selectedBuffers.isNotEmpty() && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (busy) "Collecting…" else "Collect logcat") }
                MessageText(message, isError = true)
            }
        }
        item {
            SectionCard(title = "Saved reports", subtitle = "Redacted before writing. Share only when you choose.") {
                if (reports.isEmpty()) {
                    Text("No reports saved yet.", style = MaterialTheme.typography.bodySmall)
                }
            }
        }
        items(reports, key = { it.id }) { meta ->
            SectionCard(title = meta.label, subtitle = "${meta.sizeBytes / 1024} KiB · ${Redactor.summarize(meta.redactionCounts)}") {
                if (meta.truncated) {
                    StatusPill("TRUNCATED", PillTone.TERTIARY)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(onClick = {
                        preview = meta to bridge.reportStore.readReport(meta)
                        bridge.appendAudit(
                            op = "report.preview",
                            result = "ok",
                            target = buildJson { put("source", meta.source) },
                        )
                    }) { Text("Preview") }
                    OutlinedButton(onClick = {
                        val shared = shareLocalFile(context, bridge.reportStore.fileFor(meta), "text/plain")
                        bridge.appendAudit(
                            op = "report.share",
                            result = if (shared) "ok" else "error",
                            errorCode = if (shared) null else "SHARE_FAILED",
                            target = buildJson { put("source", meta.source) },
                        )
                        message = if (shared) "Share sheet opened." else "No app could share the report."
                    }) { Text("Share") }
                    TextButton(onClick = { deleteReport = meta }) { Text("Delete") }
                }
            }
        }
    }

    preview?.let { (meta, text) ->
        AlertDialog(
            onDismissRequest = { preview = null },
            title = { Text("Preview · ${meta.label}") },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    PowerSensitiveEffect()
                    Text(
                        text = "Redacted: ${Redactor.summarize(meta.redactionCounts)}" + if (meta.truncated) " · truncated" else "",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Text(
                        text = text.take(8000),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            },
            confirmButton = { TextButton(onClick = { preview = null }) { Text("Close") } },
        )
    }
    deleteReport?.let { meta ->
        AlertDialog(
            onDismissRequest = { deleteReport = null },
            title = { Text("Delete report?") },
            text = {
                Column {
                    PowerSensitiveEffect()
                    Text("Delete ${meta.label}? This cannot be undone.")
                }
            },
            confirmButton = {
                Button(onClick = {
                    bridge.reportStore.delete(meta.id)
                    bridge.appendAudit(
                        op = "report.delete",
                        result = "ok",
                        target = buildJson { put("source", meta.source) },
                        consentTier = "destructive",
                    )
                    message = "Report deleted."
                    deleteReport = null
                }) { Text("Delete") }
            },
            dismissButton = { TextButton(onClick = { deleteReport = null }) { Text("Cancel") } },
        )
    }
}

// ----------------------------------------------------------------------
// Input automation
// ----------------------------------------------------------------------

@Composable
fun InputAutomationScreen(
    bridge: BridgeManager,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("Input automation", "Taps, swipes, ASCII text and navigation keys through the bridge input command.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var steps by remember { mutableStateOf(listOf<InputStep>()) }
    var stepType by rememberSaveable { mutableStateOf("tap") }
    var x1 by rememberSaveable { mutableStateOf("") }
    var y1 by rememberSaveable { mutableStateOf("") }
    var x2 by rememberSaveable { mutableStateOf("") }
    var y2 by rememberSaveable { mutableStateOf("") }
    var duration by rememberSaveable { mutableStateOf("300") }
    var text by rememberSaveable { mutableStateOf("") }
    var keyName by rememberSaveable { mutableStateOf("KEYCODE_BACK") }
    var waitMs by rememberSaveable { mutableStateOf("1000") }
    var plan by remember { mutableStateOf<PlanView?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }

    fun screenReady(): Boolean {
        val power = context.getSystemService(PowerManager::class.java)
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        return power?.isInteractive == true && keyguard?.isKeyguardLocked != true
    }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Input automation", "No Link, AI or saved auto-run scripts. Text content is never logged.", onBack) }
        item {
            SectionCard(title = "Script editor", subtitle = "Max 100 steps, 120 seconds total. Coordinates are checked against the live display.") {
                Text(
                    text = "Scripted taps, swipes, and text act like real input. They can send messages, make purchases, change settings, or delete data, and they cannot be undone.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (type in listOf("tap", "swipe", "text", "key", "wait")) {
                        if (stepType == type) Button(onClick = { stepType = type }) { Text(type) }
                        else OutlinedButton(onClick = { stepType = type }) { Text(type) }
                    }
                }
                when (stepType) {
                    "tap" -> {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(value = x1, onValueChange = { x1 = it.filter(Char::isDigit) }, label = { Text("x") }, singleLine = true, modifier = Modifier.weight(1f))
                            OutlinedTextField(value = y1, onValueChange = { y1 = it.filter(Char::isDigit) }, label = { Text("y") }, singleLine = true, modifier = Modifier.weight(1f))
                        }
                    }
                    "swipe" -> {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(value = x1, onValueChange = { x1 = it.filter(Char::isDigit) }, label = { Text("x1") }, singleLine = true, modifier = Modifier.weight(1f))
                            OutlinedTextField(value = y1, onValueChange = { y1 = it.filter(Char::isDigit) }, label = { Text("y1") }, singleLine = true, modifier = Modifier.weight(1f))
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(value = x2, onValueChange = { x2 = it.filter(Char::isDigit) }, label = { Text("x2") }, singleLine = true, modifier = Modifier.weight(1f))
                            OutlinedTextField(value = y2, onValueChange = { y2 = it.filter(Char::isDigit) }, label = { Text("y2") }, singleLine = true, modifier = Modifier.weight(1f))
                        }
                        OutlinedTextField(value = duration, onValueChange = { duration = it.filter(Char::isDigit) }, label = { Text("Duration ms (1-10000)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    }
                    "text" -> {
                        OutlinedTextField(value = text, onValueChange = { text = it.take(200) }, label = { Text("ASCII text (max 200)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        Text("Only letters, digits, spaces, .,@_:/+- are allowed. Unicode needs the Accessibility backend.", style = MaterialTheme.typography.bodySmall)
                    }
                    "key" -> {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            for (name in InputScript.allowedKeys.keys) {
                                if (keyName == name) Button(onClick = { keyName = name }) { Text(name.removePrefix("KEYCODE_")) }
                                else OutlinedButton(onClick = { keyName = name }) { Text(name.removePrefix("KEYCODE_")) }
                            }
                        }
                    }
                    "wait" -> {
                        OutlinedTextField(value = waitMs, onValueChange = { waitMs = it.filter(Char::isDigit) }, label = { Text("Wait ms (1-5000)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    }
                }
                Button(
                    onClick = {
                        val step = when (stepType) {
                            "tap" -> InputStep("tap", x1 = x1.toIntOrNull(), y1 = y1.toIntOrNull())
                            "swipe" -> InputStep(
                                "swipe",
                                x1 = x1.toIntOrNull(),
                                y1 = y1.toIntOrNull(),
                                x2 = x2.toIntOrNull(),
                                y2 = y2.toIntOrNull(),
                                durationMs = duration.toIntOrNull(),
                            )
                            "text" -> InputStep("text", text = text)
                            "key" -> InputStep("key", keyCode = InputScript.allowedKeys[keyName])
                            else -> InputStep("wait", waitMs = waitMs.toIntOrNull())
                        }
                        if (steps.size >= InputScript.MAX_STEPS) {
                            message = "Script already has the maximum ${InputScript.MAX_STEPS} steps."
                        } else {
                            steps = steps + step
                            message = null
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Add ${stepType} step") }
                if (steps.isNotEmpty()) {
                    for ((index, step) in steps.withIndex()) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = "${index + 1}. ${describeStep(step)}",
                                style = MaterialTheme.typography.bodySmall,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = { steps = steps.filterIndexed { i, _ -> i != index } }) { Text("Remove") }
                        }
                    }
                }
                Button(
                    onClick = {
                        if (!screenReady()) {
                            message = "Screen is off or locked. Unlock the phone and keep the screen on before running a script."
                        } else {
                            scope.launch {
                                busy = true
                                message = null
                                try {
                                    plan = bridge.plan(
                                        listOf(PlannedOpRequest("input.exec", InputScript.toJson(steps))),
                                    )
                                    dialogError = null
                                } catch (error: BridgeException) {
                                    message = "${error.code}: ${error.message}"
                                } finally {
                                    busy = false
                                }
                            }
                        }
                    },
                    enabled = steps.isNotEmpty() && !busy,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (steps.isEmpty()) "Add steps to run a script" else "Run script (${steps.size} steps)") }
                MessageText(message, isError = true)
            }
        }
        item {
            OutlinedButton(
                onClick = { bridge.stop() },
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Stop bridge") }
        }
    }

    val activePlan = plan
    if (activePlan != null) {
        PlanConfirmDialog(
            plan = activePlan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                if (!screenReady()) {
                    dialogError = "Screen is off or locked. Script not run."
                } else {
                    scope.launch {
                        busy = true
                        dialogError = null
                        try {
                            val view = bridge.apply(activePlan, confirmText)
                            message = applySummary(view)
                            if (view.status == "ok") steps = emptyList()
                            plan = null
                        } catch (error: BridgeException) {
                            dialogError = "${error.code}: ${error.message}"
                        } finally {
                            busy = false
                        }
                    }
                }
            },
            onDismiss = { if (!busy) { plan = null; dialogError = null } },
        )
    }
}

private fun describeStep(step: InputStep): String = when (step.type) {
    "tap" -> "tap (${step.x1}, ${step.y1})"
    "swipe" -> "swipe (${step.x1}, ${step.y1}) -> (${step.x2}, ${step.y2}) ${step.durationMs} ms"
    "text" -> "text (${step.text?.length ?: 0} chars)"
    "key" -> "key ${InputScript.keyNameForCode(step.keyCode ?: 0) ?: step.keyCode}"
    "wait" -> "wait ${step.waitMs} ms"
    else -> step.type
}

// ----------------------------------------------------------------------
// Screen-off recording note
// ----------------------------------------------------------------------

@Composable
fun RecordingNoteScreen(onBack: () -> Unit) {
    ScreenList {
        item { PowerHeader("Screen-off recording", "Honest limit: Clopsie does not claim black frames are a recording.", onBack) }
        item {
            SectionCard(title = "Screen-off recording is not supported") {
                Text(
                    text = "When the display is off or the phone is locked, Android stops drawing new frames for screen " +
                        "capture. MediaProjection and root or Shizuku screenrecord then save black or frozen video, and " +
                        "Android 15 QPR1 and newer stop screen projection when the device locks. Clopsie will not pretend this works.",
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
        item {
            SectionCard(title = "Supported alternatives") {
                Text(
                    text = "• Keep the screen on and dim it: keep the phone unlocked and lower brightness while recording. " +
                        "Clopsie's recorder shows a warning if projection stops.\n" +
                        "• Record one app on Android 14 QPR2+: Android's capture prompt can record a single app window. " +
                        "The screen still must stay on and unlocked.\n" +
                        "• Record content on a virtual display: only for app content that the app itself renders into a " +
                        "virtual display surface. Third-party apps cannot be mirrored that way without projection or elevated tooling.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = "Use the Record tab to start a supported recording.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

// ----------------------------------------------------------------------
// Root detection helper (issue #20)
// ----------------------------------------------------------------------

@Composable
fun RootHelperScreen(graph: AppGraph, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var findings by remember { mutableStateOf<List<Finding>>(emptyList()) }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    val refresh: () -> Unit = {
        if (!busy) {
            scope.launch {
                busy = true
                try {
                    val data = withContext(Dispatchers.IO) { graph.rootProbes.collect() }
                    findings = RootExposureHelper.buildReport(data)
                    message = null
                } catch (error: Exception) {
                    message = error.message ?: error.javaClass.simpleName
                } finally {
                    busy = false
                }
            }
        }
    }
    LaunchedEffect(Unit) { refresh() }
    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Root detection helper", "Report only. Clopsie cannot hide root and does not try.", onBack) }
        item {
            SectionCard(title = "About this report") {
                Text(
                    text = "Apps and banking services check for root in different ways. This page lists the traces Clopsie " +
                        "can see on this device so you understand what may trigger those checks. Nothing here changes your device.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = refresh, enabled = !busy) { Text(if (busy) "Checking…" else "Refresh report") }
                    OutlinedButton(onClick = {
                        try {
                            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            clipboard.setPrimaryClip(
                                ClipData.newPlainText("Clopsie root report", RootExposureHelper.formatReport(findings)),
                            )
                            message = "Report copied to clipboard."
                        } catch (_: Exception) {
                            message = "Clipboard is unavailable."
                        }
                    }, enabled = findings.isNotEmpty()) { Text("Copy report") }
                }
                MessageText(message, isError = true)
            }
        }
        val sections = listOf(
            RootExposureHelper.SECTION_ROOT_ACCESS,
            RootExposureHelper.SECTION_MANAGERS,
            RootExposureHelper.SECTION_MOUNTS,
            RootExposureHelper.SECTION_BOOT,
            RootExposureHelper.SECTION_PATHS,
        )
        for (section in sections) {
            val sectionFindings = findings.filter { it.section == section }
            if (sectionFindings.isNotEmpty()) {
                item {
                    SectionCard(title = section) {
                        for (finding in sectionFindings) {
                            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = finding.title,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.weight(1f),
                                    )
                                    StatusPill(
                                        label = finding.status.label.uppercase(),
                                        tone = when (finding.status) {
                                            FindingStatus.DETECTED -> PillTone.ERROR
                                            FindingStatus.NOT_DETECTED -> PillTone.NEUTRAL
                                            FindingStatus.COULD_NOT_CHECK -> PillTone.TERTIARY
                                        },
                                    )
                                }
                                if (finding.evidence.isNotBlank()) {
                                    Text(
                                        text = finding.evidence,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Text(
                                    text = finding.meaning,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
        item {
            SectionCard(title = "What Clopsie cannot do") {
                Text(
                    text = "Play Integrity and hardware-backed attestation are verified by Google and the device's secure " +
                        "hardware. Clopsie cannot defeat them. Hiding root is an ongoing cat-and-mouse game that Magisk " +
                        "DenyList, Shamiko, or similar modules already handle better; Clopsie does not spoof properties, " +
                        "hide apps, or hook other apps.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = "Some checks are private to other apps or blocked by Android's sandbox. \"Not detected\" here " +
                        "does not mean another app sees a clean device.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

// ----------------------------------------------------------------------
// Audit log
// ----------------------------------------------------------------------

@Composable
fun AuditLogScreen(graph: AppGraph, onBack: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val entries by graph.bridge.auditStore.entries.collectAsStateWithLifecycle()
    var filter by rememberSaveable { mutableStateOf("All") }
    var detail by remember { mutableStateOf<AuditEntry?>(null) }
    var exported by remember { mutableStateOf<File?>(null) }
    var clearConfirm by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var verification by remember { mutableStateOf<String>("") }
    // Verify once per composition: re-hashing the whole chain on every new entry
    // made each audit write re-verify the log (issue #53, finding 5).
    LaunchedEffect(Unit) {
        val result = withContext(Dispatchers.IO) { graph.bridge.auditStore.verify() }
        verification = if (result.ok) {
            "Hash chain verified (${result.entries} entries). Root can still alter on-device files."
        } else {
            "Hash chain problem at seq ${result.brokenSeq ?: "?"}: ${result.reason ?: "unknown"}"
        }
    }
    val filtered = entries.filter { matchesFilter(it, filter) }

    ScreenList(verticalSpacing = 10.dp) {
        item { PowerHeader("Audit log", "Append-only hash-chained JSONL. Secrets and typed input text are never logged.", onBack) }
        item {
            SectionCard(title = "Log status") {
                Text(
                    text = verification.ifBlank { "Checking hash chain…" },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = {
                        scope.launch {
                            val file = withContext(Dispatchers.IO) { graph.bridge.exportAudit() }
                            exported = file
                            message = if (file != null) "Exported ${file.name}" else "Export failed."
                        }
                    }) { Text("Export") }
                    OutlinedButton(onClick = {
                        exported?.let { file ->
                            val shared = shareLocalFile(context, file, "application/x-ndjson")
                            message = if (shared) "Share sheet opened." else "Could not share export."
                        } ?: run { message = "Export first." }
                    }, enabled = exported != null) { Text("Share export") }
                    TextButton(onClick = { clearConfirm = true }) { Text("Clear log") }
                }
                MessageText(message, isError = false)
            }
        }
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (name in listOf("All", "Changes", "Denied", "Kills", "Reads")) {
                    if (filter == name) Button(onClick = { filter = name }) { Text(name) }
                    else OutlinedButton(onClick = { filter = name }) { Text(name) }
                }
            }
        }
        items(filtered.take(250), key = { it.seq }) { entry ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "#${entry.seq} ${entry.op} · ${entry.phase} · ${entry.result}",
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.SemiBold,
                    )
                    val pkg = entry.target?.let { target ->
                        (target as? JsonValue.Obj)?.optString("package") ?: (target as? JsonValue.Obj)?.let { Json.stringify(it) }
                    }
                    Text(
                        text = listOfNotNull(
                            pkg,
                            entry.errorCode,
                            entry.ts.take(19).replace('T', ' '),
                        ).joinToString(" · "),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                TextButton(onClick = { detail = entry }) { Text("Details") }
            }
        }
        if (filtered.isEmpty()) {
            item { Text("No audit entries match this filter.", style = MaterialTheme.typography.bodySmall) }
        }
    }

    detail?.let { entry ->
        AlertDialog(
            onDismissRequest = { detail = null },
            title = { Text("Audit #${entry.seq} · ${entry.op}") },
            text = {
                Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
                    PowerSensitiveEffect()
                    Text(
                        text = Json.stringify(entry.toJson(), pretty = true),
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            },
            confirmButton = { TextButton(onClick = { detail = null }) { Text("Close") } },
        )
    }
    if (clearConfirm) {
        AlertDialog(
            onDismissRequest = { clearConfirm = false },
            title = { Text("Clear audit log?") },
            text = {
                Column {
                    PowerSensitiveEffect()
                    Text("Delete all local audit entries? This cannot be undone, and a new entry records the clear.")
                }
            },
            confirmButton = {
                Button(onClick = {
                    scope.launch {
                        val ok = withContext(Dispatchers.IO) { graph.bridge.clearAudit() }
                        message = if (ok) "Audit log cleared." else "Could not clear the audit log."
                        clearConfirm = false
                    }
                }) { Text("Clear") }
            },
            dismissButton = { TextButton(onClick = { clearConfirm = false }) { Text("Cancel") } },
        )
    }
}

private val readOnlyOps = setOf(
    "packages.list",
    "packages.details",
    "permissions.get",
    "appops.get",
    "netpolicy.get",
    "display.info",
    "audit.export",
)

private fun matchesFilter(entry: AuditEntry, filter: String): Boolean {
    return when (filter) {
        "Changes" -> entry.phase in setOf("intent", "result") && entry.op !in readOnlyOps &&
            !entry.op.startsWith("logs.") && entry.op != "kill_switch" && entry.op != "bridge.stop" &&
            entry.op != "stale_plan" && entry.op != "audit.export" && entry.op != "audit.clear" &&
            !entry.op.startsWith("report.") && !entry.op.startsWith("backup.delete")
        "Denied" -> entry.errorCode != null || entry.result in setOf("error", "stale", "denied", "failed")
        "Kills" -> entry.op == "kill_switch" || entry.op == "bridge.stop"
        "Reads" -> entry.op in readOnlyOps || entry.op.startsWith("logs.") || entry.op.startsWith("audit.") ||
            entry.op.startsWith("report.") || entry.phase == "plan"
        else -> true
    }
}

// ----------------------------------------------------------------------
// Restore lists
// ----------------------------------------------------------------------

@Composable
fun RestoreListsScreen(
    graph: AppGraph,
    session: BridgeSessionUi,
    onBack: () -> Unit,
    onOpenHub: () -> Unit,
) {
    val bridge = graph.bridge
    val entries by bridge.journalStore.entries.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    var activePlan by remember { mutableStateOf<PlanView?>(null) }
    var activeEntry by remember { mutableStateOf<JournalEntry?>(null) }
    var busy by remember { mutableStateOf(false) }
    var dialogError by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }

    if (session.state != BridgeState.ACTIVE) {
        ScreenList {
            item { PowerHeader("Restore lists", "Undo reversible changes recorded in the app-only journal.", onBack) }
            item { BridgeRequiredCard(onOpenHub) }
        }
        return
    }

    val visible = entries.filter { it.state != JournalState.RESTORED }
    val features = visible.map { it.feature }.distinct().sorted()

    fun undo(entry: JournalEntry, force: Boolean) {
        if (busy) return
        scope.launch {
            busy = true
            message = null
            try {
                val prep = bridge.prepareJournalRestore(entry, force = force)
                when {
                    prep.alreadyRestored -> message = prep.message ?: "Already restored."
                    prep.conflict -> message = prep.message ?: "Current state changed outside Clopsie."
                    prep.plan != null -> {
                        activePlan = prep.plan
                        activeEntry = entry
                        dialogError = null
                    }
                    else -> message = prep.message ?: "Could not prepare restore."
                }
            } catch (error: BridgeException) {
                message = "${error.code}: ${error.message}"
            } finally {
                busy = false
            }
        }
    }

    ScreenList(verticalSpacing = 12.dp) {
        item { PowerHeader("Restore lists", "Entries survive bridge stop and reboot. Restores run as a new audited plan.", onBack) }
        item {
            Text(
                text = "Conflict entries show that the live state differs from what Clopsie applied. Restore anyway re-reads live state first.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            MessageText(message, isError = true)
        }
        if (features.isEmpty()) {
            item { SectionCard(title = "Nothing to restore") { Text("No applied changes are waiting for restore.", style = MaterialTheme.typography.bodySmall) } }
        }
        for (feature in features) {
            val featureEntries = visible.filter { it.feature == feature }.sortedByDescending { it.createdAtMs }
            item {
                SectionCard(title = feature, subtitle = "${featureEntries.size} entry(s)") {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = {
                                if (!busy) {
                                    scope.launch {
                                        busy = true
                                        message = null
                                        val applied = featureEntries.filter { it.state == JournalState.APPLIED }
                                        var restored = 0
                                        var skipped = 0
                                        try {
                                            for (entry in applied) {
                                                val prep = bridge.prepareJournalRestore(entry, force = false)
                                                val plan = prep.plan
                                                if (plan == null) {
                                                    if (prep.alreadyRestored) restored++ else skipped++
                                                    continue
                                                }
                                                if (plan.typedConfirm != null) {
                                                    skipped++
                                                    continue
                                                }
                                                val view = bridge.apply(plan, null)
                                                if (view.items.firstOrNull()?.ok == true) {
                                                    bridge.markJournalRestored(entry.id)
                                                    restored++
                                                } else {
                                                    skipped++
                                                }
                                            }
                                            message = "Restore all: $restored restored" + if (skipped > 0) ", $skipped need individual confirmation or failed." else "."
                                        } catch (error: BridgeException) {
                                            message = "Restore all stopped: ${error.code}: ${error.message}"
                                        } finally {
                                            busy = false
                                        }
                                    }
                                }
                            },
                            enabled = !busy && featureEntries.any { it.state == JournalState.APPLIED },
                        ) { Text("Restore all") }
                    }
                }
            }
            items(featureEntries, key = { it.id }) { entry ->
                SectionCard(
                    title = entry.target?.let { target -> (target as? JsonValue.Obj)?.let { targetLabel(it) } ?: Json.stringify(target) } ?: entry.op,
                    subtitle = "${entry.op} · ${entry.state.id}",
                ) {
                    if (entry.before != null || entry.after != null) {
                        Text(
                            text = "Before: ${entry.before?.let { Json.stringify(it) } ?: "-"}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            text = "After: ${entry.after?.let { Json.stringify(it) } ?: "-"}",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (entry.conflictReason != null) {
                        Text(
                            text = entry.conflictReason,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    when (entry.state) {
                        JournalState.APPLIED -> {
                            Button(onClick = { undo(entry, force = false) }, enabled = !busy) { Text("Undo") }
                        }
                        JournalState.CONFLICT -> {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(onClick = { undo(entry, force = true) }, enabled = !busy) { Text("Restore anyway") }
                            }
                        }
                        JournalState.UNKNOWN -> {
                            Text(
                                text = "Outcome unknown, verify live state. This entry was interrupted before the broker reported a result.",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        JournalState.FAILED -> {
                            Text("This change failed and has no applied state to undo.", style = MaterialTheme.typography.bodySmall)
                        }
                        else -> Unit
                    }
                }
            }
        }
    }

    val plan = activePlan
    if (plan != null) {
        PlanConfirmDialog(
            plan = plan,
            busy = busy,
            dialogError = dialogError,
            onConfirm = { confirmText ->
                val entry = activeEntry
                scope.launch {
                    busy = true
                    dialogError = null
                    try {
                        val view = bridge.apply(plan, confirmText)
                        message = applySummary(view)
                        if (entry != null && view.items.firstOrNull()?.ok == true) {
                            bridge.markJournalRestored(entry.id)
                        }
                        activePlan = null
                        activeEntry = null
                    } catch (error: BridgeException) {
                        dialogError = "${error.code}: ${error.message}"
                    } finally {
                        busy = false
                    }
                }
            },
            onDismiss = { if (!busy) { activePlan = null; activeEntry = null; dialogError = null } },
        )
    }
}
