@file:OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)

package org.clopsie.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.AppGraph
import org.clopsie.app.ai.AiProtocol
import org.clopsie.app.ai.AnalysisResult
import org.clopsie.app.ai.CatalogSearchHit
import org.clopsie.app.ai.ConnectionTestResult
import org.clopsie.app.ai.ProviderConfig
import org.clopsie.app.ai.RefreshStatus
import org.clopsie.app.ai.formatHeaderLines
import org.clopsie.app.ai.inferProtocol
import org.clopsie.app.ai.parseHeaderLines
import org.clopsie.app.core.NumberFormatting

private data class EditedConfigResult(
    val config: ProviderConfig?,
    val error: String?,
)

private fun buildEditedConfig(
    providerId: String,
    providerName: String,
    protocol: AiProtocol,
    model: String,
    endpoint: String,
    headersText: String,
    keyId: String,
): EditedConfigResult {
    val headers = try {
        parseHeaderLines(headersText)
    } catch (error: IllegalArgumentException) {
        return EditedConfigResult(null, error.message ?: "Invalid custom headers.")
    }
    val config = ProviderConfig(
        providerId = providerId.trim(),
        providerName = providerName.trim(),
        protocol = protocol,
        model = model.trim(),
        endpoint = endpoint.trim(),
        headers = headers,
        keyId = keyId,
    )
    val errors = config.validate()
    return if (errors.isEmpty()) {
        EditedConfigResult(config, null)
    } else {
        EditedConfigResult(null, errors.joinToString(" "))
    }
}

/** Saveable provider form state shared by catalog hit selection and the editor card. */
@Stable
private class ProviderEditorState(
    providerId: String,
    providerName: String,
    protocolId: String,
    model: String,
    endpoint: String,
    headersText: String,
    val keyId: String,
) {
    var providerId by mutableStateOf(providerId)
    var providerName by mutableStateOf(providerName)
    var protocolId by mutableStateOf(protocolId)
    var model by mutableStateOf(model)
    var endpoint by mutableStateOf(endpoint)
    var headersText by mutableStateOf(headersText)

    val protocol: AiProtocol get() = AiProtocol.fromId(protocolId)

    fun applyHit(hit: CatalogSearchHit) {
        val selectedProtocol = inferProtocol(hit.provider)
        providerId = hit.provider.id
        providerName = hit.provider.name
        protocolId = selectedProtocol.id
        val defaults = AiProtocol.entries.map { it.defaultEndpoint }
        if (endpoint.isBlank() || endpoint in defaults) {
            endpoint = hit.provider.api?.takeIf { it.startsWith("http") }
                ?: selectedProtocol.defaultEndpoint
        }
        model = hit.model?.id ?: hit.provider.models.firstOrNull()?.id.orEmpty()
    }

    companion object {
        fun fromConfig(config: ProviderConfig): ProviderEditorState = ProviderEditorState(
            providerId = config.providerId,
            providerName = config.providerName,
            protocolId = config.protocol.id,
            model = config.model,
            endpoint = config.endpoint,
            headersText = formatHeaderLines(config.headers),
            keyId = config.keyId,
        )

        val Saver = listSaver<ProviderEditorState, String>(
            save = { state ->
                listOf(
                    state.providerId,
                    state.providerName,
                    state.protocolId,
                    state.model,
                    state.endpoint,
                    state.headersText,
                    state.keyId,
                )
            },
            restore = { values ->
                ProviderEditorState(
                    providerId = values[0],
                    providerName = values[1],
                    protocolId = values[2],
                    model = values[3],
                    endpoint = values[4],
                    headersText = values[5],
                    keyId = values[6],
                )
            },
        )
    }
}

private data class CatalogSearchState(
    val query: String = "",
    val hits: List<CatalogSearchHit> = emptyList(),
    val loading: Boolean = false,
)

