package org.clopsie.app.ai

import androidx.compose.runtime.Immutable
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.arr
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonObj
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings

enum class AiProtocol(
    val id: String,
    val label: String,
    val defaultEndpoint: String,
) {
    OPENAI_COMPATIBLE(
        id = "openai_compatible",
        label = "OpenAI-compatible",
        defaultEndpoint = "https://api.openai.com/v1",
    ),
    ANTHROPIC(
        id = "anthropic",
        label = "Anthropic",
        defaultEndpoint = "https://api.anthropic.com",
    ),
    GEMINI(
        id = "gemini",
        label = "Gemini",
        defaultEndpoint = "https://generativelanguage.googleapis.com",
    );

    companion object {
        fun fromId(id: String?): AiProtocol = entries.firstOrNull { it.id == id } ?: OPENAI_COMPATIBLE
    }
}

@Immutable
data class HeaderEntry(
    val name: String,
    val value: String,
)

@Immutable
data class ProviderConfig(
    val providerId: String = "",
    val providerName: String = "",
    val protocol: AiProtocol = AiProtocol.OPENAI_COMPATIBLE,
    val model: String = "",
    val endpoint: String = AiProtocol.OPENAI_COMPATIBLE.defaultEndpoint,
    val headers: List<HeaderEntry> = emptyList(),
    val keyId: String = DEFAULT_KEY_ID,
) {
    fun validate(): List<String> {
        val errors = ArrayList<String>()
        if (model.isBlank()) errors.add("Model is required.")
        val trimmedEndpoint = endpoint.trim()
        if (trimmedEndpoint.isBlank()) {
            errors.add("Endpoint is required.")
        } else if (!trimmedEndpoint.startsWith("https://") && !trimmedEndpoint.startsWith("http://")) {
            errors.add("Endpoint must start with https:// or http://.")
        }
        for (header in headers) {
            if (!isValidHeaderName(header.name)) errors.add("Invalid header name: ${header.name}")
            if (header.value.any { it == '\r' || it == '\n' }) errors.add("Header ${header.name} contains a line break.")
        }
        return errors
    }

    companion object {
        const val DEFAULT_KEY_ID = "active"
    }
}

fun inferProtocol(provider: CatalogProvider): AiProtocol {
    val npm = provider.npm?.lowercase().orEmpty()
    val api = provider.api?.lowercase().orEmpty()
    return when {
        npm.contains("anthropic") || api.contains("anthropic.com") -> AiProtocol.ANTHROPIC
        npm.contains("google") || api.contains("googleapis.com") -> AiProtocol.GEMINI
        else -> AiProtocol.OPENAI_COMPATIBLE
    }
}

private val HEADER_NAME = Regex("^[A-Za-z0-9!#$%&'*+.^_`|~-]+$")

fun isValidHeaderName(name: String): Boolean = HEADER_NAME.matches(name)

/** Parse "Name: value" lines from the editable headers field. */
fun parseHeaderLines(text: String): List<HeaderEntry> {
    val entries = ArrayList<HeaderEntry>()
    text.lines().forEachIndexed { index, rawLine ->
        val line = rawLine.trim()
        if (line.isEmpty() || line.startsWith("#")) return@forEachIndexed
        val separator = line.indexOf(':')
        if (separator <= 0) {
            throw IllegalArgumentException("Header line ${index + 1} must look like \"Name: value\".")
        }
        val name = line.substring(0, separator).trim()
        val value = line.substring(separator + 1).trim()
        if (!isValidHeaderName(name)) {
            throw IllegalArgumentException("Header line ${index + 1} has an invalid name.")
        }
        if (value.any { it == '\r' || it == '\n' }) {
            throw IllegalArgumentException("Header line ${index + 1} has a line break in its value.")
        }
        entries.add(HeaderEntry(name, value))
    }
    return entries
}

fun formatHeaderLines(headers: List<HeaderEntry>): String =
    headers.joinToString("\n") { "${it.name}: ${it.value}" }

object ProviderConfigCodec {
    fun encode(config: ProviderConfig): String {
        val document = buildJson {
            put("provider_id", config.providerId)
            put("provider_name", config.providerName)
            put("protocol", config.protocol.id)
            put("model", config.model)
            put("endpoint", config.endpoint)
            put("key_id", config.keyId)
            put("headers", jsonArr(config.headers.map { header ->
                jsonObj(
                    "name" to jsonString(header.name),
                    "value" to jsonString(header.value),
                )
            }))
        }
        return Json.stringify(document, pretty = true) + "\n"
    }

    fun decode(text: String): ProviderConfig {
        val root = Json.parse(text).obj("provider config")
        val headers = root.fields["headers"]?.let { raw ->
            raw.arr("headers").items.map { item ->
                val obj = item.obj("header")
                HeaderEntry(obj.requireString("name"), obj.requireString("value"))
            }
        } ?: emptyList()
        return ProviderConfig(
            providerId = root.optString("provider_id").orEmpty(),
            providerName = root.optString("provider_name").orEmpty(),
            protocol = AiProtocol.fromId(root.optString("protocol")),
            model = root.optString("model").orEmpty(),
            endpoint = root.optString("endpoint").orEmpty(),
            headers = headers,
            keyId = root.optString("key_id")?.takeIf { it.isNotBlank() } ?: ProviderConfig.DEFAULT_KEY_ID,
        )
    }
}
