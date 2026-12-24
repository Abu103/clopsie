@file:OptIn(
    androidx.compose.material3.ExperimentalMaterial3Api::class,
    androidx.compose.ui.ExperimentalComposeUiApi::class,
)

package org.clopsie.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.clopsie.app.AppGraph

enum class ClopsieTab(val label: String) {
    RECORD("Record"),
    LIBRARY("Library"),
    PROVIDERS("AI"),
    LINK("Link"),
    SETTINGS("Settings"),
}

@Composable
fun ClopsieApp(
    graph: AppGraph,
    openLinkTransferId: String? = null,
    onOpenLinkHandled: () -> Unit = {},
) {
    var selectedIndex by rememberSaveable { mutableStateOf(0) }
    val selected by remember { derivedStateOf { ClopsieTab.entries[selectedIndex] } }
    val saveableStateHolder = rememberSaveableStateHolder()

    // One collection for the root prompt, the snooze pruning, and the banner
    // decision: they must all agree on the same pending-offer snapshot.
    val linkState by graph.link.state.collectAsStateWithLifecycle()
    val pendingOffers = linkState.pendingOffers
    // A set is not Bundle-saveable; save the transfer-id list instead.
    var snoozedOfferIds by rememberSaveable(
        stateSaver = listSaver<Set<String>, String>(
            save = { it.toList() },
            restore = { it.toSet() },
        ),
    ) { mutableStateOf(emptySet()) }
    LaunchedEffect(pendingOffers) {
        snoozedOfferIds = pruneSnoozedIds(pendingOffers, snoozedOfferIds)
    }
    val reviewTarget = snoozedBannerOffer(pendingOffers, snoozedOfferIds)
    val onReviewOffer: (() -> Unit)? = reviewTarget?.let { target ->
        { snoozedOfferIds = snoozedOfferIds - target.transferId }
    }

    // A notification tap asks for the Link tab; the app-root dialog shows on
    // any tab, this just lands the user on the queue overview.
    LaunchedEffect(openLinkTransferId) {
        if (openLinkTransferId != null) {
            selectedIndex = ClopsieTab.LINK.ordinal
            onOpenLinkHandled()
        }
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .semantics { testTagsAsResourceId = true },
    ) {
        val wide = maxWidth >= 600.dp
        Scaffold(
            containerColor = MaterialTheme.colorScheme.background,
            contentWindowInsets = WindowInsets.safeDrawing,
            bottomBar = {
                if (!wide) {
                    NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
                        ClopsieTab.entries.forEachIndexed { index, tab ->
                            val isSelected = index == selectedIndex
                            NavigationBarItem(
                                selected = isSelected,
                                onClick = { selectedIndex = index },
                                icon = { TabIcon(tab, selected = isSelected) },
                                label = { Text(tab.label) },
                                alwaysShowLabel = true,
                                modifier = Modifier.testTag("tab_${tab.name.lowercase()}"),
                            )
                        }
                    }
                }
            },
        ) { innerPadding ->
            Row(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .consumeWindowInsets(innerPadding),
            ) {
                if (wide) {
                    NavigationRail(
                        containerColor = MaterialTheme.colorScheme.surfaceContainer,
                        windowInsets = WindowInsets(0, 0, 0, 0),
                        header = {
                            Box(
                                modifier = Modifier
                                    .padding(vertical = 12.dp)
                                    .size(28.dp)
                                    .background(MaterialTheme.colorScheme.primary, CircleShape),
                            )
                        },
                    ) {
                        ClopsieTab.entries.forEachIndexed { index, tab ->
                            val isSelected = index == selectedIndex
                            NavigationRailItem(
                                selected = isSelected,
                                onClick = { selectedIndex = index },
                                icon = { TabIcon(tab, selected = isSelected) },
                                label = { Text(tab.label) },
                                alwaysShowLabel = true,
                                modifier = Modifier.testTag("tab_${tab.name.lowercase()}"),
                            )
                        }
                    }
                }
                Box(modifier = Modifier.weight(1f).fillMaxSize()) {
                    // Keep each tab's saveable state (forms, search, lazy-list scroll)
                    // while only the selected screen stays composed.
                    saveableStateHolder.SaveableStateProvider(selected.name) {
                        when (selected) {
                            ClopsieTab.RECORD -> RecordScreen(graph)
                            ClopsieTab.LIBRARY -> LibraryScreen(graph)
                            ClopsieTab.PROVIDERS -> ProvidersScreen(graph)
                            ClopsieTab.LINK -> LinkScreen(graph, onReviewOffer = onReviewOffer)
                            ClopsieTab.SETTINGS -> SettingsScreen(graph)
                        }
                    }
                }
            }
        }
        // Offers can arrive on any tab; the host yields while a SAS
        // confirmation is pending so the two modals never stack.
        LinkPromptHost(
            graph = graph,
            state = linkState,
            snoozedOfferIds = snoozedOfferIds,
            onSnoozeOffer = { snoozedOfferIds = snoozedOfferIds + it },
            onOpenLinkTab = { selectedIndex = ClopsieTab.LINK.ordinal },
        )
        // Pairing can start from any tab (QR, manual, or a PC-initiated host
        // pairing), so the blocking SAS confirmation lives at the app root.
        LinkSasPrompt(graph.link)
        // Remote-control consent (issue #60) also lives at the root so a PC
        // refused for missing consent reaches the human on any tab. It yields
        // while a pairing SAS confirmation is pending so the modals never stack.
        if (linkState.pendingSasConfirmation == null) {
            BridgeControlConsentPrompt(graph)
        }
    }
}

