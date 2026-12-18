@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import android.Manifest
import android.content.ContentResolver
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.core.Formats
import org.clopsie.app.link.LinkPreference
import org.clopsie.app.link.LinkProtocol
import org.clopsie.app.link.LinkService
import org.clopsie.app.link.LinkTransferItem
import java.io.File

@Composable
fun LinkScreen(graph: AppGraph) {
    val context = LocalContext.current
    val link = graph.link
    val state by link.state.collectAsStateWithLifecycle()
    val recordings by graph.recordingStore.recordings.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()

    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    var busyAction by remember { mutableStateOf<String?>(null) }
    var fileBusy by remember { mutableStateOf(false) }
    var localMessage by remember { mutableStateOf<String?>(null) }
    var localError by remember { mutableStateOf<String?>(null) }

    var preferenceId by rememberSaveable { mutableStateOf(LinkPreference.AUTO.id) }
    val preference = LinkPreference.fromId(preferenceId)
    var selectedPeerId by rememberSaveable { mutableStateOf<String?>(null) }
    val selectedPeer = state.pairedPeers.firstOrNull { it.id == selectedPeerId } ?: state.pairedPeers.firstOrNull()

    var host by rememberSaveable { mutableStateOf("") }
    var portText by rememberSaveable { mutableStateOf(LinkProtocol.DEFAULT_PORT.toString()) }
    var code by rememberSaveable { mutableStateOf("") }
    var expectedFp by rememberSaveable { mutableStateOf("") }
    var messageBody by remember { mutableStateOf("") }

    val busy = busyAction != null || fileBusy

    fun launchAction(label: String, work: suspend () -> Unit) {
        if (busy) return
        busyAction = label
        localError = null
        scope.launch {
            try {
                work()
            } catch (error: Exception) {
                localError = error.message ?: error.javaClass.simpleName
                localMessage = null
            } finally {
                busyAction = null
            }
        }
    }

    fun fail(text: String) {
        localError = text
        localMessage = null
    }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val peer = selectedPeer
        if (uri == null || peer == null) return@rememberLauncherForActivityResult
        val activePreference = preference
        fileBusy = true
        localError = null
        localMessage = null
        scope.launch {
            val tempFile = File(File(context.cacheDir, "link-outbox").apply { mkdirs() }, "out-${System.currentTimeMillis()}")
            try {
                val (fileName, result) = withContext(Dispatchers.IO) {
                    val resolver = context.contentResolver
                    val name = queryDisplayName(resolver, uri) ?: "shared-file.bin"
                    try {
                        val input = resolver.openInputStream(uri)
                            ?: throw IllegalStateException("Could not open the selected file.")
                        input.use { source ->
                            tempFile.outputStream().use { target -> source.copyTo(target) }
                        }
                        name to link.sendFile(peer.id, name, tempFile, activePreference)
                    } finally {
                        tempFile.delete()
                    }
                }
                localMessage = "Sent $fileName via ${result.transport.id} · ${result.reason}"
            } catch (error: Exception) {
                localError = error.message ?: error.javaClass.simpleName
            } finally {
                fileBusy = false
            }
        }
    }

    LaunchedEffect(state.pairingCode) {
        if (state.pairingCode != null) {
            while (true) {
                nowMs = System.currentTimeMillis()
                delay(1_000)
            }
        } else {
            nowMs = System.currentTimeMillis()
        }
    }

    val displayInfo = localMessage ?: state.lastOperation
    val displayError = localError ?: state.lastOperationError

    ScreenColumn {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BrandWordmark()
            Spacer(Modifier.weight(1f))
            StatusPill(
                label = if (state.serviceActive) "LISTENING :${state.port}" else "SERVICE OFF",
                tone = if (state.serviceActive) PillTone.PRIMARY else PillTone.NEUTRAL,
            )
        }
        ScreenTitle(
            title = "Link",
            subtitle = "Phone and PC, one framed protocol over ADB loopback or pinned TLS 1.3 on your LAN.",
        )
        MessageText(displayInfo)
        MessageText(displayError, isError = true)

        SectionCard(
            title = "Nearby service",
            subtitle = "Optional foreground service keeps the listener on port ${state.port} and advertises " +
                "${LinkProtocol.MDNS_SERVICE} via mDNS. Only pinned, paired devices can send data.",
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    onClick = {
                        localError = null
                        try {
                            if (state.serviceActive) {
                                LinkService.stop(context)
                            } else {
                                if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(
                                        Manifest.permission.POST_NOTIFICATIONS,
                                    ) != PackageManager.PERMISSION_GRANTED
                                ) {
                                    localMessage = "Starting Link service. Allow notifications to see its persistent Stop action."
                                }
                                LinkService.start(context)
                            }
                        } catch (error: Exception) {
                            fail("Could not change the Link service: ${error.message ?: error.javaClass.simpleName}")
                        }
                    },
                ) {
                    Text(if (state.serviceActive) "Stop Link service" else "Start Link service")
                }
                Text(
                    text = if (state.serviceActive) {
                        "Server running. Keep the service on while the other device connects."
                    } else {
                        "Off: no listener, no mDNS, no background network use."
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.weight(1f),
                )
            }
            Text(
                text = "Reachability is honest and best-effort: the phone answers while this foreground service runs. " +
                    "Android battery restrictions or Doze may pause discovery and transfers in the background; " +
                    "open Clopsie or disable battery optimization for dependable background reachability. " +
                    "Android 13+ needs notification permission to show the persistent notification.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (state.serverError != null) {
                MessageText(state.serverError, isError = true)
            }
            if (state.nsdStatus != null) {
                MessageText(state.nsdStatus)
            }
            Text(
                text = "This device: ${state.localDeviceName}",
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                text = "Device id ${state.localDeviceId}",
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                text = "Certificate fingerprint ${state.localFingerprint}",
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (state.localAddresses.isEmpty()) {
                Text(
                    text = "No LAN IPv4 address detected. Use ADB forward tcp:0 tcp:${state.port} from the PC or check Wi-Fi.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                for (address in state.localAddresses) {
                    Text(
                        text = "LAN $address:${state.port}",
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            Text(
                text = "ADB from a PC: adb forward tcp:0 tcp:${state.port}. " +
                    "Outgoing ADB uses a 127.0.0.1:${state.port} loopback candidate when an adb reverse tunnel is available.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        SectionCard(
            title = "Pair a device",
            subtitle = "The host shows a one-time code and fingerprint; TLS 1.3 certificates are exchanged and pinned. " +
                "Unpaired peers are refused before any text or file is accepted.",
        ) {
            val activeCode = state.pairingCode
            if (activeCode != null) {
                Text(
                    text = activeCode,
                    style = MaterialTheme.typography.displaySmall,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace,
                    letterSpacing = 6.sp,
                )
                val remaining = (state.pairingExpiresAtMs - nowMs).coerceAtLeast(0L)
                Text(
                    text = if (remaining > 0L) {
                        "Expires in ${Formats.duration(remaining)} · single use"
                    } else {
                        "Code expired · create a new one"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                Text(
                    text = "No pairing code active yet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (!state.serviceActive) {
                Text(
                    text = "Start the Link service so another device can reach this phone and submit the code.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            FilledTonalButton(onClick = {
                link.createPairingCode()
                localError = null
            }) {
                Text(if (state.pairingCode == null) "Create pairing code" else "New pairing code")
            }
        }

        SectionCard(
            title = "Nearby mDNS peers",
            subtitle = "Discovered on the local network while the Link service is on. Nothing is sent until you pair.",
        ) {
            if (state.discoveredPeers.isEmpty()) {
                Text(
                    text = "No Clopsie peers discovered yet. Use ADB or enter host:port manually if mDNS is blocked.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                state.discoveredPeers.forEach { peer ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(peer.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                            Text(
                                text = "${peer.host}:${peer.port} · fp ${peer.fingerprint.take(16)}…",
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        TextButton(onClick = {
                            host = peer.host
                            portText = peer.port.toString()
                            expectedFp = peer.fingerprint
                            localMessage = "Filled pairing fields for ${peer.name}. Enter the code shown on the other device."
                            localError = null
                        }) {
                            Text("Use")
                        }
                    }
                }
            }
        }

        SectionCard(
            title = "Pair manually",
            subtitle = "Enter the other device's host:port and its one-time code. Fingerprint is optional if mDNS supplied it.",
        ) {
            OutlinedTextField(
                value = host,
                onValueChange = { host = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("Host or IP") },
                placeholder = { Text("192.168.1.20 or 127.0.0.1") },
                singleLine = true,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = portText,
                    onValueChange = { value -> portText = value.filter { it.isDigit() }.take(5) },
                    modifier = Modifier.weight(1f),
                    label = { Text("Port") },
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                )
                OutlinedTextField(
                    value = expectedFp,
                    onValueChange = { expectedFp = it },
                    modifier = Modifier.weight(2f),
                    label = { Text("Fingerprint (optional)") },
                    singleLine = true,
                )
            }
            OutlinedTextField(
                value = code,
                onValueChange = { value -> code = value.filter { it.isDigit() }.take(8) },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("Pairing code") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            )
            Button(
                onClick = {
                    val port = portText.toIntOrNull()
                    if (host.isBlank() || port == null || port !in 1..65535 || code.isBlank()) {
                        fail("Enter a host, a valid port, and the pairing code.")
                    } else {
                        launchAction("pair") {
                            val peer = withContext(Dispatchers.IO) {
                                link.pairPeer(host, port, code, expectedFp.takeIf { it.isNotBlank() })
                            }
                            host = ""
                            code = ""
                            expectedFp = ""
                            selectedPeerId = peer.id
                            localMessage = "Paired with ${peer.name}. Certificate pin saved."
                        }
                    }
                },
                enabled = !busy,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (busyAction == "pair") "Pairing…" else "Pair with code")
            }
        }

        SectionCard(
            title = "Paired peers",
            subtitle = "Fingerprints are pinned. Revoking removes the peer and closes its live sessions.",
        ) {
            if (state.pairedPeers.isEmpty()) {
                Text(
                    text = "No paired devices yet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            state.pairedPeers.forEach { peer ->
                val selected = selectedPeer?.id == peer.id
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = MaterialTheme.shapes.large,
                    colors = CardDefaults.cardColors(
                        containerColor = if (selected) {
                            MaterialTheme.colorScheme.secondaryContainer
                        } else {
                            MaterialTheme.colorScheme.surfaceContainerHigh
                        },
                    ),
                ) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = peer.name,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.Bold,
                                )
                                Text(
                                    text = "${peer.platform} ${peer.version} · ${peer.endpointLabel()}" +
                                        (peer.lastTransport?.let { " · last $it" } ?: ""),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            FilterChip(
                                selected = selected,
                                onClick = { selectedPeerId = peer.id },
                                label = { Text(if (selected) "Selected" else "Select") },
                            )
                        }
                        Text(
                            text = "Pinned fp ${peer.fingerprint.take(16)}…${peer.fingerprint.takeLast(8)}",
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            FilledTonalButton(
                                onClick = {
                                    launchAction("measure-${peer.id}") {
                                        withContext(Dispatchers.IO) { link.measurePeer(peer.id) }
                                        localMessage = "Measured transports for ${peer.name}."
                                    }
                                },
                                enabled = !busy,
                            ) {
                                Text(if (busyAction == "measure-${peer.id}") "Probing…" else "Measure transports")
                            }
                            TextButton(
                                onClick = {
                                    link.forgetPeer(peer.id)
                                    if (selectedPeerId == peer.id) selectedPeerId = null
                                    localMessage = "Removed ${peer.name}."
                                    localError = null
                                },
                                enabled = !busy,
                            ) {
                                Text("Remove")
                            }
                        }
                    }
                }
            }
            if (selectedPeer != null && state.measuredPeerId == selectedPeer.id && state.measurements.isNotEmpty()) {
                Text(
                    text = "Transport probe for ${selectedPeer.name}",
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = FontWeight.SemiBold,
                )
                state.measurements.forEach { measurement ->
                    val available = measurement.available
                    val latency = measurement.latencyMs
                    Text(
                        text = if (available) {
                            "${measurement.endpoint.kind.id.uppercase()} · ${measurement.endpoint.host}:${measurement.endpoint.port} · " +
                                "${latency?.toInt() ?: 0} ms · ${measurement.failures} recent failures"
                        } else {
                            "${measurement.endpoint.kind.id.uppercase()} · ${measurement.endpoint.host}:${measurement.endpoint.port} · " +
                                "unavailable (${measurement.error ?: "no route"})"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (available) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
                    )
                }
            }
        }

        SectionCard(
            title = "Send text, file, or recording",
            subtitle = if (selectedPeer != null) {
                "Target: ${selectedPeer.name} · transport preference: ${preferenceLabel(preference)}"
            } else {
                "Pair a device first, then choose it above."
            },
        ) {
            ChoiceChips(
                options = LinkPreference.entries.toList(),
                selected = preference,
                label = { preferenceLabel(it) },
                onSelect = { preferenceId = it.id },
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                text = "Auto scores each candidate: small payloads prefer the lowest latency, files and bundles prefer " +
                    "throughput and penalize failures in the last 5 minutes; the chosen path is sticky and retries resume " +
                    "from the receiver's accepted offset on the other transport.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                FilledTonalButton(
                    onClick = {
                        val peer = selectedPeer
                        if (peer == null) {
                            fail("Pair and select a device first.")
                        } else {
                            launchAction("send-recording") {
                                val result = withContext(Dispatchers.IO) {
                                    link.sendLatestRecording(peer.id, preference)
                                }
                                localMessage = "Sent recording bundle via ${result.transport.id} · ${result.reason}"
                            }
                        }
                    },
                    enabled = selectedPeer != null && !busy && recordings.isNotEmpty(),
                ) {
                    Text(if (busyAction == "send-recording") "Sending bundle…" else "Send latest recording")
                }
                OutlinedButton(
                    onClick = {
                        if (selectedPeer == null) fail("Pair and select a device first.") else filePicker.launch(arrayOf("*/*"))
                    },
                    enabled = selectedPeer != null && !busy,
                ) {
                    Text(if (fileBusy) "Copying file…" else "Send file")
                }
            }
            if (recordings.isEmpty()) {
                Text(
                    text = "No recording in Library yet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            OutlinedTextField(
                value = messageBody,
                onValueChange = { messageBody = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("Text message") },
                placeholder = { Text("Short text up to 64 KiB") },
                singleLine = false,
            )
            Button(
                onClick = {
                    val peer = selectedPeer
                    if (peer == null) {
                        fail("Pair and select a device first.")
                    } else if (messageBody.isBlank()) {
                        fail("Type a message first.")
                    } else {
                        val body = messageBody
                        launchAction("send-text") {
                            val result = withContext(Dispatchers.IO) {
                                link.sendText(peer.id, body, preference)
                            }
                            messageBody = ""
                            localMessage = "Sent text via ${result.transport.id} · ${result.reason}"
                        }
                    }
                },
                enabled = selectedPeer != null && !busy && messageBody.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (busyAction == "send-text") "Sending text…" else "Send text")
            }
        }

        SectionCard(
            title = "Transfers",
            subtitle = "Incoming text and files from paired PCs arrive while the Link service is on. Received files are " +
                "verified by SHA-256, renamed on conflict, and committed from .part files in app storage " +
                "(link/inbox; bundles/<bundleId>/). PC-initiated pull is not a protocol v1 request type; PCs can push " +
                "files here and Android can push recordings to a PC listener.",
        ) {
            if (state.transfers.isEmpty()) {
                Text(
                    text = "No transfers yet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            state.transfers.take(10).forEach { item ->
                TransferRow(item)
            }
        }

        SectionCard(
            title = "Messages",
            subtitle = "Short text exchanged with paired devices.",
        ) {
            if (state.messages.isEmpty()) {
                Text(
                    text = "No messages yet.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            state.messages.take(20).forEach { message ->
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = "${if (message.direction == "incoming") "From" else "To"} ${message.peerName} · " +
                            Formats.localDateTime(message.sentAtMs),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        text = message.body,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }
    }
}

@Composable
private fun TransferRow(item: LinkTransferItem) {
    val fraction = if (item.totalBytes > 0L) {
        (item.bytesDone.toFloat() / item.totalBytes.toFloat()).coerceIn(0f, 1f)
    } else {
        0f
    }
    Column(
        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = item.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            StatusPill(
                label = item.status.uppercase(),
                tone = when (item.status) {
                    "completed" -> PillTone.PRIMARY
                    "failed" -> PillTone.ERROR
                    else -> PillTone.TERTIARY
                },
            )
        }
        if (item.status == "active") {
            LinearProgressIndicator(
                progress = { fraction },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        Text(
            text = "${item.direction} · ${Formats.bytes(item.bytesDone)} / ${Formats.bytes(item.totalBytes)}" +
                (item.transport?.let { " · $it" } ?: "") +
                (item.message?.let { " · $it" } ?: ""),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

private fun preferenceLabel(preference: LinkPreference): String = when (preference) {
    LinkPreference.AUTO -> "Auto"
    LinkPreference.ADB -> "ADB loopback"
    LinkPreference.LAN -> "LAN"
}

private fun queryDisplayName(resolver: ContentResolver, uri: Uri): String? = try {
    var result: String? = null
    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
            val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (index >= 0) result = cursor.getString(index)
        }
    }
    result?.substringAfterLast('/')?.substringAfterLast('\\')?.takeIf { it.isNotBlank() }
} catch (_: Exception) {
    null
}
