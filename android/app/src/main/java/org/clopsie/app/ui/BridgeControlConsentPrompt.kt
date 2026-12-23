@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.link.sanitizeDisplayText

/**
 * App-root remote-control consent dialog (issue #60). Rendered above every tab
 * so a paired PC refused for missing consent, or a peer picked in Settings,
 * always reaches the human. The dialog names the peer and its pinned
 * fingerprint; dismissing or Back denies (default off), and nothing is stored
 * until the user allows. Link file and text transfer keep working either way.
 */
@Composable
fun BridgeControlConsentPrompt(graph: AppGraph) {
    val state by graph.agentBridge.state.collectAsStateWithLifecycle()
    val pending = state.pendingControlRequest ?: return
    val scope = rememberCoroutineScope()
    val peerName = sanitizeDisplayText(pending.peerName, maxCodePoints = 120).ifBlank { "Paired PC" }
    val fingerprint = pending.fingerprint
    val shownFingerprint = if (fingerprint.length > 24) {
        "${fingerprint.take(16)}…${fingerprint.takeLast(8)}"
    } else {
        fingerprint
    }
    fun resolve(grant: Boolean) {
        scope.launch {
            withContext(Dispatchers.IO) {
                if (grant) {
                    graph.agentBridge.grantControlConsent(pending.fingerprint)
                } else {
                    graph.agentBridge.denyControlConsent(pending.fingerprint)
                }
            }
        }
    }

    AlertDialog(
        onDismissRequest = { resolve(false) },
        title = {
            Text(
                text = "Allow remote control?",
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.semantics { heading() },
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "$peerName wants to see this screen and tap or type through the Agent Bridge.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = "Device: $peerName",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = "Fingerprint $shownFingerprint",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "Off by default. Link file and text transfer keep working without this. " +
                        "Turn it off any time from the notification Stop action or Settings.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            Button(
                onClick = { resolve(true) },
                modifier = Modifier
                    .testTag("bridge_consent_allow")
                    .semantics { contentDescription = "Allow remote control for $peerName" },
            ) {
                Text("Allow remote control")
            }
        },
        dismissButton = {
            TextButton(
                onClick = { resolve(false) },
                modifier = Modifier
                    .testTag("bridge_consent_deny")
                    .semantics { contentDescription = "Don't allow remote control for $peerName" },
            ) {
                Text("Don't allow")
            }
        },
    )
}
