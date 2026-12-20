package org.clopsie.app.settings

import android.content.Context
import android.content.SharedPreferences
import androidx.compose.runtime.Immutable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.privilege.RecordingBackendPreference
import org.clopsie.app.recording.RecordingProfile

enum class ThemeMode(val id: String, val label: String) {
    SYSTEM("system", "System"),
    LIGHT("light", "Light"),
    DARK("dark", "Dark");

    companion object {
        fun fromId(id: String?): ThemeMode = entries.firstOrNull { it.id == id } ?: SYSTEM
    }
}

@Immutable
data class AppSettings(
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val dynamicColor: Boolean = true,
    val reducedMotion: Boolean = false,
    val defaultProfile: RecordingProfile = RecordingProfile.BALANCED,
    val recordingBackend: RecordingBackendPreference = RecordingBackendPreference.AUTO,
    val interactionCapture: Boolean = false,
    val interactionTextCapture: Boolean = false,
    /** Independent of interactionCapture: remote-control consent, off by default. */
    val agentBridgeEnabled: Boolean = false,
)

class SettingsStore(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val persistDispatcher = Dispatchers.IO.limitedParallelism(1)
    private val lock = Any()
    private var loaded = false
    private val pendingTransforms = ArrayList<(AppSettings) -> AppSettings>()

    // SharedPreferences creation performs a disk read, so it only happens on IO.
    private val prefs: SharedPreferences by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private val _settings = MutableStateFlow(AppSettings())
    val settings: StateFlow<AppSettings> = _settings.asStateFlow()

    init {
        scope.launch {
            val stored = try {
                read()
            } catch (_: Exception) {
                AppSettings()
            }
            var mergedToPersist: AppSettings? = null
            synchronized(lock) {
                var merged = stored
                for (transform in pendingTransforms) {
                    merged = transform(merged)
                }
                if (pendingTransforms.isNotEmpty()) mergedToPersist = merged
                pendingTransforms.clear()
                loaded = true
                _settings.value = merged
            }
            mergedToPersist?.let { persistOnIo(it) }
        }
    }

    fun setThemeMode(mode: ThemeMode) = mutate { it.copy(themeMode = mode) }
    fun setDynamicColor(enabled: Boolean) = mutate { it.copy(dynamicColor = enabled) }
    fun setReducedMotion(enabled: Boolean) = mutate { it.copy(reducedMotion = enabled) }
    fun setDefaultProfile(profile: RecordingProfile) = mutate { it.copy(defaultProfile = profile) }
    fun setRecordingBackend(preference: RecordingBackendPreference) =
        mutate { it.copy(recordingBackend = preference) }
    fun setInteractionCapture(enabled: Boolean) = mutate { it.copy(interactionCapture = enabled) }
    fun setInteractionTextCapture(enabled: Boolean) = mutate { it.copy(interactionTextCapture = enabled) }
    fun setAgentBridgeEnabled(enabled: Boolean) = mutate { it.copy(agentBridgeEnabled = enabled) }

    private fun mutate(transform: (AppSettings) -> AppSettings) {
        var persistNow: AppSettings? = null
        synchronized(lock) {
            _settings.value = transform(_settings.value)
            if (loaded) {
                persistNow = _settings.value
            } else {
                // Apply over the stored settings once the IO load finishes so untouched
                // fields are never overwritten with defaults.
                pendingTransforms.add(transform)
            }
        }
        persistNow?.let { next ->
            scope.launch(persistDispatcher) {
                try {
                    persist(next)
                } catch (_: Exception) {
                    // Keep the in-memory setting usable.
                }
            }
        }
    }

    private fun persistOnIo(settings: AppSettings) {
        scope.launch(persistDispatcher) {
            try {
                persist(settings)
            } catch (_: Exception) {
                // Keep the in-memory setting usable.
            }
        }
    }

    private fun persist(settings: AppSettings) {
        prefs.edit()
            .putString(KEY_THEME, settings.themeMode.id)
            .putBoolean(KEY_DYNAMIC, settings.dynamicColor)
            .putBoolean(KEY_REDUCED, settings.reducedMotion)
            .putString(KEY_PROFILE, settings.defaultProfile.id)
            .putString(KEY_BACKEND, settings.recordingBackend.id)
            .putBoolean(KEY_INTERACTION, settings.interactionCapture)
            .putBoolean(KEY_INTERACTION_TEXT, settings.interactionTextCapture)
            .putBoolean(KEY_AGENT_BRIDGE, settings.agentBridgeEnabled)
            .apply()
    }

    private fun read(): AppSettings = AppSettings(
        themeMode = ThemeMode.fromId(prefs.getString(KEY_THEME, null)),
        dynamicColor = prefs.getBoolean(KEY_DYNAMIC, true),
        reducedMotion = prefs.getBoolean(KEY_REDUCED, false),
        defaultProfile = RecordingProfile.fromId(prefs.getString(KEY_PROFILE, null)),
        recordingBackend = RecordingBackendPreference.fromId(prefs.getString(KEY_BACKEND, null)),
        interactionCapture = prefs.getBoolean(KEY_INTERACTION, false),
        interactionTextCapture = prefs.getBoolean(KEY_INTERACTION_TEXT, false),
        agentBridgeEnabled = prefs.getBoolean(KEY_AGENT_BRIDGE, false),
    )

    companion object {
        private const val PREFS_NAME = "clopsie_settings"
        private const val KEY_THEME = "theme_mode"
        private const val KEY_DYNAMIC = "dynamic_color"
        private const val KEY_REDUCED = "reduced_motion"
        private const val KEY_PROFILE = "default_profile"
        private const val KEY_BACKEND = "recording_backend"
        private const val KEY_INTERACTION = "interaction_capture"
        private const val KEY_INTERACTION_TEXT = "interaction_text_capture"
        private const val KEY_AGENT_BRIDGE = "agent_bridge_enabled"
    }
}
