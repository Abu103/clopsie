package org.clopsie.app.recording

/** Quality profiles offered on the Record screen. */
enum class RecordingProfile(
    val id: String,
    val label: String,
    val description: String,
    val maxLongEdge: Int,
    val fps: Int,
    val videoBitrateBps: Int,
) {
    SMALL(
        id = "small",
        label = "Small",
        description = "Lightweight clip for quick sharing",
        maxLongEdge = 854,
        fps = 24,
        videoBitrateBps = 2_000_000,
    ),
    BALANCED(
        id = "balanced",
        label = "Balanced",
        description = "Sharp text with moderate file size",
        maxLongEdge = 1280,
        fps = 30,
        videoBitrateBps = 5_000_000,
    ),
    HIGH(
        id = "high",
        label = "High",
        description = "Full-detail capture for demos",
        maxLongEdge = 1920,
        fps = 30,
        videoBitrateBps = 10_000_000,
    );

    companion object {
        const val AUDIO_BITRATE_BPS = 128_000
        const val AUDIO_SAMPLE_RATE = 48_000
        const val AUDIO_CHANNELS = 1

        fun fromId(id: String?): RecordingProfile =
            entries.firstOrNull { it.id == id } ?: BALANCED

        /**
         * Scale a screen rectangle down to the profile's maximum long edge,
         * preserving aspect ratio and rounding down to even dimensions because
         * H.264 yuv420p requires even width and height.
         */
        fun scaledSize(profile: RecordingProfile, screenWidth: Int, screenHeight: Int): Pair<Int, Int> {
            require(screenWidth > 0 && screenHeight > 0) { "screen dimensions must be positive" }
            val longEdge = maxOf(screenWidth, screenHeight)
            if (longEdge <= profile.maxLongEdge) {
                return evenFloor(screenWidth) to evenFloor(screenHeight)
            }
            val scale = profile.maxLongEdge.toDouble() / longEdge.toDouble()
            var width = evenFloor(Math.floor(screenWidth * scale).toInt())
            var height = evenFloor(Math.floor(screenHeight * scale).toInt())
            if (width > profile.maxLongEdge) width = evenFloor(profile.maxLongEdge)
            if (height > profile.maxLongEdge) height = evenFloor(profile.maxLongEdge)
            return width.coerceAtLeast(2) to height.coerceAtLeast(2)
        }

        private fun evenFloor(value: Int): Int {
            val safe = value.coerceAtLeast(2)
            return if (safe % 2 == 0) safe else safe - 1
        }
    }
}