@Composable
fun ProvidersScreen(graph: AppGraph) {
    val catalogState by graph.catalog.state.collectAsStateWithLifecycle()
    val configLoaded by graph.providerConfig.loaded.collectAsStateWithLifecycle()
    val savedConfig by graph.providerConfig.config.collectAsStateWithLifecycle()
    var message by rememberSaveable { mutableStateOf<String?>(null) }
    var messageIsError by rememberSaveable { mutableStateOf(false) }
    // Never persisted or saved across process death; kept in memory only.
    var apiKeyInput by remember { mutableStateOf("") }

    LaunchedEffect(Unit) { graph.catalog.ensureLoaded() }

    val editor = if (configLoaded) {
        rememberSaveable(saver = ProviderEditorState.Saver) {
            ProviderEditorState.fromConfig(savedConfig)
        }
    } else {
        null
    }

    val catalog = catalogState.catalog
    val onInfo: (String) -> Unit = { text ->
        message = text
        messageIsError = false
    }
    val onError: (String) -> Unit = { text ->
        message = text
        messageIsError = true
    }

    ScreenList(verticalSpacing = 12.dp) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                BrandWordmark()
                Spacer(Modifier.weight(1f))
                StatusPill(
                    label = if (catalog == null) "LOADING" else "${catalog.providerCount} PROVIDERS",
                    tone = if (catalog == null) PillTone.NEUTRAL else PillTone.PRIMARY,
                )
            }
        }
        item {
            ScreenTitle(
                title = "AI providers",
                subtitle = "Bring your own key. Browsing is offline; network calls happen only when you tap Test or Analyze.",
            )
        }

        item {
            CatalogSection(
                graph = graph,
                catalogState = catalogState,
                onSelectHit = { hit ->
                    editor?.applyHit(hit)
                    message = null
                    messageIsError = false
                },
            )
        }

        item {
            if (editor == null) {
                LoadingSkeletonCard(title = "Active provider", lines = 6)
            } else {
                ActiveProviderCard(
                    graph = graph,
                    editor = editor,
                    apiKeyInput = apiKeyInput,
                    onApiKeyInputChange = { apiKeyInput = it },
                    onInfo = onInfo,
                    onError = onError,
                )
            }
        }

        item {
            AnalyzeCard(graph = graph, editor = editor, apiKeyInput = apiKeyInput, onError = onError)
        }

        item { MessageText(message, isError = messageIsError) }

        item {
            SectionCard(
                title = "Privacy",
                subtitle = "No telemetry, ads, or hosted Clopsie service.",
            ) {
                Text(
                    text = "The bundled catalog is parsed offline. Connection tests send one short prompt. Analysis sends " +
                        "only the pasted text or recording.arec sidecar. Recording video stays on this device.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun CatalogSection(
    graph: AppGraph,
    catalogState: org.clopsie.app.ai.CatalogState,
    onSelectHit: (CatalogSearchHit) -> Unit,
) {
    var searchQuery by rememberSaveable { mutableStateOf("") }
    val catalog = catalogState.catalog
    val searchState by produceState(
        initialValue = CatalogSearchState(query = searchQuery, loading = catalog != null),
        searchQuery,
        catalog,
    ) {
        if (catalog == null) {
            value = CatalogSearchState(query = searchQuery, loading = false)
            return@produceState
        }
        value = CatalogSearchState(query = searchQuery, loading = true)
        val hits = withContext(Dispatchers.Default) { catalog.search(searchQuery, 12) }
        value = CatalogSearchState(query = searchQuery, hits = hits, loading = false)
    }
    val hits = searchState.hits

    SectionCard(
        title = "Bundled catalog",
        subtitle = when {
            catalogState.loaded && catalog != null ->
                "${NumberFormatting.integer(catalog.providerCount.toLong())} providers · " +
                    "${NumberFormatting.integer(catalog.modelCount.toLong())} model offerings · ${catalogState.origin}"
            catalogState.loaded -> "Catalog unavailable · ${(catalogState.refresh as? RefreshStatus.Failure)?.message.orEmpty()}"
            else -> "Loading the bundled models.dev index from app assets…"
        },
    ) {
        if (!catalogState.loaded) {
            SkeletonLine(height = 48.dp)
            SkeletonLine(widthFraction = 0.75f)
            SkeletonLine(widthFraction = 0.5f)
        }
        OutlinedTextField(
            value = searchQuery,
            onValueChange = { searchQuery = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Search providers and models") },
            placeholder = { Text("Anthropic, Gemini, gpt, qwen…") },
            singleLine = true,
        )
        if (searchState.loading) {
            SkeletonLine(widthFraction = 0.85f)
            SkeletonLine(widthFraction = 0.65f)
        } else if (hits.isNotEmpty()) {
            Text(
                text = "Tap a result to fill the configuration below.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            hits.forEach { hit ->
                CatalogHitRow(
                    hit = hit,
                    onSelect = { onSelectHit(hit) },
                )
            }
        } else if (catalogState.loaded && catalog != null) {
            Text(
                text = "No providers or models match \"$searchQuery\".",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedButton(
                onClick = { graph.catalog.refresh() },
                enabled = catalogState.refresh !is RefreshStatus.Refreshing,
            ) {
                Text(if (catalogState.refresh is RefreshStatus.Refreshing) "Refreshing…" else "Refresh catalog")
            }
            Text(
                text = "Explicit download from models.dev; invalid or failed refreshes keep the previous catalog.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
            )
        }
        if (catalogState.refresh is RefreshStatus.Refreshing) {
            LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
        }
        when (val refresh = catalogState.refresh) {
            is RefreshStatus.Success -> MessageText(refresh.message)
            is RefreshStatus.Failure -> MessageText(refresh.message, isError = true)
            else -> Unit
        }
    }
}

@Composable
private fun ActiveProviderCard(
    graph: AppGraph,
    editor: ProviderEditorState,
    apiKeyInput: String,
    onApiKeyInputChange: (String) -> Unit,
    onInfo: (String) -> Unit,
    onError: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val keyStates by graph.apiKeys.states.collectAsStateWithLifecycle()
    val keyState = keyStates[editor.keyId]
    var saving by remember { mutableStateOf(false) }
    var clearing by remember { mutableStateOf(false) }
    var testing by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<ConnectionTestResult?>(null) }

    LaunchedEffect(editor.keyId) {
        withContext(Dispatchers.IO) {
            graph.apiKeys.hasKey(editor.keyId)
        }
    }

    val keyPresent = keyState?.present == true
    val storageMode = keyState?.storageMode

    SectionCard(
        title = "Active provider",
        subtitle = "Edit provider, model, endpoint, protocol, headers, and API key. Keys stay out of config files.",
    ) {
        if (editor.providerId.isNotBlank()) {
            Text(
                text = "Catalog provider: ${editor.providerId}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        OutlinedTextField(
            value = editor.providerName,
            onValueChange = { editor.providerName = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Provider name") },
            placeholder = { Text("e.g. Anthropic, OpenRouter, local Ollama") },
            singleLine = true,
        )
        Text(
            text = "Protocol",
            style = MaterialTheme.typography.labelLarge,
            fontWeight = FontWeight.SemiBold,
        )
        ChoiceChips(
            options = AiProtocol.entries.toList(),
            selected = editor.protocol,
            label = { it.label },
            onSelect = { next ->
                val defaults = AiProtocol.entries.map { it.defaultEndpoint }
                editor.protocolId = next.id
                if (editor.endpoint.isBlank() || editor.endpoint in defaults) {
                    editor.endpoint = next.defaultEndpoint
                }
            },
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = editor.model,
            onValueChange = { editor.model = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Model") },
            placeholder = { Text("e.g. claude-sonnet-4-5, gpt-4.1-mini") },
            singleLine = true,
        )
        OutlinedTextField(
            value = editor.endpoint,
            onValueChange = { editor.endpoint = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text("Endpoint base URL") },
            placeholder = { Text(editor.protocol.defaultEndpoint) },
            singleLine = true,
        )
        OutlinedTextField(
            value = editor.headersText,
            onValueChange = { editor.headersText = it },
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 96.dp),
            label = { Text("Custom headers") },
            placeholder = { Text("HTTP-Referer: https://example.com\nX-Title: Clopsie") },
            singleLine = false,
        )
        OutlinedTextField(
            value = apiKeyInput,
            onValueChange = onApiKeyInputChange,
            modifier = Modifier.fillMaxWidth(),
            label = { Text("API key") },
            placeholder = {
                Text(
                    when {
                        keyState == null -> "Checking saved key…"
                        keyPresent -> "Saved · enter a new key to replace"
                        else -> "Paste provider API key"
                    },
                )
            },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (keyState == null) {
                SkeletonLine(modifier = Modifier.weight(1f), height = 26.dp, widthFraction = 0.4f)
            } else {
                StatusPill(
                    label = if (keyPresent) "KEY SAVED" else "NO KEY",
                    tone = if (keyPresent) PillTone.PRIMARY else PillTone.NEUTRAL,
                )
                StatusPill(label = storageMode?.label?.uppercase().orEmpty(), tone = PillTone.NEUTRAL)
            }
        }
        Text(
            text = "Keys are encrypted with Android Keystore AES-GCM. If Keystore is unavailable, keys stay in " +
                "process memory only and are never written to disk. A blank key is allowed for local endpoints.",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Button(
                onClick = {
                    val edited = buildEditedConfig(
                        editor.providerId,
                        editor.providerName,
                        editor.protocol,
                        editor.model,
                        editor.endpoint,
                        editor.headersText,
                        editor.keyId,
                    )
                    if (edited.config == null) {
                        onError(edited.error ?: "Fix the configuration first.")
                    } else {
                        val config = edited.config
                        val typedKey = apiKeyInput
                        saving = true
                        scope.launch {
                            try {
                                val (present, mode) = withContext(Dispatchers.IO) {
                                    graph.providerConfig.save(config)
                                    if (typedKey.isNotBlank()) {
                                        graph.apiKeys.save(config.keyId, typedKey)
                                    }
                                    val hasKey = graph.apiKeys.hasKey(config.keyId)
                                    hasKey to graph.apiKeys.storageMode()
                                }
                                if (typedKey.isNotBlank()) onApiKeyInputChange("")
                                onInfo(
                                    if (present) {
                                        "Saved provider configuration and key (${mode.label})."
                                    } else {
                                        "Saved provider configuration. No API key set."
                                    },
                                )
                                testResult = null
                            } catch (error: Exception) {
                                onError("Could not save configuration: ${error.message ?: error.javaClass.simpleName}")
                            } finally {
                                saving = false
                            }
                        }
                    }
                },
                enabled = !saving && keyState != null,
            ) {
                Text(if (saving) "Saving…" else "Save configuration")
            }
            if (keyPresent) {
                TextButton(
                    onClick = {
                        clearing = true
                        scope.launch {
                            try {
                                val mode = withContext(Dispatchers.IO) {
                                    graph.apiKeys.clear(editor.keyId)
                                    graph.apiKeys.storageMode()
                                }
                                onInfo("API key cleared from ${mode.label}.")
                            } catch (error: Exception) {
                                onError("Could not clear the API key: ${error.message ?: error.javaClass.simpleName}")
                            } finally {
                                clearing = false
                            }
                        }
                    },
                    enabled = !clearing,
                ) {
                    Text("Clear key")
                }
            }
        }
        FilledTonalButton(
            onClick = {
                val edited = buildEditedConfig(
                    editor.providerId,
                    editor.providerName,
                    editor.protocol,
                    editor.model,
                    editor.endpoint,
                    editor.headersText,
                    editor.keyId,
                )
                if (edited.config == null) {
                    onError(edited.error ?: "Fix the configuration first.")
                } else {
                    val config = edited.config
                    val typedKey = apiKeyInput
                    testResult = null
                    testing = true
                    scope.launch {
                        val result = withContext(Dispatchers.IO) {
                            val key = typedKey.takeIf { it.isNotBlank() }
                                ?: graph.apiKeys.load(config.keyId).orEmpty()
                            graph.aiClient.testConnection(config, key)
                        }
                        testResult = result
                        testing = false
                    }
                }
            },
            enabled = !testing,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (testing) "Testing connection…" else "Test connection")
        }
        testResult?.let { result ->
            Text(
                text = result.message,
                style = MaterialTheme.typography.bodyMedium,
                color = if (result.ok) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error,
            )
        }
    }
}

@Composable
private fun AnalyzeCard(
    graph: AppGraph,
    editor: ProviderEditorState?,
    apiKeyInput: String,
    onError: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val recordings by graph.recordingStore.recordings.collectAsStateWithLifecycle()
    val recordingsLoaded by graph.recordingStore.loaded.collectAsStateWithLifecycle()
    var analysisInput by remember { mutableStateOf("") }
    var analysisKind by remember { mutableStateOf("text") }
    var analysisResult by remember { mutableStateOf<AnalysisResult?>(null) }
    var analyzing by remember { mutableStateOf(false) }
    var loadingArec by remember { mutableStateOf(false) }

    SectionCard(
        title = "Analyze text or AREC",
        subtitle = "Only the text below is sent to the configured provider. MP4 video is never read or uploaded.",
    ) {
        OutlinedTextField(
            value = analysisInput,
            onValueChange = {
                analysisInput = it
                analysisKind = "text"
            },
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 130.dp),
            label = { Text("Text or AREC document") },
            placeholder = { Text("Paste text, or load the latest recording's AREC sidecar.") },
            singleLine = false,
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedButton(
                onClick = {
                    val latest = recordings.firstOrNull()
                    if (latest == null) {
                        onError("No recordings in Library yet. Record first or paste text.")
                    } else {
                        loadingArec = true
                        scope.launch {
                            val arec = withContext(Dispatchers.IO) {
                                graph.recordingStore.readArec(latest)
                            }
                            loadingArec = false
                            if (arec == null) {
                                onError("The latest recording's recording.arec sidecar is missing.")
                            } else {
                                analysisInput = arec
                                analysisKind = "arec"
                                analysisResult = null
                            }
                        }
                    }
                },
                enabled = !analyzing && !loadingArec && recordingsLoaded,
            ) {
                Text(if (loadingArec) "Loading AREC…" else "Load latest AREC")
            }
            Text(
                text = if (analysisInput.isBlank()) "Input length: 0" else "Input: $analysisKind · ${analysisInput.length} chars",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
            )
        }
        Button(
            onClick = {
                if (editor == null) {
                    onError("Provider configuration is still loading.")
                } else {
                    val edited = buildEditedConfig(
                        editor.providerId,
                        editor.providerName,
                        editor.protocol,
                        editor.model,
                        editor.endpoint,
                        editor.headersText,
                        editor.keyId,
                    )
                    if (edited.config == null) {
                        onError(edited.error ?: "Fix the configuration first.")
                    } else if (analysisInput.isBlank()) {
                        onError("Paste text or load an AREC sidecar first.")
                    } else {
                        val config = edited.config
                        val typedKey = apiKeyInput
                        val input = analysisInput
                        val kind = if (analysisKind == "arec") "AREC sidecar" else "text"
                        analysisResult = null
                        analyzing = true
                        scope.launch {
                            val result = withContext(Dispatchers.IO) {
                                val key = typedKey.takeIf { it.isNotBlank() }
                                    ?: graph.apiKeys.load(config.keyId).orEmpty()
                                graph.aiClient.analyzeText(config, key, kind, input)
                            }
                            analysisResult = result
                            analyzing = false
                        }
                    }
                }
            },
            enabled = !analyzing,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(if (analyzing) "Analyzing…" else "Analyze text / AREC")
        }
        analysisResult?.let { result ->
            if (result.ok) {
                Text(
                    text = "Result · ${result.elapsedMs} ms",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Bold,
                )
                SelectionContainer {
                    Text(
                        text = result.text,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            } else {
                Text(
                    text = result.error ?: "Analysis failed.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.error,
                )
            }
        }
    }
}

@Composable
private fun CatalogHitRow(hit: CatalogSearchHit, onSelect: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = hit.model?.let { "${it.name} · ${hit.provider.name}" } ?: hit.provider.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                text = hit.model?.let { "${hit.provider.id} / ${it.id}" }
                    ?: "${hit.provider.id} · ${hit.provider.models.size} models",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(
            text = "Use",
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
            fontWeight = FontWeight.Bold,
        )
    }
}
