package org.clopsie.app.bridge.commands

data class AppOpSpec(
    val op: String,             // canonical uppercase token
    val title: String,
    val category: String,
    val uidScoped: Boolean,
    val allowedModes: List<String>,
    val effect: String,
)

/**
 * Curated app-op catalog. Only tokens in this catalog can be changed through
 * the bridge; everything else reported by `appops get` is read-only.
 */
object AppOpsCatalog {
    const val CATEGORY_CAMERA_MIC = "Camera and microphone"
    const val CATEGORY_LOCATION = "Location"
    const val CATEGORY_CLIPBOARD_USAGE = "Clipboard and usage"
    const val CATEGORY_OTHER = "Other"

    val allModes: List<String> = listOf("default", "allow", "foreground", "ignore", "deny")

    val ops: List<AppOpSpec> = listOf(
        AppOpSpec(
            op = "CAMERA",
            title = "Camera",
            category = CATEGORY_CAMERA_MIC,
            uidScoped = true,
            allowedModes = allModes,
            effect = "Ignore: the app receives empty camera frames. Deny: the app gets a SecurityException and may crash.",
        ),
        AppOpSpec(
            op = "RECORD_AUDIO",
            title = "Microphone",
            category = CATEGORY_CAMERA_MIC,
            uidScoped = true,
            allowedModes = allModes,
            effect = "Ignore: the app receives silence. Deny: the app gets a SecurityException and may crash.",
        ),
        AppOpSpec(
            op = "FINE_LOCATION",
            title = "Precise location",
            category = CATEGORY_LOCATION,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "foreground", "ignore", "deny"),
            effect = "Ignore: the app receives no location fixes. Deny: location calls fail with SecurityException.",
        ),
        AppOpSpec(
            op = "COARSE_LOCATION",
            title = "Approximate location",
            category = CATEGORY_LOCATION,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "foreground", "ignore", "deny"),
            effect = "Ignore: the app receives no coarse location. Deny: location calls fail with SecurityException.",
        ),
        AppOpSpec(
            op = "BACKGROUND_LOCATION",
            title = "Background location",
            category = CATEGORY_LOCATION,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "foreground", "ignore", "deny"),
            effect = "Foreground only: location is limited while the app is in use.",
        ),
        AppOpSpec(
            op = "READ_CLIPBOARD",
            title = "Read clipboard",
            category = CATEGORY_CLIPBOARD_USAGE,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app sees an empty clipboard.",
        ),
        AppOpSpec(
            op = "WRITE_CLIPBOARD",
            title = "Write clipboard",
            category = CATEGORY_CLIPBOARD_USAGE,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot write to the shared clipboard.",
        ),
        AppOpSpec(
            op = "GET_USAGE_STATS",
            title = "Usage access",
            category = CATEGORY_CLIPBOARD_USAGE,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot read app usage statistics.",
        ),
        AppOpSpec(
            op = "SYSTEM_ALERT_WINDOW",
            title = "Display over other apps",
            category = CATEGORY_CLIPBOARD_USAGE,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot draw overlays over other apps.",
        ),
        AppOpSpec(
            op = "POST_NOTIFICATION",
            title = "Post notifications",
            category = CATEGORY_CLIPBOARD_USAGE,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot post notifications.",
        ),
        AppOpSpec(
            op = "RUN_IN_BACKGROUND",
            title = "Run in background",
            category = CATEGORY_OTHER,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app is restricted from running in the background.",
        ),
        AppOpSpec(
            op = "RUN_ANY_IN_BACKGROUND",
            title = "Run in background (any)",
            category = CATEGORY_OTHER,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app is restricted from background execution.",
        ),
        AppOpSpec(
            op = "START_FOREGROUND",
            title = "Start foreground services",
            category = CATEGORY_OTHER,
            uidScoped = true,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot start foreground services.",
        ),
        AppOpSpec(
            op = "READ_CONTACTS",
            title = "Read contacts",
            category = CATEGORY_OTHER,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app receives an empty contacts cursor.",
        ),
        AppOpSpec(
            op = "READ_SMS",
            title = "Read SMS",
            category = CATEGORY_OTHER,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app receives an empty SMS cursor.",
        ),
        AppOpSpec(
            op = "SEND_SMS",
            title = "Send SMS",
            category = CATEGORY_OTHER,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot send SMS.",
        ),
        AppOpSpec(
            op = "VIBRATE",
            title = "Vibrate",
            category = CATEGORY_OTHER,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: vibration requests from the app are dropped.",
        ),
        AppOpSpec(
            op = "REQUEST_INSTALL_PACKAGES",
            title = "Install unknown apps",
            category = CATEGORY_OTHER,
            uidScoped = false,
            allowedModes = listOf("default", "allow", "ignore", "deny"),
            effect = "Ignore: the app cannot request package installs.",
        ),
    )

    private val byNormalized: Map<String, AppOpSpec> = ops.associateBy { normalize(it.op) }

    fun normalize(token: String): String = token.trim().uppercase().substringAfterLast(':')

    fun find(token: String): AppOpSpec? = byNormalized[normalize(token)]

    fun modeForToken(token: String): String? {
        val lowered = token.trim().lowercase()
        return allModes.firstOrNull { it == lowered }
    }
}
