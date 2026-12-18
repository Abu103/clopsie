package org.clopsie.app.ai

import androidx.compose.runtime.Immutable
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.JsonObjectBuilder
import org.clopsie.app.core.arr
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonObj
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optArray
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireArray
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings

@Immutable
data class CatalogModel(
    val id: String,
    val name: String,
)

@Immutable
data class CatalogProvider(
    val id: String,
    val name: String,
    val api: String?,
    val npm: String?,
    val env: List<String>,
    val models: List<CatalogModel>,
)

@Immutable
data class CatalogSearchHit(
    val provider: CatalogProvider,
    val model: CatalogModel?,
)

@Immutable
data class Catalog(
    val providers: List<CatalogProvider>,
) {
    val providerCount: Int get() = providers.size
    val modelCount: Int by lazy(LazyThreadSafetyMode.PUBLICATION) { providers.sumOf { it.models.size } }

    /**
     * Case-insensitive search across provider ids/names and model ids/names.
     * Provider hits come before model hits, each in catalog order. Mirrors
     * packages/ai-catalog so both clients behave the same.
     */
    fun search(query: String, limit: Int = 50): List<CatalogSearchHit> {
        if (limit <= 0) return emptyList()
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) {
            return providers.take(limit).map { CatalogSearchHit(it, null) }
        }
        val hits = ArrayList<CatalogSearchHit>()
        for (provider in providers) {
            if (hits.size >= limit) break
            if (provider.id.lowercase().contains(needle) || provider.name.lowercase().contains(needle)) {
                hits.add(CatalogSearchHit(provider, null))
            }
        }
        outer@ for (provider in providers) {
            for (model in provider.models) {
                if (hits.size >= limit) break@outer
                if (model.id.lowercase().contains(needle) || model.name.lowercase().contains(needle)) {
                    hits.add(CatalogSearchHit(provider, model))
                }
            }
        }
        return hits
    }

    fun provider(id: String): CatalogProvider? = providers.firstOrNull { it.id == id }
}

class CatalogValidationException(message: String) : Exception(message)

object CatalogCodec {
    /**
     * Parse either the compact Clopsie index (an array of providers) or the
     * upstream models.dev API document (an object keyed by provider id) and
     * validate the result.
     */
    fun parseFlexible(text: String): Catalog {
        val root = try {
            Json.parse(text)
        } catch (error: JsonException) {
            throw CatalogValidationException("catalog: invalid JSON (${error.message})")
        }
        return when (root) {
            is JsonValue.Arr -> validate(root)
            is JsonValue.Obj -> validate(convertModelsDevObject(root))
            else -> throw CatalogValidationException("catalog: expected an array of providers or a models.dev object")
        }
    }

    fun validateJsonValue(root: JsonValue): Catalog = validate(root)

    fun encode(catalog: Catalog): String {
        val array = jsonArr(catalog.providers.map { provider ->
            buildJson {
                put("id", provider.id)
                put("name", provider.name)
                provider.api?.let { put("api", it) }
                provider.npm?.let { put("npm", it) }
                if (provider.env.isNotEmpty()) {
                    put("env", jsonArr(provider.env.map { jsonString(it) }))
                }
                put("models", jsonArr(provider.models.map { model ->
                    jsonObj(
                        "id" to jsonString(model.id),
                        "name" to jsonString(model.name),
                    )
                }))
            }
        })
        return Json.stringify(array, pretty = true) + "\n"
    }

    private fun convertModelsDevObject(root: JsonValue.Obj): JsonValue.Arr {
        val providers = ArrayList<JsonValue>()
        for ((providerId, raw) in root.fields) {
            val provider = try {
                raw.obj("provider \"$providerId\"")
            } catch (error: JsonException) {
                throw CatalogValidationException("catalog: ${error.message}")
            }
            val name = provider.optString("name") ?: providerId
            val modelsObject = provider.fields["models"]
            val models = ArrayList<JsonValue>()
            if (modelsObject is JsonValue.Obj) {
                for ((modelId, rawModel) in modelsObject.fields) {
                    val modelName = if (rawModel is JsonValue.Obj) {
                        rawModel.optString("name") ?: modelId
                    } else {
                        modelId
                    }
                    models.add(jsonObj(
                        "id" to jsonString(modelId),
                        "name" to jsonString(modelName),
                    ))
                }
            }
            val builder = JsonObjectBuilder()
            builder.put("id", providerId)
            builder.put("name", name)
            provider.optString("api")?.let { builder.put("api", it) }
            provider.optString("npm")?.let { builder.put("npm", it) }
            provider.fields["env"]?.let { builder.put("env", it) }
            builder.put("models", jsonArr(models))
            providers.add(builder.build())
        }
        return jsonArr(providers)
    }

