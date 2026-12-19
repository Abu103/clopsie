package org.clopsie.app.recording

import org.clopsie.app.core.Json
import org.clopsie.app.core.Hashes
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.obj
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireArray
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireObject
import org.clopsie.app.core.requireString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

class RecordingTest {
    @Test
    fun scaledSizePreservesAspectRatioAndEvenDimensions() {
        val portrait = RecordingProfile.scaledSize(RecordingProfile.BALANCED, 1080, 2400)
        assertEquals(576, portrait.first)
        assertEquals(1280, portrait.second)
        assertEquals(0, portrait.first % 2)
        assertEquals(0, portrait.second % 2)
        assertTrue(portrait.second <= RecordingProfile.BALANCED.maxLongEdge)

        val landscape = RecordingProfile.scaledSize(RecordingProfile.HIGH, 2560, 1440)
        assertEquals(1920, landscape.first)
        assertEquals(1080, landscape.second)

        val alreadySmall = RecordingProfile.scaledSize(RecordingProfile.HIGH, 720, 1280)
        assertEquals(720, alreadySmall.first)
        assertEquals(1280, alreadySmall.second)

        val oddScreen = RecordingProfile.scaledSize(RecordingProfile.SMALL, 1001, 2001)
        assertEquals(0, oddScreen.first % 2)
        assertEquals(0, oddScreen.second % 2)
        assertTrue(maxOf(oddScreen.first, oddScreen.second) <= RecordingProfile.SMALL.maxLongEdge)
    }

    @Test
    fun profileIdsRoundTripAndDefaultToBalanced() {
        assertEquals(RecordingProfile.BALANCED, RecordingProfile.fromId("balanced"))
        assertEquals(RecordingProfile.SMALL, RecordingProfile.fromId("small"))
        assertEquals(RecordingProfile.HIGH, RecordingProfile.fromId("high"))
        assertEquals(RecordingProfile.BALANCED, RecordingProfile.fromId("unknown"))
        assertEquals(RecordingProfile.BALANCED, RecordingProfile.fromId(null))
    }

    private fun sampleInput(): RecordingSidecarInput = RecordingSidecarInput(
        recordingId = "clopsie-20261218-101500-ab12",
        createdAtMs = 1797598500000L,
        durationMs = 65_432L,
        profile = RecordingProfile.BALANCED,
        microphoneRequested = true,
        hasAudio = true,
        screenWidth = 1080,
        screenHeight = 2400,
        densityDpi = 420,
        videoWidth = 576,
        videoHeight = 1280,
        events = listOf(
            CaptureEvent("display_rotation", 12_000L, "Rotation changed from 0° to 90°."),
            CaptureEvent("projection_stopped", 65_000L, "User stopped projection."),
        ),
        warnings = listOf("A test warning."),
    )

    @Test
    fun arecDocumentIsCompleteAndHonestAboutGaps() {
        val text = ArecWriter.arec(sampleInput())
        assertTrue(text.startsWith("<!-- arec\nspec_version: 1.4\nprofile: recording\n-->"))
        assertTrue(text.contains("- Status: Complete"))
        assertTrue(text.contains("- Recording id: clopsie-20261218-101500-ab12"))
        assertTrue(text.contains("- Duration: 65432 ms (00:01:05.432)"))
        assertTrue(text.contains("## Capture gaps"))
        assertTrue(text.contains(ArecWriter.INTERACTIONS_GAP))
        assertTrue(text.contains("No on-device speech-to-text ran"))
        assertTrue(text.contains("display rotation at 00:00:12.000"))
        assertTrue(text.contains("A test warning."))
        assertTrue(text.contains("[recording.mp4](recording.mp4)"))
        assertTrue(text.contains("[interactions.json](interactions.json)"))
        assertTrue(text.contains("[capture.json](capture.json)"))
        assertTrue(text.contains("AI analysis"))
        assertFalse(text.contains("clipy upload", ignoreCase = true))
        assertFalse(text.contains("https://clipy.online", ignoreCase = true))
    }

    @Test
    fun arecDocumentExplainsSilentRecording() {
        val input = sampleInput().copy(microphoneRequested = false, hasAudio = false, events = emptyList(), warnings = emptyList())
        val text = ArecWriter.arec(input)
        assertTrue(text.contains("Audio: none (microphone was off)"))
        assertTrue(text.contains("The recording has no audio track"))
        assertFalse(text.contains("includes AAC microphone audio"))
    }

