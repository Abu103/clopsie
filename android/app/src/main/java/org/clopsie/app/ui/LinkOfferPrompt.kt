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
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.core.Formats
import org.clopsie.app.link.LinkRuntime
import org.clopsie.app.link.LinkUiState
import org.clopsie.app.link.PendingIncomingOffer
import org.clopsie.app.link.sanitizeDisplayText

/** Below this remaining time the countdown drops the "if you do nothing" clause. */
private const val URGENT_THRESHOLD_MS = 30_000L

/** Caps semantics strings built from peer-controlled names. */
private const val DIALOG_TEXT_MAX_CODE_POINTS = 120

/**
 * The offer the modal should show: the earliest deadline that is not snoozed.
 * Deadline order, not list order, keeps the most urgent offer in front.
 */
fun pendingOfferDialogTarget(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): PendingIncomingOffer? =
    offers.filterNot { it.transferId in snoozedIds }.minByOrNull { it.expiresAtMs }

/** Snoozed ids that no longer name a pending offer are dropped. */
fun pruneSnoozedIds(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): Set<String> = snoozedIds intersect offers.map { it.transferId }.toSet()

/** The oldest offer is snoozed, so the Link tab should show its Review banner. */
fun snoozedBannerOffer(
    offers: List<PendingIncomingOffer>,
    snoozedIds: Set<String>,
): PendingIncomingOffer? =
    offers.minByOrNull { it.expiresAtMs }?.takeIf { it.transferId in snoozedIds }

/** One stable line per second; the clause change carries urgency, not only color. */
fun offerCountdownText(remainingMs: Long): String {
    val safe = remainingMs.coerceAtLeast(0L)
    return if (safe > URGENT_THRESHOLD_MS) {
        "Declined automatically in ${Formats.duration(safe)} if you do nothing."
    } else {
        "Declined automatically in ${Formats.duration(safe)}."
    }
}

/**
 * Threshold-only announcement: one stable string per band (60 s, 30 s, 10 s),
 * null elsewhere, so a polite live region changes at most three times.
 */
fun offerThresholdAnnouncement(remainingMs: Long): String? = when {
    remainingMs <= 0L -> null
    remainingMs <= 10_000L -> "10 seconds left to decide."
    remainingMs <= 30_000L -> "30 seconds left to decide."
    remainingMs <= 60_000L -> "One minute left to decide."
    else -> null
}

/**
 * App-root offer prompt, visible on every tab. The SAS prompt is rendered
 * beside it at the root and owns the screen while a pairing confirmation
 * waits, so the two modals never stack.
 */
@Composable
fun LinkPromptHost(
    graph: AppGraph,
    state: LinkUiState,
    snoozedOfferIds: Set<String>,
    onSnoozeOffer: (String) -> Unit,
    onOpenLinkTab: () -> Unit,
) {
    if (state.pendingSasConfirmation != null) return
    val target = pendingOfferDialogTarget(state.pendingOffers, snoozedOfferIds) ?: return
    LinkOfferDialog(
        link = graph.link,
        offer = target,
        pendingCount = state.pendingOffers.size,
        onSnooze = { onSnoozeOffer(target.transferId) },
        onOpenLinkTab = onOpenLinkTab,
    )
}

@Composable
private fun LinkOfferDialog(
    link: LinkRuntime,
    offer: PendingIncomingOffer,
    pendingCount: Int,
    onSnooze: () -> Unit,
    onOpenLinkTab: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    fun resolve(accept: Boolean) {
        scope.launch {
            // An already expired/resolved offer returns false; the target just
            // advances and the dialog never surfaces an error.
            withContext(Dispatchers.IO) { link.resolveIncomingOffer(offer.transferId, accept) }
        }
    }

    val name = sanitizeDisplayText(offer.name, maxCodePoints = DIALOG_TEXT_MAX_CODE_POINTS)
    val peer = sanitizeDisplayText(offer.peerName, maxCodePoints = DIALOG_TEXT_MAX_CODE_POINTS)
    val kindLabel = if (offer.kind == "bundle-member") "Recording bundle member" else "File"
    val title = if (offer.kind == "bundle-member") "Incoming recording file" else "Incoming file"

    AlertDialog(
        onDismissRequest = onSnooze,
        title = {
            Text(
                text = title,
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.semantics { heading() },
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = name,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 3,
                    overflow = TextOverflow.Ellipsis,
                )
                Column(modifier = Modifier.semantics(mergeDescendants = true) {}) {
                    Text(
                        text = "From $peer",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Text(
                        text = "${Formats.bytes(offer.sizeBytes)} · $kindLabel",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (pendingCount > 1) {
                    TextButton(onClick = onOpenLinkTab) {
                        Text("+${pendingCount - 1} more waiting")
                    }
                }
                OfferCountdownText(expiresAtMs = offer.expiresAtMs, emphasizeUrgency = true)
                OfferThresholdAnnouncer(expiresAtMs = offer.expiresAtMs)
                TextButton(onClick = onSnooze) {
                    Text("Decide later")
                }
            }
        },
        confirmButton = {
            Button(
                onClick = { resolve(true) },
                modifier = Modifier
                    .testTag("offer_accept_${offer.transferId}")
                    .semantics { contentDescription = "Accept $name from $peer" },
            ) {
                Text("Accept")
            }
        },
        dismissButton = {
            TextButton(
                onClick = { resolve(false) },
                modifier = Modifier
                    .testTag("offer_reject_${offer.transferId}")
                    .semantics { contentDescription = "Reject $name from $peer" },
            ) {
                Text("Reject")
            }
        },
    )
}

/**
 * Isolated once-per-second countdown: only this text recomposes. It is
 * deliberately not a live region.
 */
@Composable
internal fun OfferCountdownText(
    expiresAtMs: Long,
    emphasizeUrgency: Boolean = false,
) {
    val remaining = rememberOfferRemainingMs(expiresAtMs)
    Text(
        text = offerCountdownText(remaining),
        style = MaterialTheme.typography.bodySmall,
        color = if (emphasizeUrgency && remaining <= URGENT_THRESHOLD_MS) {
            MaterialTheme.colorScheme.error
        } else {
            MaterialTheme.colorScheme.onSurfaceVariant
        },
    )
}

/**
 * Polite live region that only changes at the 60/30/10 s bands, so TalkBack
 * never reads the countdown every second.
 */
@Composable
private fun OfferThresholdAnnouncer(expiresAtMs: Long) {
    val remaining = rememberOfferRemainingMs(expiresAtMs)
    Text(
        text = offerThresholdAnnouncement(remaining).orEmpty(),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

@Composable
private fun rememberOfferRemainingMs(expiresAtMs: Long): Long {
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
    return remaining
}