    private fun validate(root: JsonValue): Catalog {
        val array = try {
            root.arr("catalog")
        } catch (error: JsonException) {
            throw CatalogValidationException("catalog: expected an array of providers")
        }
        if (array.items.isEmpty()) {
            throw CatalogValidationException("catalog: expected at least one provider")
        }
        val providerIds = HashSet<String>()
        val providers = ArrayList<CatalogProvider>(array.items.size)
        array.items.forEachIndexed { providerIndex, rawProvider ->
            if (rawProvider !is JsonValue.Obj) {
                throw CatalogValidationException("catalog: provider at index $providerIndex must be an object")
            }
            val id = requiredString(rawProvider, "id", "provider[$providerIndex].id")
            if (!providerIds.add(id)) {
                throw CatalogValidationException("catalog: duplicate provider id \"$id\"")
            }
            val name = requiredString(rawProvider, "name", "provider \"$id\".name")
            val api = optionalString(rawProvider, "api", "provider \"$id\".api")
            val npm = optionalString(rawProvider, "npm", "provider \"$id\".npm")
            val env = optionalStringArray(rawProvider, "env", "provider \"$id\".env")
            val rawModels = try {
                rawProvider.requireArray("models")
            } catch (error: JsonException) {
                throw CatalogValidationException("catalog: provider \"$id\" must list at least one model")
            }
            if (rawModels.items.isEmpty()) {
                throw CatalogValidationException("catalog: provider \"$id\" must list at least one model")
            }
            val modelIds = HashSet<String>()
            val models = ArrayList<CatalogModel>(rawModels.items.size)
            rawModels.items.forEachIndexed { modelIndex, rawModel ->
                if (rawModel !is JsonValue.Obj) {
                    throw CatalogValidationException(
                        "catalog: provider \"$id\" model at index $modelIndex must be an object",
                    )
                }
                val modelId = requiredString(rawModel, "id", "provider \"$id\" model[$modelIndex].id")
                if (!modelIds.add(modelId)) {
                    throw CatalogValidationException("catalog: provider \"$id\" has duplicate model id \"$modelId\"")
                }
                val modelName = requiredString(rawModel, "name", "provider \"$id\" model \"$modelId\".name")
                models.add(CatalogModel(modelId, modelName))
            }
            providers.add(
                CatalogProvider(
                    id = id,
                    name = name,
                    api = api,
                    npm = npm,
                    env = env,
                    models = models,
                ),
            )
        }
        return Catalog(providers)
    }

    private fun requiredString(obj: JsonValue.Obj, key: String, context: String): String {
        val value = try {
            obj.requireString(key)
        } catch (error: JsonException) {
            throw CatalogValidationException("catalog: $context must be a non-empty string")
        }
        if (value.isBlank()) {
            throw CatalogValidationException("catalog: $context must be a non-empty string")
        }
        return value
    }

    private fun optionalString(obj: JsonValue.Obj, key: String, context: String): String? {
        if (!obj.fields.containsKey(key)) return null
        val value = try {
            obj.optString(key)
        } catch (error: JsonException) {
            throw CatalogValidationException("catalog: $context must be a non-empty string")
        }
        if (value == null) {
            throw CatalogValidationException("catalog: $context must be a non-empty string")
        }
        if (value.isBlank()) {
            throw CatalogValidationException("catalog: $context must be a non-empty string")
        }
        return value
    }

    private fun optionalStringArray(obj: JsonValue.Obj, key: String, context: String): List<String> {
        val value = obj.optArray(key) ?: return emptyList()
        return try {
            value.strings(context)
        } catch (error: JsonException) {
            throw CatalogValidationException("catalog: $context must be an array of strings")
        }
    }
}
