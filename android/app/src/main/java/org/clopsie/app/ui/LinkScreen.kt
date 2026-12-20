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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.core.Formats
import org.clopsie.app.link.DiscoveredPeer
import org.clopsie.app.link.LinkInbox
import org.clopsie.app.link.LinkInboxLimits
import org.clopsie.app.link.LinkPreference
import org.clopsie.app.link.LinkProtocol
import org.clopsie.app.link.LinkRuntime
import org.clopsie.app.link.LinkService
import org.clopsie.app.link.LinkTextItem
import org.clopsie.app.link.LinkTransferItem
import org.clopsie.app.link.PairedPeer
import org.clopsie.app.link.PendingIncomingOffer
import java.io.File

/** Saveable pairing form; kept in a holder so typing only recomposes the pair card. */
@Stable
private class PairingFormState(
    host: String = "",
    portText: String = LinkProtocol.DEFAULT_PORT.toString(),
    code: String = "",
    expectedFp: String = "",
    qrPayload: String = "",
) {
    var host by mutableStateOf(host)
    var portText by mutableStateOf(portText)
    var code by mutableStateOf(code)
    var expectedFp by mutableStateOf(expectedFp)
    var qrPayload by mutableStateOf(qrPayload)

    fun applyPeer(peer: DiscoveredPeer) {
        host = peer.host
        portText = peer.port.toString()
        expectedFp = peer.fingerprint
    }

    fun clearAfterPair() {
        host = ""
        code = ""
        expectedFp = ""
        qrPayload = ""
    }

    companion object {
        val Saver = listSaver<PairingFormState, String>(
            save = { listOf(it.host, it.portText, it.code, it.expectedFp, it.qrPayload) },
            restore = { values ->
                PairingFormState(
                    values[0],
                    values[1],
                    values[2],
                    values[3],
                    values.getOrElse(4) { "" },
                )
            },
        )
    }
}