@Composable
private fun TabIcon(tab: ClopsieTab, selected: Boolean, modifier: Modifier = Modifier) {
    val color = if (selected) {
        MaterialTheme.colorScheme.onSecondaryContainer
    } else {
        MaterialTheme.colorScheme.onSurfaceVariant
    }
    Canvas(
        modifier = modifier
            .size(24.dp)
            .semantics { contentDescription = tab.label },
    ) {
        val w = size.width
        val h = size.height
        val strokeWidth = size.minDimension * 0.09f
        val stroke = Stroke(width = strokeWidth, cap = StrokeCap.Round)
        when (tab) {
            ClopsieTab.RECORD -> {
                drawCircle(
                    color = color,
                    radius = w * 0.29f,
                    center = Offset(w * 0.5f, h * 0.5f),
                    style = Stroke(width = strokeWidth),
                )
                drawCircle(
                    color = color,
                    radius = w * 0.135f,
                    center = Offset(w * 0.5f, h * 0.5f),
                )
            }
            ClopsieTab.LIBRARY -> {
                drawRoundRect(
                    color = color,
                    topLeft = Offset(w * 0.13f, h * 0.16f),
                    size = Size(w * 0.74f, h * 0.68f),
                    cornerRadius = CornerRadius(w * 0.16f, w * 0.16f),
                    style = stroke,
                )
                val play = Path().apply {
                    moveTo(w * 0.43f, h * 0.36f)
                    lineTo(w * 0.66f, h * 0.5f)
                    lineTo(w * 0.43f, h * 0.64f)
                    close()
                }
                drawPath(play, color)
            }
            ClopsieTab.PROVIDERS -> {
                val sparkle = Path().apply {
                    moveTo(w * 0.5f, h * 0.08f)
                    lineTo(w * 0.6f, h * 0.4f)
                    lineTo(w * 0.92f, h * 0.5f)
                    lineTo(w * 0.6f, h * 0.6f)
                    lineTo(w * 0.5f, h * 0.92f)
                    lineTo(w * 0.4f, h * 0.6f)
                    lineTo(w * 0.08f, h * 0.5f)
                    lineTo(w * 0.4f, h * 0.4f)
                    close()
                }
                drawPath(sparkle, color)
            }
            ClopsieTab.LINK -> {
                drawCircle(
                    color = color,
                    radius = w * 0.2f,
                    center = Offset(w * 0.34f, h * 0.5f),
                    style = stroke,
                )
                drawCircle(
                    color = color,
                    radius = w * 0.2f,
                    center = Offset(w * 0.66f, h * 0.5f),
                    style = stroke,
                )
                drawLine(
                    color = color,
                    start = Offset(w * 0.42f, h * 0.5f),
                    end = Offset(w * 0.58f, h * 0.5f),
                    strokeWidth = strokeWidth,
                    cap = StrokeCap.Round,
                )
            }
            ClopsieTab.SETTINGS -> {
                val knobs = listOf(0.36f, 0.66f, 0.44f)
                val ys = listOf(0.27f, 0.5f, 0.73f)
                ys.forEachIndexed { index, yFraction ->
                    val y = h * yFraction
                    drawLine(
                        color = color,
                        start = Offset(w * 0.13f, y),
                        end = Offset(w * 0.87f, y),
                        strokeWidth = strokeWidth,
                        cap = StrokeCap.Round,
                    )
                    drawCircle(
                        color = color,
                        radius = w * 0.09f,
                        center = Offset(w * knobs[index], y),
                    )
                }
            }
        }
    }
}