    @Test
    fun captureJsonRecordsProfileDimensionsEventsAndNoUpload() {
        val parsed = Json.parse(ArecWriter.captureJson(sampleInput())).obj()
        assertEquals("clopsie.capture.v1", parsed.requireString("schema"))
        assertEquals("clopsie-20261218-101500-ab12", parsed.requireString("recording_id"))
        assertEquals(65_432L, parsed.requireLong("duration_ms"))
        assertEquals("balanced", parsed.requireString("profile"))
        assertTrue(parsed.fields["has_audio"]?.let { (it as JsonValue.Bool).value } == true)
        val screen = parsed.requireObject("screen")
        assertEquals(1080L, screen.requireLong("width"))
        assertEquals(420L, screen.requireLong("density_dpi"))
        val video = parsed.requireObject("video")
        assertEquals(576L, video.requireLong("width"))
        assertEquals(1280L, video.requireLong("height"))
        assertEquals("h264", video.requireString("codec"))
        val audio = parsed.requireObject("audio")
        assertEquals("aac", audio.requireString("codec"))
        assertEquals(128_000L, audio.requireLong("bitrate_bps"))
        val events = parsed.requireArray("events")
        assertEquals(2, events.items.size)
        assertEquals("display_rotation", events.items[0].obj().requireString("kind"))
        assertEquals("none", parsed.requireString("network_upload"))
    }

    @Test
    fun captureJsonUsesNullAudioWhenSilent() {
        val input = sampleInput().copy(hasAudio = false, microphoneRequested = false)
        val parsed = Json.parse(ArecWriter.captureJson(input)).obj()
        assertTrue(parsed.fields["audio"] is JsonValue.Null)
        assertEquals(false, parsed.fields["has_audio"]?.let { (it as JsonValue.Bool).value })
    }

    @Test
    fun mediaProjectionSidecarsIncludeBackendAndEmptySegments() {
        val input = sampleInput().copy(hasAudio = false, microphoneRequested = false)
        val parsed = Json.parse(ArecWriter.captureJson(input)).obj()
        assertEquals("media_projection", parsed.requireString("backend"))
        assertTrue(parsed.requireArray("segments").items.isEmpty())
        val text = ArecWriter.arec(input)
        assertTrue(text.contains("- Source: screen capture (Android MediaProjection)"))
        assertTrue(text.contains("- Backend: media_projection"))
        assertFalse(text.contains("Privileged screenrecord capture cannot record the microphone"))
        assertFalse(text.contains("screenrecord segments"))
    }

    @Test
    fun privilegedCaptureJsonRecordsBackendSegmentsAndAudioFalse() {
        val input = sampleInput().copy(
            microphoneRequested = false,
            hasAudio = false,
            events = emptyList(),
            warnings = emptyList(),
            backendId = "shizuku",
            segments = listOf(
                RecordingSegmentInfo("recording.mp4", 1, 1_000L),
                RecordingSegmentInfo("recording-part-2.mp4", 2, 2_000L),
            ),
        )
        val parsed = Json.parse(ArecWriter.captureJson(input)).obj()
        assertEquals("shizuku", parsed.requireString("backend"))
        assertEquals(false, parsed.fields["has_audio"]?.let { (it as JsonValue.Bool).value })
        assertEquals(JsonValue.Bool(false), parsed.fields["audio"])
        val segments = parsed.requireArray("segments")
        assertEquals(2, segments.items.size)
        assertEquals("recording.mp4", segments.items[0].obj().requireString("file"))
        assertEquals(1L, segments.items[0].obj().requireLong("index"))
        assertEquals(1_000L, segments.items[0].obj().requireLong("size_bytes"))
        assertEquals("recording-part-2.mp4", segments.items[1].obj().requireString("file"))
        assertEquals(2L, segments.items[1].obj().requireLong("index"))
        assertEquals(2_000L, segments.items[1].obj().requireLong("size_bytes"))

        val text = ArecWriter.arec(input)
        assertTrue(text.contains("- Backend: shizuku"))
        assertTrue(text.contains("privileged screenrecord via Shizuku/Sui"))
        assertTrue(text.contains("Audio: none (privileged screenrecord capture has no microphone track)"))
        assertTrue(text.contains("Privileged screenrecord capture cannot record the microphone"))
        assertTrue(text.contains("The video is split into 2 screenrecord segments"))
        assertTrue(text.contains("[recording-part-2.mp4](recording-part-2.mp4)"))
    }

    @Test
    fun privilegedRootSingleSegmentSidecarsStayHonest() {
        val input = sampleInput().copy(
            microphoneRequested = false,
            hasAudio = false,
            events = emptyList(),
            warnings = emptyList(),
            backendId = "root",
            segments = listOf(RecordingSegmentInfo("recording.mp4", 1, 4_096L)),
        )
        val parsed = Json.parse(ArecWriter.captureJson(input)).obj()
        assertEquals("root", parsed.requireString("backend"))
        assertEquals(JsonValue.Bool(false), parsed.fields["audio"])
        assertEquals(1, parsed.requireArray("segments").items.size)
        val text = ArecWriter.arec(input)
        assertTrue(text.contains("- Backend: root"))
        assertTrue(text.contains("privileged screenrecord via root shell"))
        assertTrue(text.contains("Privileged screenrecord capture cannot record the microphone"))
        assertFalse(text.contains("The video is split into"))
        val interactions = Json.parse(ArecWriter.interactionsJson(input)).obj()
        assertEquals(0, interactions.requireArray("events").items.size)
        assertTrue(interactions.requireArray("capture_gaps").items.isNotEmpty())
    }

