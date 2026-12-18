package org.clopsie.app.ai

import android.content.Context
import androidx.compose.runtime.Immutable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

sealed interface RefreshStatus {
    data object Idle : RefreshStatus
    data object Refreshing : RefreshStatus
    data class Success(val message: String) : RefreshStatus
    data class Failure(val message: String) : RefreshStatus
}

@Immutable
data class CatalogState(
    val loaded: Boolean = false,
    val catalog: Catalog? = null,
    val origin: String = "",
    val refresh: RefreshStatus = RefreshStatus.Idle,
)

/**
 * Loads the bundled models.dev compact index, keeps a validated refresh cache,
 * and applies refreshes with validation and rollback: a bad download or write
 * never replaces the working catalog.
 */
class CatalogRepository(context: Context) {
    private val appContext = context.applicationContext
    private val aiDir = File(appContext.filesDir, "ai")
    private val cacheFile = File(aiDir, "catalog.json")
    private val tempFile = File(aiDir, "catalog.json.tmp")
    private val backupFile = File(aiDir, "catalog.json.bak")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _state = MutableStateFlow(CatalogState())
    val state: StateFlow<CatalogState> = _state.asStateFlow()

    @Volatile
    private var loadStarted = false

    /** Starts loading the cache/bundled index on Dispatchers.IO; safe on the main thread. */
    @Synchronized
    fun ensureLoaded() {
        if (loadStarted) return
        loadStarted = true
        scope.launch { loadBlocking() }
    }

    private fun loadBlocking() {
        val cached = readValid(cacheFile)
        if (cached != null) {
            _state.value = CatalogState(
                loaded = true,
                catalog = cached,
                origin = "Validated cache",
                refresh = RefreshStatus.Idle,
            )
            return
        }
        val bundled = readBundled()
        if (bundled != null) {
            _state.value = CatalogState(
                loaded = true,
                catalog = bundled,
                origin = "Bundled models.dev index",
                refresh = RefreshStatus.Idle,
            )
        } else {
            _state.value = CatalogState(
                loaded = true,
                catalog = null,
                origin = "Unavailable",
                refresh = RefreshStatus.Failure("Bundled catalog could not be read."),
            )
        }
    }

    fun refresh() {
        if (_state.value.refresh is RefreshStatus.Refreshing) return
        val previous = _state.value
        _state.value = previous.copy(refresh = RefreshStatus.Refreshing)
        scope.launch { refreshBlocking(previous) }
    }

    private fun refreshBlocking(previous: CatalogState) {
        try {
            val payload = download(DEFAULT_REFRESH_URL)
            val catalog = CatalogCodec.parseFlexible(payload)
            if (catalog.providerCount == 0 || catalog.modelCount == 0) {
                throw CatalogValidationException("catalog: refresh returned no providers or models")
            }
            writeCacheWithRollback(CatalogCodec.encode(catalog))
            _state.value = CatalogState(
                loaded = true,
                catalog = catalog,
                origin = "Refreshed online",
                refresh = RefreshStatus.Success(
                    "Refreshed ${catalog.providerCount} providers and ${catalog.modelCount} models.",
                ),
            )
        } catch (error: Exception) {
            val kept = previous.catalog ?: _state.value.catalog
            val counts = kept?.let { " Kept ${it.providerCount} providers and ${it.modelCount} models." }.orEmpty()
            _state.value = CatalogState(
                loaded = true,
                catalog = kept,
                origin = previous.origin,
                refresh = RefreshStatus.Failure(
                    "Refresh failed; previous catalog kept.$counts ${error.message ?: error.javaClass.simpleName}",
                ),
            )
        }
    }

    private fun writeCacheWithRollback(content: String) {
        aiDir.mkdirs()
        tempFile.writeText(content)
        val hadCache = cacheFile.exists()
        try {
            if (hadCache) {
                backupFile.delete()
                if (!cacheFile.renameTo(backupFile)) {
                    cacheFile.copyTo(backupFile, overwrite = true)
                    if (!cacheFile.delete()) throw IOException("Could not move old cache aside.")
                }
            }
            if (!tempFile.renameTo(cacheFile)) {
                tempFile.copyTo(cacheFile, overwrite = true)
                if (!tempFile.delete()) tempFile.deleteOnExit()
            }
            backupFile.delete()
        } catch (error: Exception) {
            // Roll back to the last working cache if possible.
            if (!cacheFile.exists() && backupFile.exists()) {
                backupFile.renameTo(cacheFile)
            }
            tempFile.delete()
            throw error
        }
    }

    private fun readValid(file: File): Catalog? = try {
        if (!file.isFile) null else CatalogCodec.parseFlexible(file.readText())
    } catch (_: Exception) {
        null
    }

    private fun readBundled(): Catalog? = try {
        val text = appContext.assets.open(BUNDLED_ASSET).bufferedReader(Charsets.UTF_8).use { it.readText() }
        CatalogCodec.parseFlexible(text)
    } catch (_: Exception) {
        null
    }

    private fun download(url: String): String {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 30_000
            connection.instanceFollowRedirects = true
            connection.requestMethod = "GET"
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "Clopsie/0.1.0")
            val code = connection.responseCode
            if (code !in 200..299) throw IOException("HTTP $code from catalog source")
            val input = connection.inputStream
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(32 * 1024)
            var total = 0
            input.use { stream ->
                while (true) {
                    val read = stream.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > MAX_DOWNLOAD_BYTES) throw IOException("Catalog download exceeded 8 MiB limit")
                    out.write(buffer, 0, read)
                }
            }
            return out.toString("UTF-8")
        } finally {
            connection.disconnect()
        }
    }

    companion object {
        const val BUNDLED_ASSET = "models-dev.catalog.json"
        const val DEFAULT_REFRESH_URL = "https://models.dev/api.json"
        private const val MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024
    }
}

class ProviderConfigStore(context: Context) {
    private val appContext = context.applicationContext
    private val file = File(appContext.filesDir, "ai/provider_config.json")
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Any()
    private var savedBeforeLoad = false

    private val _config = MutableStateFlow(ProviderConfig())
    val config: StateFlow<ProviderConfig> = _config.asStateFlow()

    private val _loaded = MutableStateFlow(false)
    val loaded: StateFlow<Boolean> = _loaded.asStateFlow()

    init {
        scope.launch {
            val stored = try {
                if (file.isFile) ProviderConfigCodec.decode(file.readText()) else ProviderConfig()
            } catch (_: Exception) {
                ProviderConfig()
            }
            synchronized(lock) {
                if (!savedBeforeLoad) _config.value = stored
                _loaded.value = true
            }
        }
    }

    /** Writes the config on Dispatchers.IO, then publishes it to the StateFlow. */
    suspend fun save(config: ProviderConfig) {
        withContext(Dispatchers.IO) {
            file.parentFile?.mkdirs()
            file.writeText(ProviderConfigCodec.encode(config))
        }
        synchronized(lock) {
            savedBeforeLoad = true
            _config.value = config
        }
    }
}
