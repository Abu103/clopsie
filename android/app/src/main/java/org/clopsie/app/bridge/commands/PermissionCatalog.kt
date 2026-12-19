package org.clopsie.app.bridge.commands

data class PermissionInfo(
    val permission: String,
    val label: String,
    val description: String,
    val revokeWarning: String,
)

object PermissionCatalog {
    private val entries: List<PermissionInfo> = listOf(
        PermissionInfo(
            "android.permission.CAMERA",
            "Camera",
            "Lets the app take photos and record video while it is in use.",
            "Revoking stops camera access and Android may close the app.",
        ),
        PermissionInfo(
            "android.permission.RECORD_AUDIO",
            "Microphone",
            "Lets the app record audio while it is in use.",
            "Revoking stops microphone access and Android may close the app.",
        ),
        PermissionInfo(
            "android.permission.ACCESS_FINE_LOCATION",
            "Precise location",
            "Lets the app use your precise location while it is in use.",
            "Revoking stops precise location access for the app.",
        ),
        PermissionInfo(
            "android.permission.ACCESS_COARSE_LOCATION",
            "Approximate location",
            "Lets the app use an approximate location.",
            "Revoking stops approximate location access for the app.",
        ),
        PermissionInfo(
            "android.permission.ACCESS_BACKGROUND_LOCATION",
            "Background location",
            "Lets the app access location while it is not open.",
            "Revoking stops background location access.",
        ),
        PermissionInfo(
            "android.permission.READ_CONTACTS",
            "Read contacts",
            "Lets the app read your contacts.",
            "Revoking removes access to your contacts list.",
        ),
        PermissionInfo(
            "android.permission.WRITE_CONTACTS",
            "Write contacts",
            "Lets the app change your contacts.",
            "Revoking stops the app from editing contacts.",
        ),
        PermissionInfo(
            "android.permission.READ_CALL_LOG",
            "Read call log",
            "Lets the app read your call history.",
            "Revoking removes access to call history.",
        ),
        PermissionInfo(
            "android.permission.WRITE_CALL_LOG",
            "Write call log",
            "Lets the app change your call history.",
            "Revoking stops call history changes.",
        ),
        PermissionInfo(
            "android.permission.READ_PHONE_STATE",
            "Phone state",
            "Lets the app read phone state such as network and call status.",
            "Revoking stops phone state access.",
        ),
        PermissionInfo(
            "android.permission.CALL_PHONE",
            "Make calls",
            "Lets the app place phone calls directly.",
            "Revoking prevents the app from placing calls.",
        ),
        PermissionInfo(
            "android.permission.READ_SMS",
            "Read SMS",
            "Lets the app read text messages.",
            "Revoking removes access to your messages.",
        ),
        PermissionInfo(
            "android.permission.SEND_SMS",
            "Send SMS",
            "Lets the app send text messages.",
            "Revoking stops the app from sending messages.",
        ),
        PermissionInfo(
            "android.permission.RECEIVE_SMS",
            "Receive SMS",
            "Lets the app receive text messages.",
            "Revoking stops the app from receiving messages.",
        ),
        PermissionInfo(
            "android.permission.READ_CALENDAR",
            "Read calendar",
            "Lets the app read your calendar events.",
            "Revoking removes calendar access.",
        ),
        PermissionInfo(
            "android.permission.WRITE_CALENDAR",
            "Write calendar",
            "Lets the app change your calendar events.",
            "Revoking stops calendar changes.",
        ),
        PermissionInfo(
            "android.permission.BODY_SENSORS",
            "Body sensors",
            "Lets the app read body sensors such as heart rate.",
            "Revoking stops body sensor access.",
        ),
        PermissionInfo(
            "android.permission.ACTIVITY_RECOGNITION",
            "Physical activity",
            "Lets the app detect steps and physical activity.",
            "Revoking stops activity recognition.",
        ),
        PermissionInfo(
            "android.permission.READ_MEDIA_IMAGES",
            "Photos and images",
            "Lets the app read your image files.",
            "Revoking removes access to images.",
        ),
        PermissionInfo(
            "android.permission.READ_MEDIA_VIDEO",
            "Videos",
            "Lets the app read your video files.",
            "Revoking removes access to videos.",
        ),
        PermissionInfo(
            "android.permission.READ_MEDIA_AUDIO",
            "Music and audio",
            "Lets the app read your audio files.",
            "Revoking removes access to audio files.",
        ),
        PermissionInfo(
            "android.permission.READ_EXTERNAL_STORAGE",
            "Storage",
            "Lets the app read shared storage files.",
            "Revoking removes shared storage access.",
        ),
        PermissionInfo(
            "android.permission.WRITE_EXTERNAL_STORAGE",
            "Write storage",
            "Lets the app write to shared storage.",
            "Revoking stops shared storage writes.",
        ),
        PermissionInfo(
            "android.permission.POST_NOTIFICATIONS",
            "Notifications",
            "Lets the app post notifications.",
            "Revoking hides the app's notifications.",
        ),
        PermissionInfo(
            "android.permission.NEARBY_WIFI_DEVICES",
            "Nearby Wi-Fi devices",
            "Lets the app find and connect to nearby Wi-Fi devices.",
            "Revoking limits nearby Wi-Fi features.",
        ),
        PermissionInfo(
            "android.permission.BLUETOOTH_SCAN",
            "Bluetooth scan",
            "Lets the app scan for nearby Bluetooth devices.",
            "Revoking stops Bluetooth scanning.",
        ),
        PermissionInfo(
            "android.permission.BLUETOOTH_CONNECT",
            "Bluetooth connect",
            "Lets the app connect to Bluetooth devices.",
            "Revoking stops Bluetooth connections.",
        ),
    )

    private val byName: Map<String, PermissionInfo> = entries.associateBy { it.permission }

    fun info(permission: String): PermissionInfo = byName[permission] ?: PermissionInfo(
        permission = permission,
        label = permission.substringAfterLast('.').replace('_', ' ').lowercase().replaceFirstChar { it.uppercase() },
        description = "No plain-language description for this permission yet. Granting gives the app this runtime permission.",
        revokeWarning = "Revoking stops this permission and can make the app lose features.",
    )

    /** All runtime permission names the UI knows about plus the strict Android permission regex. */
    private val regex = Regex("\\Aandroid\\.permission\\.[A-Z0-9_]+\\z")

    fun isValidName(permission: String): Boolean =
        permission.length <= 128 && regex.matches(permission)
}