@Composable
fun LinkScreen(graph: AppGraph, onReviewOffer: (() -> Unit)? = null) {
    val context = LocalContext.current
    val link = graph.link
    val scope = rememberCoroutineScope()

    val snapshot = link.state.collectAsStateWithLifecycle()
    val pairedPeers by remember(snapshot) { derivedStateOf { snapshot.value.pairedPeers } }
    val discoveredPeers by remember(snapshot) { derivedStateOf { snapshot.value.discoveredPeers } }
    val messages by remember(snapshot) { derivedStateOf { snapshot.value.messages } }
    val pendingOffers by remember(snapshot) { derivedStateOf { snapshot.value.pendingOffers } }

    var busyAction by remember { mutableStateOf<String?>(null) }
    var fileBusy by remember { mutableStateOf(false) }
    var localMessage by rememberSaveable { mutableStateOf<String?>(null) }
    var localError by rememberSaveable { mutableStateOf<String?>(null) }

    var preferenceId by rememberSaveable { mutableStateOf(LinkPreference.AUTO.id) }
    val preference = LinkPreference.fromId(preferenceId)
    var selectedPeerId by rememberSaveable { mutableStateOf<String?>(null) }
    val selectedPeer = pairedPeers.firstOrNull { it.id == selectedPeerId } ?: pairedPeers.firstOrNull()
    val pairingForm = rememberSaveable(saver = PairingFormState.Saver) { PairingFormState() }

    val busy = busyAction != null || fileBusy

    fun launchAction(label: String, work: suspend () -> Unit) {
        if (busy) return
        busyAction = label
        localError = null
        scope.launch {
            try {
                work()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                localError = error.message ?: error.javaClass.simpleName
                localMessage = null
            } finally {
                busyAction = null
            }
        }
    }

    val fail: (String) -> Unit = { text ->
        localError = text
        localMessage = null
    }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        val currentPeers = link.state.value.pairedPeers
        val peer = currentPeers.firstOrNull { it.id == selectedPeerId } ?: currentPeers.firstOrNull()
        if (uri == null || peer == null) return@rememberLauncherForActivityResult
        val activePreference = preference
        fileBusy = true
        localError = null
        localMessage = null
        scope.launch {
            val tempFile = File(File(context.cacheDir, "link-outbox"), "out-${java.util.UUID.randomUUID()}")
            try {
                val (fileName, result) = withContext(Dispatchers.IO) {
                    tempFile.parentFile?.mkdirs()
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
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                localError = error.message ?: error.javaClass.simpleName
            } finally {
                fileBusy = false
            }
        }
    }

    ScreenList(verticalSpacing = 12.dp) {
        item { LinkHeader(link) }
        item {
            ScreenTitle(
                title = "Link",
                subtitle = "Phone and PC, one framed protocol over ADB loopback or pinned TLS 1.3 on your LAN.",
            )
        }
        item { LinkFeedback(link, localMessage, localError) }

        // The queue overview sits above the fold: offers can arrive from any
        // tab and this section is the way back to a snoozed one.
        if (pendingOffers.isNotEmpty()) {
            item {
                IncomingOffersSection(
                    link = link,
                    offers = pendingOffers,
                    onReviewOffer = onReviewOffer,
                    onMessage = { localMessage = it; localError = null },
                    onError = { localError = it; localMessage = null },
                )
            }
        }

        item {
            NearbyServiceCard(
                link = link,
                context = context,
                onMessage = { localMessage = it; localError = null },
                onError = { localError = it; localMessage = null },
            )
        }

        item {
            PairingCard(
                link = link,
                scope = scope,
                onClearError = { localError = null },
            )
        }

        item {
            SectionCard(
                title = "Nearby mDNS peers",
                subtitle = "Discovered on the local network while the Link service is on. Nothing is sent until you pair.",
            ) {
                if (discoveredPeers.isEmpty()) {
                    Text(
                        text = "No Clopsie peers discovered yet. Use ADB or enter host:port manually if mDNS is blocked.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        items(discoveredPeers, key = { "discovered-${it.serviceName}" }) { peer ->
            DiscoveredPeerCard(
                peer = peer,
                onUse = {
                    pairingForm.applyPeer(peer)
                    localMessage = "Filled pairing fields for ${peer.name}. Enter the code shown on the other device."
                    localError = null
                },
            )
        }

        item {
            PairManualCard(
                form = pairingForm,
                busy = busy,
                busyAction = busyAction,
                onPair = { host, port, code, expectedFp ->
                    launchAction("pair") {
                        val peer = withContext(Dispatchers.IO) {
                            link.pairPeer(host, port, code, expectedFp.takeIf { it.isNotBlank() })
                        }
                        pairingForm.clearAfterPair()
                        selectedPeerId = peer.id
                        localMessage = "Paired with ${peer.name}. Certificate pin verified and SAS confirmed."
                    }
                },
                onPairQr = { qr ->
                    launchAction("pair-qr") {
                        val peer = withContext(Dispatchers.IO) {
                            link.pairPeerWithQr(qr)
                        }
                        pairingForm.clearAfterPair()
                        selectedPeerId = peer.id
                        localMessage = "Paired with ${peer.name}. QR fingerprint verified and SAS confirmed."
                    }
                },
                onInvalid = fail,
            )
        }

        item {
            SectionCard(
                title = "Paired peers",
                subtitle = "Fingerprints are pinned. Revoking removes the peer and closes its live sessions.",
            ) {
                if (pairedPeers.isEmpty()) {
                    Text(
                        text = "No paired devices yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        items(pairedPeers, key = { "peer-${it.id}" }) { peer ->
            val selected = selectedPeer?.id == peer.id
            PairedPeerCard(
                peer = peer,
                selected = selected,
                busy = busy,
                busyAction = busyAction,
                onSelect = { selectedPeerId = peer.id },
                onMeasure = {
                    launchAction("measure-${peer.id}") {
                        withContext(Dispatchers.IO) { link.measurePeer(peer.id) }
                        localMessage = "Measured transports for ${peer.name}."
                    }
                },
                onRemove = {
                    launchAction("forget-${peer.id}") {
                        withContext(Dispatchers.IO) { link.forgetPeer(peer.id) }
                        if (selectedPeerId == peer.id) selectedPeerId = null
                        localMessage = "Removed ${peer.name}."
                        localError = null
                    }
                },
            )
        }
        if (selectedPeer != null) {
            item { MeasurementsSection(link = link, peer = selectedPeer) }
        }

        item {
            SendSection(
                link = link,
                graph = graph,
                selectedPeer = selectedPeer,
                preference = preference,
                onPreferenceChange = { preferenceId = it.id },
                busy = busy,
                busyAction = busyAction,
                fileBusy = fileBusy,
                onLaunchFilePicker = { filePicker.launch(arrayOf("*/*")) },
                launchAction = ::launchAction,
                onFail = fail,
                onMessage = { localMessage = it; localError = null },
            )
        }

        item { TransfersSection(link) }

        item {
            SectionCard(
                title = "Messages",
                subtitle = "Short text exchanged with paired devices.",
            ) {
                if (messages.isEmpty()) {
                    Text(
                        text = "No messages yet.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        items(messages.take(20), key = { "message-${it.id}" }) { message ->
            MessageCard(message)
        }
    }
}

@Composable
private fun LinkHeader(link: LinkRuntime) {
    val snapshot = link.state.collectAsStateWithLifecycle()
    val serviceActive by remember(snapshot) { derivedStateOf { snapshot.value.serviceActive } }
    val port by remember(snapshot) { derivedStateOf { snapshot.value.port } }
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BrandWordmark()
        Spacer(Modifier.weight(1f))
        StatusPill(
            label = if (serviceActive) "LISTENING :$port" else "SERVICE OFF",
            tone = if (serviceActive) PillTone.PRIMARY else PillTone.NEUTRAL,
        )
    }
}

@Composable
private fun LinkFeedback(link: LinkRuntime, localMessage: String?, localError: String?) {
    val snapshot = link.state.collectAsStateWithLifecycle()
    val lastOperation by remember(snapshot) { derivedStateOf { snapshot.value.lastOperation } }
    val lastOperationError by remember(snapshot) { derivedStateOf { snapshot.value.lastOperationError } }
    MessageText(localMessage ?: lastOperation)
    MessageText(localError ?: lastOperationError, isError = true)
}

@Composable
private fun NearbyServiceCard(
    link: LinkRuntime,
    context: Context,
    onMessage: (String) -> Unit,
    onError: (String) -> Unit,
) {
    val snapshot = link.state.collectAsStateWithLifecycle()
    val serviceActive by remember(snapshot) { derivedStateOf { snapshot.value.serviceActive } }
    val port by remember(snapshot) { derivedStateOf { snapshot.value.port } }
    val serverError by remember(snapshot) { derivedStateOf { snapshot.value.serverError } }
    val nsdStatus by remember(snapshot) { derivedStateOf { snapshot.value.nsdStatus } }
    val identityReady by remember(snapshot) { derivedStateOf { snapshot.value.identityReady } }
    val localDeviceName by remember(snapshot) { derivedStateOf { snapshot.value.localDeviceName } }
    val localDeviceId by remember(snapshot) { derivedStateOf { snapshot.value.localDeviceId } }
    val localFingerprint by remember(snapshot) { derivedStateOf { snapshot.value.localFingerprint } }
    val localAddresses by remember(snapshot) { derivedStateOf { snapshot.value.localAddresses } }
    val serviceLimitReached by remember(snapshot) { derivedStateOf { snapshot.value.serviceLimitReached } }
    val serviceLimitMessage by remember(snapshot) { derivedStateOf { snapshot.value.serviceLimitMessage } }
    val adbReversePort by remember(snapshot) { derivedStateOf { snapshot.value.adbReversePort } }
    var notificationsGranted by remember { mutableStateOf(notificationsAllowed(context)) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                notificationsGranted = notificationsAllowed(context)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        notificationsGranted = granted
        try {
            LinkService.start(context)
            onMessage(
                if (granted) {
                    "Link service starting. It stops cleanly if Android's six-hour background limit is reached."
                } else {
                    "Link service starting. Notifications are off, so the persistent Stop action may stay hidden; " +
                        "use Stop here in Clopsie. Incoming-file alerts won't reach you in the background; offers " +
                        "expire after two minutes if you are not looking."
                },
            )
        } catch (error: Exception) {
            onError("Could not start the Link service: ${error.message ?: error.javaClass.simpleName}")
        }
    }

    SectionCard(
        title = "Nearby service",
        subtitle = "Optional foreground service keeps the listener on port $port and advertises " +
            "${LinkProtocol.MDNS_SERVICE} via mDNS. Only paired, pinned devices can send data.",
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Button(
                onClick = {
                    try {
                        if (serviceActive) {
                            LinkService.stop(context)
                        } else {
                            if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(
                                    Manifest.permission.POST_NOTIFICATIONS,
                                ) != PackageManager.PERMISSION_GRANTED
                            ) {
                                permissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            } else {
                                LinkService.start(context)
                            }
                        }
                    } catch (error: Exception) {
                        onError("Could not change the Link service: ${error.message ?: error.javaClass.simpleName}")
                    }
                },
            ) {
                Text(if (serviceActive) "Stop Link service" else "Start Link service")
            }
            Text(
                text = if (serviceActive) {
                    "Server running. Keep the service on while the other device connects."
                } else {
                    "Off: no listener, no mDNS, no background network use."
                },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
            )
        }
        if (serviceLimitReached) {
            MessageText(
                serviceLimitMessage ?: "Link stopped: Android's six-hour background limit was reached. Start Link again to listen.",
                isError = true,
            )
        }
        if (serviceActive && Build.VERSION.SDK_INT >= 33 && !notificationsGranted) {
            // Only the Start flow asks for the permission; this line never launches it.
            Text(
                text = "Notifications are off, so incoming-file alerts won't reach you in the background; " +
                    "offers expire after two minutes if you are not looking.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }
        Text(
            text = "Reachability is honest and best-effort: the phone answers while this foreground service runs. " +
                "Android battery restrictions or Doze may pause discovery and transfers, and Android 15+ limits " +
                "dataSync services to about six hours at a time; when that limit is reached Clopsie stops cleanly " +
                "and you can start it again. On Android 13+, Clopsie asks for notification permission before " +
                "starting so the persistent Stop action is visible.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (serverError != null) {
            MessageText(serverError, isError = true)
        }
        if (nsdStatus != null) {
            MessageText(nsdStatus)
        }
        if (!identityReady) {
            SkeletonLine(height = 18.dp, widthFraction = 0.6f)
            SkeletonLine(widthFraction = 0.85f)
            SkeletonLine(widthFraction = 0.95f)
            Text(
                text = "Preparing Link identity off the main thread…",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            Text(
                text = "This device: $localDeviceName",
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                text = "Device id $localDeviceId",
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Text(
                text = "Certificate fingerprint $localFingerprint",
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (localAddresses.isEmpty()) {
                Text(
                    text = "No LAN IPv4 address detected. Use ADB forward tcp:0 tcp:$port from the PC or check Wi-Fi.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                for (address in localAddresses) {
                    Text(
                        text = "LAN $address:$port",
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        Text(
            text = "From a PC to this phone, Clopsie uses adb forward tcp:0 tcp:$port automatically. " +
                "From this phone to a PC, the PC forwards one phone port to its listener:",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        SelectionContainer {
            Text(
                text = "adb reverse tcp:$adbReversePort tcp:$port",
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurface,
            )
        }
        Text(
            text = "Add -s <serial> if more than one device is connected.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        AdbReversePortField(link = link, storedPort = adbReversePort, onMessage = onMessage, onError = onError)
        Text(
            text = "The PC must use the same number (--reverse-port <port> when it creates the tunnel).",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/**
 * Phone-side ADB reverse port editor. Validation is inline and Save stays
 * disabled until the value parses, is usable, and differs from the stored port.
 */
@Composable
private fun AdbReversePortField(
    link: LinkRuntime,
    storedPort: Int,
    onMessage: (String) -> Unit,
    onError: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var portText by rememberSaveable { mutableStateOf(storedPort.toString()) }
    // Re-seed whenever the stored port changes (a save here or elsewhere).
    LaunchedEffect(storedPort) { portText = storedPort.toString() }

    val parsed = portText.toIntOrNull()
    val problem = parsed?.let { LinkProtocol.reversePortProblem(it) }
    val invalid = parsed != null && problem != null
    val canSave = parsed != null && problem == null && parsed != storedPort
    val supporting: (@Composable () -> Unit)? = if (invalid) {
        {
            Text(
                text = problem.orEmpty(),
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            )
        }
    } else {
        null
    }

    OutlinedTextField(
        value = portText,
        onValueChange = { value ->
            // Digits only; a port is at most five digits.
            if (value.length <= 5 && value.all { it.isDigit() }) portText = value
        },
        label = { Text("Phone-to-PC ADB reverse port") },
        singleLine = true,
        isError = invalid,
        supportingText = supporting,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        modifier = Modifier.fillMaxWidth(),
    )
    FilledTonalButton(
        onClick = {
            val port = parsed ?: return@FilledTonalButton
            scope.launch {
                try {
                    withContext(Dispatchers.IO) { link.setAdbReversePort(port) }
                    onMessage(
                        "Phone-to-PC ADB will use 127.0.0.1:$port. Run the PC command above with the same port.",
                    )
                } catch (error: Exception) {
                    onError(error.message ?: error.javaClass.simpleName)
                }
            }
        },
        enabled = canSave,
    ) {
        Text("Save")
    }
}

@Composable
private fun PairingCard(
    link: LinkRuntime,
    scope: kotlinx.coroutines.CoroutineScope,
    onClearError: () -> Unit,
) {
    val snapshot = link.state.collectAsStateWithLifecycle()
    val pairingCode by remember(snapshot) { derivedStateOf { snapshot.value.pairingCode } }
    val pairingExpiresAtMs by remember(snapshot) { derivedStateOf { snapshot.value.pairingExpiresAtMs } }
    val serviceActive by remember(snapshot) { derivedStateOf { snapshot.value.serviceActive } }
    val lastPairingSas by remember(snapshot) { derivedStateOf { snapshot.value.lastPairingSas } }

    SectionCard(
        title = "Pair a device",
        subtitle = "SPAKE2 pairing: the one-time code is never sent on the wire. TLS 1.3 certificates are " +
            "verified and pinned only after both confirmation MACs succeed; unpaired peers are refused before data.",
    ) {
        if (lastPairingSas != null) {
            Text(
                text = "Last pairing SAS ${lastPairingSas.orEmpty()} was confirmed.",
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.primary,
            )
        }
        if (pairingCode != null) {
            Text(
                text = pairingCode.orEmpty(),
                style = MaterialTheme.typography.displaySmall,
                fontWeight = FontWeight.Black,
                fontFamily = FontFamily.Monospace,
                letterSpacing = 6.sp,
            )
            PairingExpiryText(expiresAtMs = pairingExpiresAtMs)
        } else {
            Text(
                text = "No pairing code active yet.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (!serviceActive) {
            Text(
                text = "Start the Link service so another device can reach this phone and submit the code.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.error,
            )
        }
        FilledTonalButton(onClick = {
            onClearError()
            scope.launch {
                withContext(Dispatchers.IO) { link.createPairingCode() }
            }
        }) {
            Text(if (pairingCode == null) "Create pairing code" else "New pairing code")
        }
    }
}

/** Isolated once-per-second countdown; only this text recomposes while a code is active. */
@Composable
private fun PairingExpiryText(expiresAtMs: Long) {
    val remaining by produceState(
        initialValue = (expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L),
        expiresAtMs,
    ) {
        while (true) {
            value = (expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L)
            if (value <= 0L) break
            delay(1_000)
        }
    }
    Text(
        text = if (remaining > 0L) {
            "Expires in ${Formats.duration(remaining)} · single use"
        } else {
            "Code expired · create a new one"
        },
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

@Composable
private fun DiscoveredPeerCard(peer: DiscoveredPeer, onUse: () -> Unit) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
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
            TextButton(onClick = onUse) {
                Text("Use")
            }
        }
    }
}

@Composable
private fun PairManualCard(
    form: PairingFormState,
    busy: Boolean,
    busyAction: String?,
    onPair: (String, Int, String, String) -> Unit,
    onPairQr: (String) -> Unit,
    onInvalid: (String) -> Unit,
) {
    SectionCard(
        title = "Pair manually",
        subtitle = "SPAKE2 pairing: the code never crosses the wire, and the TLS certificate is checked against " +
            "the fingerprint you enter or the QR carries. Paste a clopsie://pair/v1 QR payload to pair with its secret.",
    ) {
        OutlinedTextField(
            value = form.host,
            onValueChange = { form.host = it },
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
                value = form.portText,
                onValueChange = { value -> form.portText = value.filter { it.isDigit() }.take(5) },
                modifier = Modifier.weight(1f),
                label = { Text("Port") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            )
            OutlinedTextField(
                value = form.expectedFp,
                onValueChange = { form.expectedFp = it },
                modifier = Modifier.weight(2f),
                label = { Text("Fingerprint") },
                placeholder = { Text("64 hex chars (from mDNS/QR)") },
                singleLine = true,
            )
        }
        OutlinedTextField(
            value = form.code,
            onValueChange = { value -> form.code = value.filter { it.isDigit() }.take(8) },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Pairing code") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        )
        OutlinedTextField(
            value = form.qrPayload,
            onValueChange = { form.qrPayload = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Pairing QR payload (optional)") },
            placeholder = { Text("clopsie://pair/v1?...") },
            singleLine = true,
        )
        Button(
            onClick = {
                val port = form.portText.toIntOrNull()
                if (form.host.isBlank() || port == null || port !in 1..65535 || form.code.isBlank()) {
                    onInvalid("Enter a host, a valid port, and the pairing code.")
                } else {
                    onPair(form.host, port, form.code, form.expectedFp)
                }
            },
            enabled = !busy,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (busyAction == "pair") "Pairing…" else "Pair with code")
        }
        OutlinedButton(
            onClick = {
                val payload = form.qrPayload.trim()
                if (payload.isEmpty()) onInvalid("Paste a clopsie://pair/v1 QR payload first.") else onPairQr(payload)
            },
            enabled = !busy && form.qrPayload.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (busyAction == "pair-qr") "Pairing with QR…" else "Pair with QR")
        }
    }
}

@Composable
private fun PairedPeerCard(
    peer: PairedPeer,
    selected: Boolean,
    busy: Boolean,
    busyAction: String?,
    onSelect: () -> Unit,
    onMeasure: () -> Unit,
    onRemove: () -> Unit,
) {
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
                    onClick = onSelect,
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
                    onClick = onMeasure,
                    enabled = !busy,
                ) {
                    Text(if (busyAction == "measure-${peer.id}") "Probing…" else "Measure transports")
                }
                TextButton(
                    onClick = onRemove,
                    enabled = !busy,
                ) {
                    Text("Remove")
                }
            }
        }
    }
}

@Composable
private fun MeasurementsSection(link: LinkRuntime, peer: PairedPeer) {
    val snapshot = link.state.collectAsStateWithLifecycle()
    val measuredPeerId by remember(snapshot) { derivedStateOf { snapshot.value.measuredPeerId } }
    val measurements by remember(snapshot) { derivedStateOf { snapshot.value.measurements } }
    if (measuredPeerId == peer.id && measurements.isNotEmpty()) {
        SectionCard(
            title = "Transport probe for ${peer.name}",
            subtitle = "Recent reachability and latency for each candidate route.",
        ) {
            measurements.forEach { measurement ->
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
}

@Composable
private fun SendSection(
    link: LinkRuntime,
    graph: AppGraph,
    selectedPeer: PairedPeer?,
    preference: LinkPreference,
    onPreferenceChange: (LinkPreference) -> Unit,
    busy: Boolean,
    busyAction: String?,
    fileBusy: Boolean,
    onLaunchFilePicker: () -> Unit,
    launchAction: (String, suspend () -> Unit) -> Unit,
    onFail: (String) -> Unit,
    onMessage: (String) -> Unit,
) {
    val recordings by graph.recordingStore.recordings.collectAsStateWithLifecycle()
    val recordingsLoaded by graph.recordingStore.loaded.collectAsStateWithLifecycle()
    var messageBody by rememberSaveable { mutableStateOf("") }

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
            onSelect = onPreferenceChange,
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
                        onFail("Pair and select a device first.")
                    } else {
                        launchAction("send-recording") {
                            val result = withContext(Dispatchers.IO) {
                                link.sendLatestRecording(peer.id, preference)
                            }
                            onMessage("Sent recording bundle via ${result.transport.id} · ${result.reason}")
                        }
                    }
                },
                enabled = selectedPeer != null && !busy && recordings.isNotEmpty(),
            ) {
                Text(if (busyAction == "send-recording") "Sending bundle…" else "Send latest recording")
            }
            OutlinedButton(
                onClick = {
                    if (selectedPeer == null) onFail("Pair and select a device first.") else onLaunchFilePicker()
                },
                enabled = selectedPeer != null && !busy,
            ) {
                Text(if (fileBusy) "Copying file…" else "Send file")
            }
        }
        if (recordingsLoaded && recordings.isEmpty()) {
            Text(
                text = "No recording in Library yet.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else if (!recordingsLoaded) {
            SkeletonLine(widthFraction = 0.5f)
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
                    onFail("Pair and select a device first.")
                } else if (messageBody.isBlank()) {
                    onFail("Type a message first.")
                } else {
                    val body = messageBody
                    launchAction("send-text") {
                        val result = withContext(Dispatchers.IO) {
                            link.sendText(peer.id, body, preference)
                        }
                        messageBody = ""
                        onMessage("Sent text via ${result.transport.id} · ${result.reason}")
                    }
                }
            },
            enabled = selectedPeer != null && !busy && messageBody.isNotBlank(),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (busyAction == "send-text") "Sending text…" else "Send text")
        }
    }
}

@Composable
private fun IncomingOffersSection(
    link: LinkRuntime,
    offers: List<PendingIncomingOffer>,
    onReviewOffer: (() -> Unit)? = null,
    onMessage: (String) -> Unit,
    onError: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    SectionCard(
        title = "Incoming offers",
        subtitle = "Nothing is saved until you accept. Unanswered offers are declined after two minutes; " +
            "transfers over ${Formats.bytes(LinkInboxLimits.DEFAULT_MAX_TRANSFER_BYTES)} or without free space are rejected.",
    ) {
        if (onReviewOffer != null) {
            // The modal for the oldest offer is snoozed; this is the way back.
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = "An incoming file is waiting. Review it before it expires.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
                TextButton(onClick = onReviewOffer) {
                    Text("Review")
                }
            }
        }
        offers.forEach { offer ->
            Column(
                modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = offer.name,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = "${offer.peerName} · ${Formats.bytes(offer.sizeBytes)} · ${offer.kind}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OfferCountdownText(expiresAtMs = offer.expiresAtMs)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilledTonalButton(onClick = {
                        scope.launch {
                            val resolved = withContext(Dispatchers.IO) {
                                link.resolveIncomingOffer(offer.transferId, true)
                            }
                            if (resolved) onMessage("Accepted ${offer.name}.") else onError("That offer is no longer waiting.")
                        }
                    }) {
                        Text("Accept")
                    }
                    OutlinedButton(onClick = {
                        scope.launch {
                            val resolved = withContext(Dispatchers.IO) {
                                link.resolveIncomingOffer(offer.transferId, false)
                            }
                            if (resolved) onMessage("Declined ${offer.name}.") else onError("That offer is no longer waiting.")
                        }
                    }) {
                        Text("Reject")
                    }
                }
            }
        }
    }
}

@Composable
private fun TransfersSection(link: LinkRuntime) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snapshot = link.state.collectAsStateWithLifecycle()
    val transfers by remember(snapshot) { derivedStateOf { snapshot.value.transfers.take(10) } }
    var deleteTarget by remember { mutableStateOf<LinkTransferItem?>(null) }
    var localMessage by remember { mutableStateOf<String?>(null) }
    var localError by remember { mutableStateOf<String?>(null) }
    SectionCard(
        title = "Transfers",
        subtitle = "Incoming offers wait for your approval before anything is written. Received files are " +
            "verified by SHA-256, renamed on conflict, and committed atomically from <transferId>.part files in " +
            "app storage (link/inbox; bundles/<bundleId>/). Open, share, or delete finished files below. " +
            "PC-initiated pull is not a protocol v1 request type; PCs can push files here and Android can push " +
            "recordings to a PC listener.",
    ) {
        MessageText(localMessage)
        MessageText(localError, isError = true)
        if (transfers.isEmpty()) {
            Text(
                text = "No transfers yet.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        transfers.forEach { item ->
            val path = item.localPath
            TransferRow(
                item = item,
                onOpen = if (path != null) {
                    {
                        if (LinkInbox.openReceived(context, File(path))) {
                            localMessage = "Opened ${item.name}."
                            localError = null
                        } else {
                            localError = "No app could open ${item.name}."
                            localMessage = null
                        }
                    }
                } else {
                    null
                },
                onShare = if (path != null) {
                    {
                        if (LinkInbox.shareReceived(context, File(path))) {
                            localMessage = "Shared ${item.name}."
                            localError = null
                        } else {
                            localError = "Could not share ${item.name}."
                            localMessage = null
                        }
                    }
                } else {
                    null
                },
                onDelete = if (path != null) {
                    {
                        deleteTarget = item
                    }
                } else {
                    null
                },
            )
        }
    }
    deleteTarget?.let { item ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            title = { Text("Delete received file?") },
            text = { Text("This removes ${item.name} from the Link inbox. This cannot be undone.") },
            confirmButton = {
                TextButton(onClick = {
                    deleteTarget = null
                    scope.launch {
                        val deleted = withContext(Dispatchers.IO) {
                            link.deleteReceivedTransfer(item.id)
                        }
                        if (deleted) {
                            localMessage = "Deleted ${item.name}."
                            localError = null
                        } else {
                            localError = "Could not delete ${item.name}."
                            localMessage = null
                        }
                    }
                }) {
                    Text("Delete")
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun MessageCard(message: LinkTextItem) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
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

@Composable
private fun TransferRow(
    item: LinkTransferItem,
    onOpen: (() -> Unit)? = null,
    onShare: (() -> Unit)? = null,
    onDelete: (() -> Unit)? = null,
) {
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
        if (item.status == "completed" && item.direction == "incoming" && item.localPath != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (onOpen != null) {
                    TextButton(onClick = onOpen) { Text("Open") }
                }
                if (onShare != null) {
                    TextButton(onClick = onShare) { Text("Share") }
                }
                if (onDelete != null) {
                    TextButton(onClick = onDelete) { Text("Delete") }
                }
            }
        }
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

/** POST_NOTIFICATIONS is install-time below API 33. */
private fun notificationsAllowed(context: Context): Boolean =
    Build.VERSION.SDK_INT < 33 ||
        context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
