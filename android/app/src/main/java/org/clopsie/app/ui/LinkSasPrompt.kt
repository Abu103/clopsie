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
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.core.Formats
import org.clopsie.app.link.LinkRuntime
import org.clopsie.app.link.PendingSasConfirmation

/**
 * App-root SAS confirmation. Rendered above every tab so a pairing started from
 * any screen (including a PC-initiated host pairing) always reaches the human.
 * Back and outside tap mean "do not confirm": there is no safe "later" inside
 * the 105 s window.
 */
@Composable
fun LinkSasPrompt(link: LinkRuntime) {
    val snapshot = link.state.collectAsStateWithLifecycle()
    val pending = snapshot.value.pendingSasConfirmation ?: return
    SasDialog(link = link, pending = pending)
}

@Composable
private fun SasDialog(link: LinkRuntime, pending: PendingSasConfirmation) {
    val scope = rememberCoroutineScope()
    fun resolve(confirmed: Boolean) {
        scope.launch {
            withContext(Dispatchers.IO) { link.resolveSasConfirmation(pending.id, confirmed) }
        }
    }

    val remainingMs by produceState(
        initialValue = (pending.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L),
        pending.id,
    ) {
        while (true) {
            value = (pending.expiresAtMs - System.currentTimeMillis()).coerceAtLeast(0L)
            if (value <= 0L) break
            delay(500)
        }
    }
    val seconds = (remainingMs / 1000L).toInt()
    // Threshold announcer only: 60 s, 30 s and 10 s. The countdown itself is
    // not a live region, so it does not read every second.
    val announcement = when {
        seconds > 60 -> ""
        seconds > 30 -> "60 seconds left to confirm."
        seconds > 10 -> "30 seconds left to confirm."
        seconds > 0 -> "10 seconds left to confirm."
        else -> ""
    }
    val groupedSas = "${pending.sas.take(3)} ${pending.sas.drop(3)}"
    val fingerprint = pending.peerFingerprint
    val shownFingerprint = if (fingerprint.length > 24) {
        "${fingerprint.take(16)}…${fingerprint.takeLast(8)}"
    } else {
        fingerprint
    }

    AlertDialog(
        onDismissRequest = { resolve(false) },
        title = { Text("Confirm pairing", style = MaterialTheme.typography.titleLarge) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "Compare this number with the other device. They must match exactly before you continue.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = "Device: ${pending.peerName}",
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
                    text = groupedSas,
                    style = MaterialTheme.typography.displaySmall,
                    fontWeight = FontWeight.Black,
                    fontFamily = FontFamily.Monospace,
                    letterSpacing = 6.sp,
                    modifier = Modifier.semantics {
                        contentDescription = "Confirmation number ${pending.sas}"
                    },
                )
                Text(
                    text = "Pairing is cancelled if you do nothing in ${Formats.duration(remainingMs)}.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = announcement,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Assertive },
                )
                if (pending.role == "host") {
                    Text(
                        text = "If the numbers don't match, create a new pairing code and check the code on both devices.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { resolve(true) },
                modifier = Modifier.testTag("sas_confirm"),
            ) {
                Text("Numbers match")
            }
        },
        dismissButton = {
            TextButton(
                onClick = { resolve(false) },
                modifier = Modifier.testTag("sas_reject"),
            ) {
                Text("Don't match")
            }
        },
    )
}