    @Test
    fun privilegedSegmentWithAudioFlagStillUsesAudioObjectWhenHasAudioIsTrue() {
        // Defensive: hasAudio wins for the JSON audio field; privileged captures set false.
        val input = sampleInput().copy(backendId = "root", hasAudio = true)
        val parsed = Json.parse(ArecWriter.captureJson(input)).obj()
        assertEquals("root", parsed.requireString("backend"))
        assertTrue(parsed.requireObject("audio").requireString("codec") == "aac")
    }

    @Test
    fun interactionsJsonIsValidAndExplainsGap() {
        val parsed = Json.parse(ArecWriter.interactionsJson(sampleInput())).obj()
        assertEquals("clopsie.interactions.v1", parsed.requireString("schema"))
        assertEquals(0, parsed.requireArray("events").items.size)
        assertTrue(parsed.requireArray("capture_gaps").items.isNotEmpty())
        val gap = (parsed.requireArray("capture_gaps").items[0] as JsonValue.Str).value
        assertEquals(ArecWriter.INTERACTIONS_GAP, gap)
    }

    @Test
    fun hashesMatchKnownSha256() {
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            Hashes.sha256Hex("abc".toByteArray()),
        )
    }

    private class FakePublishTarget(
        private val order: MutableList<String>,
        private val publishSucceeds: Boolean = true,
        private val discardCallback: () -> Unit = {},
    ) : RecordingPublishTarget {
        val state = RecordingPublishState()

        override val isPublished: Boolean
            get() = state.published

        override fun seal() {
            order.add("seal")
        }

        override fun sizeBytes(): Long = 1_234L

        override fun sha256Hex(): String {
            order.add("hash")
            return "a".repeat(64)
        }

        override fun shareUriString(): String = "content://media/external/video/media/1"

        override fun filePath(): String? = null

        override fun publish(): Boolean {
            order.add("publish")
            if (publishSucceeds) state.markPublished()
            return publishSucceeds
        }

        override fun discardUnpublished(): Boolean {
            if (!state.canDiscard()) return false
            discardCallback()
            return true
        }
    }

    @Test
    fun abortAfterPublishKeepsVideoAndRecordsSidecarWarning() {
        val order = ArrayList<String>()
        var discarded = false
        val target = FakePublishTarget(order) { discarded = true }
        val result = RecordingFinalization.finalize(target, listOf("existing warning")) {
            order.add("sidecars")
            throw IOException("no space for sidecars")
        }
        assertTrue(result.published)
        assertFalse(discarded)
        assertEquals("a".repeat(64), result.sha256)
        assertEquals(1_234L, result.sizeBytes)
        assertEquals("content://media/external/video/media/1", result.mediaUri)
        assertTrue(result.warnings.contains("existing warning"))
        assertTrue(result.warnings.any { it.contains("sidecars", ignoreCase = true) })
        assertEquals(listOf("seal", "hash", "sidecars", "publish"), order)

        // Late cleanup/abort paths must refuse to delete a published video.
        assertFalse(target.discardUnpublished())
        assertTrue(target.isPublished)
        assertFalse(target.state.canDiscard())
        assertFalse(discarded)
    }

    @Test
    fun publicationFailureKeepsUnpublishedOutputAndAddsWarning() {
        val order = ArrayList<String>()
        val target = FakePublishTarget(order, publishSucceeds = false)
        val result = RecordingFinalization.finalize(target, emptyList()) {}
        assertFalse(result.published)
        assertTrue(result.warnings.any { it.contains("kept", ignoreCase = true) })
        assertTrue(target.state.canDiscard())
    }

    private fun storeEntry(id: String, createdAtMs: Long): RecordingEntry = RecordingEntry(
        id = id,
        displayName = "$id.mp4",
        createdAtMs = createdAtMs,
        durationMs = 1_000L,
        sizeBytes = 10L,
        width = 576,
        height = 1280,
        profile = RecordingProfile.BALANCED.id,
        hasAudio = false,
        mediaUri = "content://media/external/video/media/1",
        filePath = null,
        sidecarDir = "/tmp/$id",
        sha256 = "a".repeat(64),
    )

    @Test
    fun recordingStoreRecoversFromBackupAfterTornIndexWrite() {
        val dir = Files.createTempDirectory("clopsie-library-test").toFile()
        try {
            val indexFile = File(dir, "recordings/library.json")
            val store = RecordingStore(indexFile)
            store.add(storeEntry("first", 1_000L))
            store.add(storeEntry("second", 2_000L))
            assertEquals(listOf("second", "first"), store.recordings.value.map { it.id })
            val backup = File(indexFile.parentFile, "library.json.bak")
            assertTrue(backup.isFile)

            indexFile.writeText("{ torn")
            val recovered = RecordingStore(indexFile)
            recovered.ensureLoadedBlocking()
            assertEquals(listOf("first"), recovered.recordings.value.map { it.id })

            // The primary file was repaired from the backup and parses again.
            val repaired = RecordingStore(indexFile)
            repaired.ensureLoadedBlocking()
            assertEquals(listOf("first"), repaired.recordings.value.map { it.id })
        } finally {
            dir.deleteRecursively()
        }
    }
}
