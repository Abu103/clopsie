package org.clopsie.app.ai

import org.clopsie.app.core.Json
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonObj
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.requireArray
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireObject
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class AiTest {
    @Test
    fun endpointsNormalizeAcrossProtocols() {
        assertEquals(
            "https://api.openai.com/v1/chat/completions",
            AiAdapters.endpointFor(AiProtocol.OPENAI_COMPATIBLE, "https://api.openai.com/v1/", "gpt-4.1"),
        )
        assertEquals(
            "https://proxy.test/v1/chat/completions",
            AiAdapters.endpointFor(AiProtocol.OPENAI_COMPATIBLE, "https://proxy.test/v1/chat/completions", "m"),
        )
        assertEquals(
            "https://api.anthropic.com/v1/messages",
            AiAdapters.endpointFor(AiProtocol.ANTHROPIC, "https://api.anthropic.com", "claude"),
        )
        assertEquals(
            "https://proxy.test/v1/messages",
            AiAdapters.endpointFor(AiProtocol.ANTHROPIC, "https://proxy.test/v1", "claude"),
        )
        assertEquals(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
            AiAdapters.endpointFor(AiProtocol.GEMINI, "https://generativelanguage.googleapis.com", "gemini-2.5-flash"),
        )
        assertEquals(
            "https://proxy.test/v1beta/models/my%20model:generateContent",
            AiAdapters.endpointFor(AiProtocol.GEMINI, "https://proxy.test/v1beta", "my model"),
        )
        assertEquals(
            "https://proxy.test/custom:generateContent",
            AiAdapters.endpointFor(AiProtocol.GEMINI, "https://proxy.test/custom:generateContent", "ignored"),
        )
    }

    @Test
    fun openAiRequestCarriesAuthHeadersAndJsonMessages() {
        val spec = AiAdapters.buildRequest(
            protocol = AiProtocol.OPENAI_COMPATIBLE,
            endpoint = "https://proxy.test/v1",
            apiKey = "sk-test",
            customHeaders = listOf(HeaderEntry("X-Title", "Clopsie"), HeaderEntry("authorization", "Bearer custom")),
            prompt = AiPrompt("gpt-test", "system prompt", "user prompt", 64),
        )
        assertEquals("POST", spec.method)
        assertEquals("https://proxy.test/v1/chat/completions", spec.url)
        assertEquals("Bearer custom", spec.headers.entries.first { it.key.equals("authorization", true) }.value)
        assertEquals(1, spec.headers.keys.count { it.equals("authorization", true) })
        assertEquals("Clopsie", spec.headers["X-Title"])
        assertEquals("Clopsie/0.1.0", spec.headers["User-Agent"])
        val body = Json.parse(spec.body).obj()
        assertEquals("gpt-test", body.requireString("model"))
        assertEquals(64L, body.requireLong("max_tokens"))
        val messages = body.requireArray("messages")
        assertEquals(2, messages.items.size)
        assertEquals("system", messages.items[0].obj().requireString("role"))
        assertEquals("user prompt", messages.items[1].obj().requireString("content"))
        assertFalse(spec.body.contains("sk-test"))
    }

    @Test
    fun anthropicRequestUsesVersionAndSystemField() {
        val spec = AiAdapters.buildRequest(
            protocol = AiProtocol.ANTHROPIC,
            endpoint = "https://api.anthropic.com",
            apiKey = "key-123",
            customHeaders = emptyList(),
            prompt = AiPrompt("claude-test", "be brief", "hello", 128),
        )
        assertEquals("key-123", spec.headers["x-api-key"])
        assertEquals("2023-06-01", spec.headers["anthropic-version"])
        val body = Json.parse(spec.body).obj()
        assertEquals("be brief", body.requireString("system"))
        assertEquals("hello", body.requireArray("messages").items[0].obj().requireString("content"))
        assertEquals(128L, body.requireLong("max_tokens"))
    }

    @Test
    fun geminiRequestUsesHeaderKeyAndGenerateContentPath() {
        val spec = AiAdapters.buildRequest(
            protocol = AiProtocol.GEMINI,
            endpoint = "https://generativelanguage.googleapis.com",
            apiKey = "gem-key",
            customHeaders = emptyList(),
            prompt = AiPrompt("gemini-2.5-flash", "sys", "hello", 256),
        )
        assertTrue(spec.url.endsWith("/v1beta/models/gemini-2.5-flash:generateContent"))
        assertEquals("gem-key", spec.headers["x-goog-api-key"])
        val body = Json.parse(spec.body).obj()
        assertEquals("sys", body.requireObject("systemInstruction").requireArray("parts").items[0].obj().requireString("text"))
        assertEquals("hello", body.requireArray("contents").items[0].obj().requireArray("parts").items[0].obj().requireString("text"))
        assertEquals(256L, body.requireObject("generationConfig").requireLong("maxOutputTokens"))
    }

    @Test
    fun parsesResponsesForAllThreeProtocols() {
        val openAi = """{"choices":[{"message":{"role":"assistant","content":"OK"}}]}"""
        assertEquals("OK", AiAdapters.parseResponse(AiProtocol.OPENAI_COMPATIBLE, openAi))

        val openAiParts = """{"choices":[{"message":{"content":[{"type":"text","text":"Hel"},{"type":"text","text":"lo"}]}}]}"""
        assertEquals("Hello", AiAdapters.parseResponse(AiProtocol.OPENAI_COMPATIBLE, openAiParts))

        val anthropic = """{"content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"Answer"}]}"""
        assertEquals("Answer", AiAdapters.parseResponse(AiProtocol.ANTHROPIC, anthropic))

        val gemini = """{"candidates":[{"content":{"parts":[{"text":"ignored","thought":true},{"text":"Result"}]}}]}"""
        assertEquals("Result", AiAdapters.parseResponse(AiProtocol.GEMINI, gemini))
    }

    @Test
    fun rejectsEmptyOrBlockedResponses() {
        assertThrows(AiRequestException::class.java) {
            AiAdapters.parseResponse(AiProtocol.OPENAI_COMPATIBLE, """{"choices":[]}""")
        }
        assertThrows(AiRequestException::class.java) {
            AiAdapters.parseResponse(AiProtocol.ANTHROPIC, """{"content":[]}""")
        }
        assertThrows(AiRequestException::class.java) {
            AiAdapters.parseResponse(AiProtocol.GEMINI, """{"promptFeedback":{"blockReason":"SAFETY"}}""")
        }
        assertThrows(AiRequestException::class.java) {
            AiAdapters.parseResponse(AiProtocol.OPENAI_COMPATIBLE, "not json")
        }
    }

    @Test
    fun parsesProviderErrorMessages() {
        assertEquals(
            "bad key",
            AiAdapters.parseErrorMessage(AiProtocol.OPENAI_COMPATIBLE, """{"error":{"message":"bad key"}}"""),
        )
        assertEquals(
            "overloaded",
            AiAdapters.parseErrorMessage(AiProtocol.ANTHROPIC, """{"type":"error","error":{"type":"overloaded_error","message":"overloaded"}}"""),
        )
        assertEquals(
            "quota",
            AiAdapters.parseErrorMessage(AiProtocol.GEMINI, """{"error":{"code":429,"message":"quota"}}"""),
        )
        assertEquals("plain error", AiAdapters.parseErrorMessage(AiProtocol.OPENAI_COMPATIBLE, "plain error"))
    }

    @Test
    fun videoAndBinaryContentAreRejectedBeforeAnyRequest() {
        assertThrows(AiInputException::class.java) { AiInputPolicy.requireTextSource("recording.mp4") }
        assertThrows(AiInputException::class.java) { AiInputPolicy.requireTextSource("clip.MOV") }
        assertThrows(AiInputException::class.java) { AiInputPolicy.requireTextSource("archive.zip") }
        AiInputPolicy.requireTextSource("recording.arec")
        AiInputPolicy.requireTextSource("notes.txt")
        assertThrows(AiInputException::class.java) { AiInputPolicy.requireTextContent("abc\u0000def") }
        assertThrows(AiInputException::class.java) {
            AiAdapters.analysisPrompt("model", "text", "binary\u0000data")
        }
    }

    @Test
    fun analysisPromptIsTextOnlyAndClamped() {
        val longText = "a".repeat(AiInputPolicy.MAX_ANALYSIS_CHARS + 100)
        val prompt = AiAdapters.analysisPrompt("model", "AREC sidecar", longText)
        assertTrue(prompt.userPrompt.contains("Analyze this AREC sidecar evidence"))
        assertTrue(prompt.userPrompt.contains("[Truncated by Clopsie"))
        assertTrue(prompt.systemPrompt.contains("cannot see or hear the recording"))
        val spec = AiAdapters.buildRequest(
            AiProtocol.OPENAI_COMPATIBLE,
            "https://api.openai.com/v1",
            "key",
            emptyList(),
            prompt,
        )
        val body = Json.parse(spec.body).obj()
        val userContent = body.requireArray("messages").items[1].obj().requireString("content")
        assertEquals(prompt.userPrompt, userContent)
        assertFalse(body.fields.containsKey("file"))
        assertFalse(body.fields.containsKey("image"))
    }

    @Test
    fun headerParsingRejectsBadLines() {
        val headers = parseHeaderLines("X-One: 1\n# comment\n\nHTTP-Referer: https://example.test")
        assertEquals(2, headers.size)
        assertEquals(HeaderEntry("X-One", "1"), headers[0])
        assertEquals(
            "X-One: 1\nHTTP-Referer: https://example.test",
            formatHeaderLines(headers),
        )
        assertThrows(IllegalArgumentException::class.java) { parseHeaderLines("MissingColon") }
        assertThrows(IllegalArgumentException::class.java) { parseHeaderLines("Bad Name: value") }
    }

    @Test
    fun providerConfigValidatesAndRoundTrips() {
        val config = ProviderConfig(
            providerId = "anthropic",
            providerName = "Anthropic",
            protocol = AiProtocol.ANTHROPIC,
            model = "claude-test",
            endpoint = "https://api.anthropic.com",
            headers = listOf(HeaderEntry("X-Test", "yes")),
        )
        assertTrue(config.validate().isEmpty())
        val decoded = ProviderConfigCodec.decode(ProviderConfigCodec.encode(config))
        assertEquals(config, decoded)
        assertTrue(config.copy(model = "").validate().isNotEmpty())
        assertTrue(config.copy(endpoint = "ftp://bad").validate().isNotEmpty())
        assertTrue(config.copy(headers = listOf(HeaderEntry("Bad Name", "v"))).validate().isNotEmpty())
        assertTrue(config.copy(headers = listOf(HeaderEntry("X-Test", "a\nb"))).validate().isNotEmpty())
    }

    @Test
    fun inferProtocolFromCatalogMetadata() {
        val provider = CatalogProvider(
            id = "anthropic",
            name = "Anthropic",
            api = "https://api.anthropic.com",
            npm = "@ai-sdk/anthropic",
            env = emptyList(),
            models = listOf(CatalogModel("claude", "Claude")),
        )
        assertEquals(AiProtocol.ANTHROPIC, inferProtocol(provider))
        assertEquals(AiProtocol.GEMINI, inferProtocol(provider.copy(npm = "@ai-sdk/google", api = null)))
        assertEquals(AiProtocol.OPENAI_COMPATIBLE, inferProtocol(provider.copy(npm = "@ai-sdk/openai-compatible", api = "https://api.openai.com/v1")))
    }

    @Test
    fun aesGcmRoundTripsAndDetectsTampering() {
        val generator = KeyGenerator.getInstance("AES")
        generator.init(256)
        val key: SecretKey = generator.generateKey()
        val first = AesGcm.encrypt(key, "secret-api-key".toByteArray())
        val second = AesGcm.encrypt(key, "secret-api-key".toByteArray())
        assertTrue(first != second)
        assertEquals("secret-api-key", String(AesGcm.decrypt(key, first)))
        val raw = java.util.Base64.getDecoder().decode(first)
        raw[raw.size - 1] = (raw[raw.size - 1].toInt() xor 0x01).toByte()
        val tampered = java.util.Base64.getEncoder().encodeToString(raw)
        assertThrows(Exception::class.java) { AesGcm.decrypt(key, tampered) }
    }

    @Test
    fun unusedImportsGuard() {
        val doc = buildJson {
            put("items", jsonArr(listOf(jsonObj("a" to jsonString("b")))))
        }
        assertEquals(listOf("b"), Json.parse(Json.stringify(doc)).obj().requireArray("items").items[0].obj().requireString("a").let { listOf(it) })
    }
}
