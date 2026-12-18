@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.core.Formats
import org.clopsie.app.recording.RecordingEntry
import org.clopsie.app.recording.RecordingProfile
import org.clopsie.app.recording.RecordingShare

@Composable
fun LibraryScreen(graph: AppGraph) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val recordings by graph.recordingStore.recordings.collectAsStateWithLifecycle()
    val loaded by graph.recordingStore.loaded.collectAsStateWithLifecycle()
    var previewEntry by remember { mutableStateOf<RecordingEntry?>(null) }
    var deleteEntry by remember { mutableStateOf<RecordingEntry?>(null) }
    var deletingId by remember { mutableStateOf<String?>(null) }
    var message by remember { mutableStateOf<String?>(null) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 20.dp, vertical = 18.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BrandWordmark()
            Spacer(Modifier.weight(1f))
            if (!loaded) {
                StatusPill("LOADING", PillTone.NEUTRAL)
            } else {
                StatusPill("${recordings.size} SAVED", if (recordings.isEmpty()) PillTone.NEUTRAL else PillTone.PRIMARY)
            }
        }
        ScreenTitle(
            title = "Library",
            subtitle = "Recordings stored on this device, with AREC sidecars ready for Link or AI analysis.",
        )
        if (!loaded) {
            LoadingSkeletonCard(title = "Library", lines = 4)
        } else if (recordings.isEmpty()) {
            SectionCard(
                title = "No recordings yet",
                subtitle = "Use Record to capture the screen. Finished takes appear here as recording.mp4, " +
                    "recording.arec, interactions.json, and capture.json.",
            ) {
                Text(
                    text = "Nothing has been uploaded or shared automatically.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        } else {
            LazyVerticalGrid(
                columns = GridCells.Adaptive(minSize = 300.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                contentPadding = PaddingValues(bottom = 16.dp),
            ) {
                items(recordings, key = { it.id }) { entry ->
                    RecordingCard(
                        entry = entry,
                        onShare = {
                            if (!RecordingShare.share(context, entry)) {
                                message = "No app could receive the share intent for ${entry.displayName}."
                            } else {
                                message = null
                            }
                        },
                        onPreviewArec = { previewEntry = entry },
                        onDelete = { deleteEntry = entry },
                    )
                }
            }
        }
        MessageText(message, isError = true)
    }

    previewEntry?.let { entry ->
        ArecPreviewDialog(
            graph = graph,
            entry = entry,
            onDismiss = { previewEntry = null },
        )
    }

    deleteEntry?.let { entry ->
        AlertDialog(
            onDismissRequest = { if (deletingId == null) deleteEntry = null },
            title = { Text("Delete recording?") },
            text = {
                Text(
                    "This removes ${entry.displayName} from MediaStore or app storage, deletes any chained " +
                        "recording-part-N.mp4 segments, and removes its AREC, interactions.json, and " +
                        "capture.json sidecars. This cannot be undone.",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        deletingId = entry.id
                        scope.launch {
                            withContext(Dispatchers.IO) {
                                graph.recordingStore.delete(entry)
                            }
                            deletingId = null
                            deleteEntry = null
                            message = "Deleted ${entry.displayName}."
                        }
                    },
                    enabled = deletingId == null,
                    colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                ) {
                    Text(if (deletingId == entry.id) "Deleting…" else "Delete")
                }
            },
            dismissButton = {
                TextButton(
                    onClick = { deleteEntry = null },
                    enabled = deletingId == null,
                ) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun ArecPreviewDialog(
    graph: AppGraph,
    entry: RecordingEntry,
    onDismiss: () -> Unit,
) {
    val preview by produceState<Pair<Boolean, String?>>(initialValue = false to null, entry.id) {
        val text = withContext(Dispatchers.IO) { graph.recordingStore.readArec(entry) }
        value = true to text
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("AREC sidecar") },
        text = {
            val (loaded, arec) = preview
            when {
                !loaded -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SkeletonLine()
                    SkeletonLine(widthFraction = 0.8f)
                    SkeletonLine(widthFraction = 0.6f)
                }
                arec == null -> Text("The recording.arec sidecar is missing from app storage.")
                else -> Box(
                    modifier = Modifier
                        .heightIn(max = 420.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    SelectionContainer {
                        Text(
                            text = arec,
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("Close") }
        },
    )
}

@Composable
private fun RecordingCard(
    entry: RecordingEntry,
    onShare: () -> Unit,
    onPreviewArec: () -> Unit,
    onDelete: () -> Unit,
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.extraLarge,
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
        ),
    ) {
        Column(
            modifier = Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = Formats.localDateTime(entry.createdAtMs),
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        text = entry.displayName,
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                StatusPill(
                    label = RecordingProfile.fromId(entry.profile).label.uppercase(),
                    tone = PillTone.TERTIARY,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StatusPill(Formats.duration(entry.durationMs))
                StatusPill(Formats.bytes(entry.sizeBytes))
                StatusPill("${entry.width}×${entry.height}")
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                StatusPill(
                    label = if (entry.hasAudio) "AAC MIC" else "SILENT",
                    tone = if (entry.hasAudio) PillTone.PRIMARY else PillTone.NEUTRAL,
                )
                StatusPill(if (entry.filePath != null) "APP FILE" else "MEDIASTORE")
            }
            if (entry.sha256.isNotBlank()) {
                Text(
                    text = "sha256 ${entry.sha256.take(16)}…",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (entry.warnings.isNotEmpty()) {
                Text(
                    text = entry.warnings.first(),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilledTonalButton(onClick = onShare) { Text("Share") }
                OutlinedButton(onClick = onPreviewArec) { Text("AREC") }
                Spacer(Modifier.weight(1f))
                TextButton(onClick = onDelete) { Text("Delete") }
            }
        }
    }
}
