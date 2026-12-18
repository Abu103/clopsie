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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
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

@Composable
fun ProvidersScreen(graph: AppGraph) {
    val catalogState by graph.catalog.state.collectAsStateWithLifecycle()
    val savedConfig by graph.providerConfig.config.collectAsStateWithLifecycle()
    val recordings by graph.recordingStore.recordings.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()

    LaunchedEffect(Unit) { graph.catalog.ensureLoaded() }

    var providerId by rememberSaveable { mutableStateOf(savedConfig.providerId) }
    var providerName by rememberSaveable { mutableStateOf(savedConfig.providerName) }
    var protocolId by rememberSaveable { mutableStateOf(savedConfig.protocol.id) }
    var model by rememberSaveable { mutableStateOf(savedConfig.model) }
    var endpoint by rememberSaveable { mutableStateOf(savedConfig.endpoint) }
    var headersText by rememberSaveable { mutableStateOf(formatHeaderLines(savedConfig.headers)) }
    val keyId = rememberSaveable { savedConfig.keyId }
    val protocol = AiProtocol.fromId(protocolId)

    var searchQuery by rememberSaveable { mutableStateOf("") }
    var apiKeyInput by remember { mutableStateOf("") }
    var keyPresent by remember { mutableStateOf(graph.apiKeys.hasKey(keyId)) }
    var storageMode by remember { mutableStateOf(graph.apiKeys.storageMode()) }
    var message by remember { mutableStateOf<String?>(null) }
    var messageIsError by remember { mutableStateOf(false) }
    var testResult by remember { mutableStateOf<ConnectionTestResult?>(null) }
    var testing by remember { mutableStateOf(false) }
    var analysisInput by remember { mutableStateOf("") }
    var analysisKind by remember { mutableStateOf("text") }
    var analysisResult by remember { mutableStateOf<AnalysisResult?>(null) }
    var analyzing by remember { mutableStateOf(false) }

    val catalog = catalogState.catalog
    val hits = remember(searchQuery, catalog) {
        catalog?.search(searchQuery, 12) ?: emptyList()
    }

    fun reportError(text: String) {
        message = text
        messageIsError = true
    }

    fun clearMessage() {
        message = null
        messageIsError = false
    }

    ScreenColumn {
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
        ScreenTitle(
            title = "AI providers",
            subtitle = "Bring your own key. Browsing is offline; network calls happen only when you tap Test or Analyze.",
        )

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
            OutlinedTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("Search providers and models") },
                placeholder = { Text("Anthropic, Gemini, gpt, qwen…") },
                singleLine = true,
            )
            if (hits.isNotEmpty()) {
                Text(
                    text = "Tap a result to fill the configuration below.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                hits.forEach { hit ->
                    CatalogHitRow(
                        hit = hit,
                        onSelect = {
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
                            clearMessage()
                            testResult = null
                        },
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

        SectionCard(
            title = "Active provider",
            subtitle = "Edit provider, model, endpoint, protocol, headers, and API key. Keys stay out of config files.",
        ) {
            if (providerId.isNotBlank()) {
                Text(
                    text = "Catalog provider: $providerId",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            OutlinedTextField(
                value = providerName,
                onValueChange = { providerName = it },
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
                selected = protocol,
                label = { it.label },
                onSelect = { next ->
                    val defaults = AiProtocol.entries.map { it.defaultEndpoint }
                    protocolId = next.id
                    if (endpoint.isBlank() || endpoint in defaults) {
                        endpoint = next.defaultEndpoint
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value = model,
                onValueChange = { model = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("Model") },
                placeholder = { Text("e.g. claude-sonnet-4-5, gpt-4.1-mini") },
                singleLine = true,
            )
            OutlinedTextField(
                value = endpoint,
                onValueChange = { endpoint = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("Endpoint base URL") },
                placeholder = { Text(protocol.defaultEndpoint) },
                singleLine = true,
            )
            OutlinedTextField(
                value = headersText,
                onValueChange = { headersText = it },
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 96.dp),
                label = { Text("Custom headers") },
                placeholder = { Text("HTTP-Referer: https://example.com\nX-Title: Clopsie") },
                singleLine = false,
            )
            OutlinedTextField(
                value = apiKeyInput,
                onValueChange = { apiKeyInput = it },
                modifier = Modifier.fillMaxWidth(),
                label = { Text("API key") },
                placeholder = {
                    Text(if (keyPresent) "Saved · enter a new key to replace" else "Paste provider API key")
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
                StatusPill(
                    label = if (keyPresent) "KEY SAVED" else "NO KEY",
                    tone = if (keyPresent) PillTone.PRIMARY else PillTone.NEUTRAL,
                )
                StatusPill(label = storageMode.label.uppercase(), tone = PillTone.NEUTRAL)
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
                            providerId, providerName, protocol, model, endpoint, headersText, keyId,
                        )
                        if (edited.config == null) {
                            reportError(edited.error ?: "Fix the configuration first.")
                        } else {
                            try {
                                graph.providerConfig.save(edited.config)
                                if (apiKeyInput.isNotBlank()) {
                                    storageMode = graph.apiKeys.save(edited.config.keyId, apiKeyInput)
                                    apiKeyInput = ""
                                }
                                keyPresent = graph.apiKeys.hasKey(edited.config.keyId)
                                message = if (keyPresent) {
                                    "Saved provider configuration and key (${storageMode.label})."
                                } else {
                                    "Saved provider configuration. No API key set."
                                }
                                messageIsError = false
                                testResult = null
                            } catch (error: Exception) {
                                reportError("Could not save configuration: ${error.message ?: error.javaClass.simpleName}")
                            }
                        }
                    },
                ) {
                    Text("Save configuration")
                }
                if (keyPresent) {
                    TextButton(
                        onClick = {
                            graph.apiKeys.clear(keyId)
                            keyPresent = false
                            storageMode = graph.apiKeys.storageMode()
                            message = "API key cleared from ${storageMode.label}."
                            messageIsError = false
                        },
                    ) {
                        Text("Clear key")
                    }
                }
            }
            FilledTonalButton(
                onClick = {
                    val edited = buildEditedConfig(
                        providerId, providerName, protocol, model, endpoint, headersText, keyId,
                    )
                    if (edited.config == null) {
                        reportError(edited.error ?: "Fix the configuration first.")
                    } else {
                        val config = edited.config
                        val key = apiKeyInput.takeIf { it.isNotBlank() }
                            ?: graph.apiKeys.load(config.keyId).orEmpty()
                        clearMessage()
                        testResult = null
                        testing = true
                        scope.launch {
                            val result = withContext(Dispatchers.IO) {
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
                            reportError("No recordings in Library yet. Record first or paste text.")
                        } else {
                            val arec = graph.recordingStore.readArec(latest)
                            if (arec == null) {
                                reportError("The latest recording's recording.arec sidecar is missing.")
                            } else {
                                analysisInput = arec
                                analysisKind = "arec"
                                clearMessage()
                                analysisResult = null
                            }
                        }
                    },
                    enabled = !analyzing,
                ) {
                    Text("Load latest AREC")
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
                    val edited = buildEditedConfig(
                        providerId, providerName, protocol, model, endpoint, headersText, keyId,
                    )
                    if (edited.config == null) {
                        reportError(edited.error ?: "Fix the configuration first.")
                    } else if (analysisInput.isBlank()) {
                        reportError("Paste text or load an AREC sidecar first.")
                    } else {
                        val config = edited.config
                        val key = apiKeyInput.takeIf { it.isNotBlank() }
                            ?: graph.apiKeys.load(config.keyId).orEmpty()
                        val input = analysisInput
                        val kind = if (analysisKind == "arec") "AREC sidecar" else "text"
                        clearMessage()
                        analysisResult = null
                        analyzing = true
                        scope.launch {
                            val result = withContext(Dispatchers.IO) {
                                graph.aiClient.analyzeText(config, key, kind, input)
                            }
                            analysisResult = result
                            analyzing = false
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

        MessageText(message, isError = messageIsError)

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
