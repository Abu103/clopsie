package org.clopsie.app.ai

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class CatalogTest {
    private fun assetFile(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
        repeat(6) {
            val current = dir ?: return@repeat
            val direct = File(current, "src/main/assets/models-dev.catalog.json")
            if (direct.isFile) return direct
            val module = File(current, "app/src/main/assets/models-dev.catalog.json")
            if (module.isFile) return module
            val android = File(current, "android/app/src/main/assets/models-dev.catalog.json")
            if (android.isFile) return android
            dir = current.parentFile
        }
        error("models-dev.catalog.json not found from ${System.getProperty("user.dir")}")
    }

    @Test
    fun bundledAssetHasExpectedProvidersAndModels() {
        val catalog = CatalogCodec.parseFlexible(assetFile().readText())
        assertEquals(332, catalog.providerCount)
        assertEquals(10_353, catalog.modelCount)
        assertTrue(catalog.providers.all { it.id.isNotBlank() && it.name.isNotBlank() && it.models.isNotEmpty() })
        assertNotNull(catalog.provider("anthropic"))
        assertNotNull(catalog.provider("openai"))
    }

    @Test
    fun searchPrefersProviderHitsThenModelsCaseInsensitively() {
        val catalog = CatalogCodec.parseFlexible(assetFile().readText())
        val providerHits = catalog.search("ANTHROPIC", 10)
        assertTrue(providerHits.isNotEmpty())
        assertEquals("anthropic", providerHits.first().provider.id)
        assertEquals(null, providerHits.first().model)

        val modelHits = catalog.search("claude-sonnet", 10)
        assertTrue(modelHits.isNotEmpty())
        assertTrue(modelHits.any { it.model != null })
        assertTrue(modelHits.all { hit ->
            hit.provider.id.contains("claude-sonnet", true) ||
                hit.provider.name.contains("claude-sonnet", true) ||
                (hit.model?.id?.contains("claude-sonnet", true) == true) ||
                (hit.model?.name?.contains("claude-sonnet", true) == true)
        })

        assertEquals(3, catalog.search("", 3).size)
        assertEquals(0, catalog.search("anything", 0).size)
    }

    @Test
    fun parsesUpstreamModelsDevObjectShape() {
        val upstream = """
            {
              "acme": {
                "name": "Acme AI",
                "api": "https://api.acme.test/v1",
                "npm": "@ai-sdk/openai-compatible",
                "env": ["ACME_API_KEY"],
                "models": {
                  "acme-1": {"name": "Acme One"},
                  "acme-2": {}
                }
              }
            }
        """.trimIndent()
        val catalog = CatalogCodec.parseFlexible(upstream)
        assertEquals(1, catalog.providerCount)
        assertEquals(2, catalog.modelCount)
        val provider = catalog.provider("acme")!!
        assertEquals("Acme AI", provider.name)
        assertEquals("https://api.acme.test/v1", provider.api)
        assertEquals(listOf("ACME_API_KEY"), provider.env)
        assertEquals("acme-2", provider.models[1].id)
        assertEquals("acme-2", provider.models[1].name)
    }

    @Test
    fun encodeRoundTrips() {
        val catalog = CatalogCodec.parseFlexible(assetFile().readText())
        val encoded = CatalogCodec.encode(catalog)
        val again = CatalogCodec.parseFlexible(encoded)
        assertEquals(catalog.providerCount, again.providerCount)
        assertEquals(catalog.modelCount, again.modelCount)
        assertEquals(catalog.providers[0].id, again.providers[0].id)
        assertEquals(catalog.providers[0].models.first().id, again.providers[0].models.first().id)
    }

    @Test
    fun rejectsInvalidCatalogs() {
        assertThrows(CatalogValidationException::class.java) { CatalogCodec.parseFlexible("[]") }
        assertThrows(CatalogValidationException::class.java) { CatalogCodec.parseFlexible("{}") }
        assertThrows(CatalogValidationException::class.java) { CatalogCodec.parseFlexible("not json") }
        assertThrows(CatalogValidationException::class.java) {
            CatalogCodec.parseFlexible(
                """[{"id":"a","name":"A","models":[]}]""",
            )
        }
        assertThrows(CatalogValidationException::class.java) {
            CatalogCodec.parseFlexible(
                """[{"id":"a","name":"A","models":[{"id":"m","name":"M"}]},{"id":"a","name":"B","models":[{"id":"m","name":"M"}]}]""",
            )
        }
        assertThrows(CatalogValidationException::class.java) {
            CatalogCodec.parseFlexible(
                """[{"id":"a","name":"A","models":[{"id":"m","name":"M"},{"id":"m","name":"M2"}]}]""",
            )
        }
        assertThrows(CatalogValidationException::class.java) {
            CatalogCodec.parseFlexible(
                """[{"id":"a","name":"A","models":[{"id":"m","name":""}]}]""",
            )
        }
        assertThrows(CatalogValidationException::class.java) {
            CatalogCodec.parseFlexible(
                """[{"id":"a","name":"A","env":[1],"models":[{"id":"m","name":"M"}]}]""",
            )
        }
    }
}
