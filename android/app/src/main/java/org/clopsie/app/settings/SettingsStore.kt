package org.clopsie.app.settings

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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

data class AppSettings(
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val dynamicColor: Boolean = true,
    val reducedMotion: Boolean = false,
    val defaultProfile: RecordingProfile = RecordingProfile.BALANCED,
    val recordingBackend: RecordingBackendPreference = RecordingBackendPreference.AUTO,
)

class SettingsStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val _settings = MutableStateFlow(read())
    val settings: StateFlow<AppSettings> = _settings.asStateFlow()

    fun setThemeMode(mode: ThemeMode) = mutate { it.copy(themeMode = mode) }
    fun setDynamicColor(enabled: Boolean) = mutate { it.copy(dynamicColor = enabled) }
    fun setReducedMotion(enabled: Boolean) = mutate { it.copy(reducedMotion = enabled) }
    fun setDefaultProfile(profile: RecordingProfile) = mutate { it.copy(defaultProfile = profile) }
    fun setRecordingBackend(preference: RecordingBackendPreference) =
        mutate { it.copy(recordingBackend = preference) }

    private fun mutate(transform: (AppSettings) -> AppSettings) {
        val next = transform(_settings.value)
        prefs.edit()
            .putString(KEY_THEME, next.themeMode.id)
            .putBoolean(KEY_DYNAMIC, next.dynamicColor)
            .putBoolean(KEY_REDUCED, next.reducedMotion)
            .putString(KEY_PROFILE, next.defaultProfile.id)
            .putString(KEY_BACKEND, next.recordingBackend.id)
            .apply()
        _settings.value = next
    }

    private fun read(): AppSettings = AppSettings(
        themeMode = ThemeMode.fromId(prefs.getString(KEY_THEME, null)),
        dynamicColor = prefs.getBoolean(KEY_DYNAMIC, true),
        reducedMotion = prefs.getBoolean(KEY_REDUCED, false),
        defaultProfile = RecordingProfile.fromId(prefs.getString(KEY_PROFILE, null)),
        recordingBackend = RecordingBackendPreference.fromId(prefs.getString(KEY_BACKEND, null)),
    )

    companion object {
        private const val PREFS_NAME = "clopsie_settings"
        private const val KEY_THEME = "theme_mode"
        private const val KEY_DYNAMIC = "dynamic_color"
        private const val KEY_REDUCED = "reduced_motion"
        private const val KEY_PROFILE = "default_profile"
        private const val KEY_BACKEND = "recording_backend"
    }
}
