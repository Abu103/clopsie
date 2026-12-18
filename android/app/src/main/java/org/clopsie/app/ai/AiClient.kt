package org.clopsie.app.ai

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

data class ConnectionTestResult(
    val ok: Boolean,
    val latencyMs: Long,
    val message: String,
)

data class AnalysisResult(
    val ok: Boolean,
    val text: String,
    val error: String?,
    val elapsedMs: Long,
)

/**
 * Performs explicit, user-triggered AI requests. Only JSON prompt text and
 * AREC sidecar text are ever sent; no method accepts a video path or bytes.
 */
class AiClient {
    fun testConnection(config: ProviderConfig, apiKey: String): ConnectionTestResult {
        val errors = config.validate()
        if (errors.isNotEmpty()) {
            return ConnectionTestResult(false, 0, errors.joinToString(" "))
        }
        val started = System.nanoTime()
        return try {
            val spec = AiAdapters.buildRequest(
                protocol = config.protocol,
                endpoint = config.endpoint,
                apiKey = apiKey,
                customHeaders = config.headers,
                prompt = AiAdapters.connectionTestPrompt(config.model),
            )
            val body = execute(spec, config.protocol)
            val reply = AiAdapters.parseResponse(config.protocol, body)
            val elapsed = elapsedMs(started)
            ConnectionTestResult(
                ok = true,
                latencyMs = elapsed,
                message = "Connected in $elapsed ms. Reply: ${reply.replace('\n', ' ').take(80)}",
            )
        } catch (error: Exception) {
            ConnectionTestResult(false, elapsedMs(started), describe(error))
        }
    }

    fun analyzeText(config: ProviderConfig, apiKey: String, kind: String, content: String): AnalysisResult {
        val started = System.nanoTime()
        return try {
            val errors = config.validate()
            if (errors.isNotEmpty()) throw IllegalArgumentException(errors.joinToString(" "))
            val prompt = AiAdapters.analysisPrompt(config.model, kind, content)
            val spec = AiAdapters.buildRequest(
                protocol = config.protocol,
                endpoint = config.endpoint,
                apiKey = apiKey,
                customHeaders = config.headers,
                prompt = prompt,
            )
            val body = execute(spec, config.protocol)
            val reply = AiAdapters.parseResponse(config.protocol, body)
            AnalysisResult(true, reply, null, elapsedMs(started))
        } catch (error: Exception) {
            AnalysisResult(false, "", describe(error), elapsedMs(started))
        }
    }

    private fun execute(spec: HttpRequestSpec, protocol: AiProtocol): String {
        val url = URL(spec.url)
        val connection = url.openConnection() as HttpURLConnection
        try {
            connection.requestMethod = spec.method
            connection.connectTimeout = 15_000
            connection.readTimeout = 60_000
            connection.instanceFollowRedirects = false
            connection.doOutput = spec.method != "GET"
            connection.useCaches = false
            for ((name, value) in spec.headers) {
                connection.setRequestProperty(name, value)
            }
            if (spec.method != "GET") {
                val payload = spec.body.toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(payload.size)
                connection.outputStream.use { it.write(payload) }
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.use { readLimited(it) }.orEmpty()
            if (code !in 200..299) {
                val message = AiAdapters.parseErrorMessage(protocol, body)
                throw AiRequestException(code, "HTTP $code: $message")
            }
            return body
        } finally {
            connection.disconnect()
        }
    }

    private fun readLimited(input: java.io.InputStream): String {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            total += read
            if (total > MAX_RESPONSE_BYTES) throw IOException("Provider response exceeded 2 MiB limit.")
            out.write(buffer, 0, read)
        }
        return out.toString("UTF-8")
    }

    private fun elapsedMs(startedNanos: Long): Long =
        ((System.nanoTime() - startedNanos) / 1_000_000L).coerceAtLeast(0)

    private fun describe(error: Exception): String =
        error.message?.takeIf { it.isNotBlank() } ?: error.javaClass.simpleName

    companion object {
        private const val MAX_RESPONSE_BYTES = 2 * 1024 * 1024
    }
}
