package org.clopsie.app.interactions

import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.asLong
import org.clopsie.app.core.obj
import org.clopsie.app.core.requireArray
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString
import org.clopsie.app.privilege.EffectiveBackend
import org.clopsie.app.recording.ArecWriter
import org.clopsie.app.recording.RecordingProfile
import org.clopsie.app.recording.RecordingSidecarInput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class InteractionsTest {
    private val xRange = InputCoordinateRange(0, 720)
    private val yRange = InputCoordinateRange(0, 1600)
    private val portrait = ScreenMetrics(720, 1600, 0)

    private fun identityMapper(metrics: ScreenMetrics = portrait): (Int, Int) -> ScreenPoint =
        { rawX, rawY -> CoordinateMapper.map(rawX, rawY, xRange, yRange, metrics) }

    private fun stamp(ms: Long): String = String.format(
        Locale.US,
        "[%8d.%06d]",
        ms / 1000,
        (ms % 1000) * 1000,
    )

    private fun line(ms: Long, type: String, code: String, value: String): String =
        "${stamp(ms)} $type $code $value"

    private fun frame(
        ms: Long,
        slot: Int = 0,
        trackingId: Int? = null,
        x: Int? = null,
        y: Int? = null,
        btnTouch: String? = null,
    ): List<String> {
        val lines = ArrayList<String>()
        lines.add(line(ms, "EV_ABS", "ABS_MT_SLOT", "%08x".format(slot)))
        if (trackingId != null) {
            val value = if (trackingId < 0) "ffffffff" else "%08x".format(trackingId)
            lines.add(line(ms, "EV_ABS", "ABS_MT_TRACKING_ID", value))
        }
        if (x != null) lines.add(line(ms, "EV_ABS", "ABS_MT_POSITION_X", "%08x".format(x)))
        if (y != null) lines.add(line(ms, "EV_ABS", "ABS_MT_POSITION_Y", "%08x".format(y)))
        if (btnTouch != null) lines.add(line(ms, "EV_KEY", "BTN_TOUCH", btnTouch))
        lines.add(line(ms, "EV_SYN", "SYN_REPORT", "00000000"))
        return lines
    }

    private fun gestures(recognizer: EvdevGestureRecognizer, lines: List<String>): List<InputGesture> {
        val out = ArrayList<InputGesture>()
        for (raw in lines) {
            val event = GeteventParser.parseLine(raw) ?: continue
            out.addAll(recognizer.onEvent(event))
        }
        return out
    }

    private val touchscreenCapabilities = """
        add device 1: /dev/input/event0
          name:     "hall_irq"
          events:
            SW  (0005): 0015 
          input props:
            <none>
        add device 2: /dev/input/event2
          name:     "jadard-touchscreen"
          events:
            KEY (0001): KEY_POWER             KEY_WAKEUP            BTN_TOUCH             KEY_APPSELECT        
            ABS (0003): ABS_MT_SLOT           : value 0, min 0, max 9, fuzz 0, flat 0, resolution 0
                        ABS_MT_TOUCH_MAJOR    : value 0, min 0, max 200, fuzz 0, flat 0, resolution 0
                        ABS_MT_WIDTH_MAJOR    : value 0, min 0, max 200, fuzz 0, flat 0, resolution 0
                        ABS_MT_POSITION_X     : value 0, min 0, max 720, fuzz 0, flat 0, resolution 0
                        ABS_MT_POSITION_Y     : value 0, min 0, max 1600, fuzz 0, flat 0, resolution 0
                        ABS_MT_TRACKING_ID    : value 0, min 0, max 65535, fuzz 0, flat 0, resolution 0
                        ABS_MT_PRESSURE       : value 0, min 0, max 200, fuzz 0, flat 0, resolution 0
          input props:
            INPUT_PROP_DIRECT
        add device 3: /dev/input/event4
          name:     "sprdphone-sc2730 Headset Keyboard"
          events:
            KEY (0001): KEY_VOLUMEDOWN        KEY_VOLUMEUP          KEY_MEDIA        
          input props:
            <none>
    """.trimIndent()

    @Test
    fun geteventCapabilitiesSelectOnlyTouchscreens() {
        val devices = GeteventDevices.parse(touchscreenCapabilities)
        assertEquals(3, devices.size)
        val selected = GeteventDevices.selectTouchDevices(devices)
        assertEquals(1, selected.size)
        val touch = selected.single()
        assertEquals("/dev/input/event2", touch.path)
        assertEquals("jadard-touchscreen", touch.name)
        assertEquals(InputCoordinateRange(0, 720), touch.xRange)
        assertEquals(InputCoordinateRange(0, 1600), touch.yRange)
        assertTrue(touch.hasMtPosition)
        assertTrue(touch.hasMtTrackingId)
        assertTrue(touch.hasBtnTouch)
        assertTrue(touch.isDirect)
    }

    @Test
    fun geteventNumericCapabilitiesAreAccepted() {
        val output = """
            add device 1: /dev/input/event1
              name:     "old touch"
              events:
                ABS (0003): 0035  : value 0, min 0, max 1079, fuzz 0, flat 0, resolution 0
                            0036  : value 0, min 0, max 1919, fuzz 0, flat 0, resolution 0
                KEY (0001): 014a 
              input props:
                <none>
        """.trimIndent()
        val selected = GeteventDevices.selectTouchDevices(GeteventDevices.parse(output))
        assertEquals(1, selected.size)
        assertEquals(InputCoordinateRange(0, 1079), selected.single().xRange)
        assertEquals(InputCoordinateRange(0, 1919), selected.single().yRange)
        assertTrue(selected.single().hasBtnTouch)
    }

    @Test
    fun parserHandlesSymbolicNumericAndNegativeValues() {
        val abs = GeteventParser.parseLine(
            "[   78826.389007] EV_ABS       ABS_MT_POSITION_X    000000ab",
        )
        assertNotNull(abs)
        assertEquals(78_826_389L, abs!!.timeMs)
        assertEquals(EvdevTypes.EV_ABS, abs.type)
        assertEquals(EvdevCodes.ABS_MT_POSITION_X, abs.code)
        assertEquals(0xab, abs.value)

        val down = GeteventParser.parseLine("[   100.000000] EV_KEY       BTN_TOUCH            DOWN")
        assertEquals(1, down!!.value)
        val up = GeteventParser.parseLine("[   100.000000] EV_KEY       BTN_TOUCH            UP")
        assertEquals(0, up!!.value)

        val release = GeteventParser.parseLine(
            "[   100.000000] EV_ABS       ABS_MT_TRACKING_ID   ffffffff",
        )
        assertEquals(-1, release!!.value)

        val numeric = GeteventParser.parseLine(
            "[   100.000000] /dev/input/event2: 0003 0035 00000064",
        )
        assertEquals("/dev/input/event2", numeric!!.device)
        assertEquals(100, numeric.value)

        assertNull(GeteventParser.parseLine("add device 1: /dev/input/event2"))
        assertNull(GeteventParser.parseLine(""))
    }

    @Test
    fun rawInputCaptureIsGatedByTheInteractionCaptureSetting() {
        // Off always wins, even for a privileged recording backend with root ready.
        assertNull(InteractionCapturePolicy.rawBackend(false, EffectiveBackend.SHIZUKU, true, true))
        assertNull(InteractionCapturePolicy.rawBackend(false, EffectiveBackend.MEDIA_PROJECTION, true, true))
        // On: a privileged recording backend is reused.
        assertEquals(
            EffectiveBackend.ROOT,
            InteractionCapturePolicy.rawBackend(true, EffectiveBackend.ROOT, false, false),
        )
        // On: MediaProjection recording may still read raw input through Shizuku or root.
        assertEquals(
            EffectiveBackend.SHIZUKU,
            InteractionCapturePolicy.rawBackend(true, EffectiveBackend.MEDIA_PROJECTION, true, true),
        )
        assertEquals(
            EffectiveBackend.ROOT,
            InteractionCapturePolicy.rawBackend(true, EffectiveBackend.MEDIA_PROJECTION, false, true),
        )
        assertNull(InteractionCapturePolicy.rawBackend(true, EffectiveBackend.MEDIA_PROJECTION, false, false))
    }

    @Test
    fun accessibilityAndTextSourcesAreGatedByTheInteractionCaptureSetting() {
        // Off wins even when Android's accessibility service is enabled.
        assertFalse(InteractionCapturePolicy.accessibilityEnabled(false, true))
        assertFalse(InteractionCapturePolicy.textCaptureEnabled(false, true))
        // On still needs the accessibility service / the text capture choice.
        assertTrue(InteractionCapturePolicy.accessibilityEnabled(true, true))
        assertFalse(InteractionCapturePolicy.accessibilityEnabled(true, false))
        assertTrue(InteractionCapturePolicy.textCaptureEnabled(true, true))
        assertFalse(InteractionCapturePolicy.textCaptureEnabled(true, false))
    }

    @Test
    fun coordinateMappingHandlesRangeAndRotation() {
        assertEquals(ScreenPoint(0, 0), CoordinateMapper.map(0, 0, xRange, yRange, portrait))
        assertEquals(ScreenPoint(719, 1599), CoordinateMapper.map(720, 1600, xRange, yRange, portrait))
        assertEquals(ScreenPoint(360, 800), CoordinateMapper.map(360, 800, xRange, yRange, portrait))

        val landscape90 = ScreenMetrics(1600, 720, 90)
        assertEquals(ScreenPoint(1599, 0), CoordinateMapper.map(0, 0, xRange, yRange, landscape90))
        assertEquals(ScreenPoint(0, 719), CoordinateMapper.map(720, 1600, xRange, yRange, landscape90))

        val upsideDown = ScreenMetrics(720, 1600, 180)
        assertEquals(ScreenPoint(719, 1599), CoordinateMapper.map(0, 0, xRange, yRange, upsideDown))

        val landscape270 = ScreenMetrics(1600, 720, 270)
        assertEquals(ScreenPoint(0, 719), CoordinateMapper.map(0, 0, xRange, yRange, landscape270))
        assertEquals(ScreenPoint(1599, 0), CoordinateMapper.map(720, 1600, xRange, yRange, landscape270))

        val offset = InputCoordinateRange(100, 300)
        val mapped = CoordinateMapper.map(400, -50, offset, offset, ScreenMetrics(201, 201, 0))
        assertEquals(ScreenPoint(200, 0), mapped)
    }

    @Test
    fun recognizesTapFromFixtureLines() {
        val recognizer = EvdevGestureRecognizer(identityMapper())
        val lines = frame(100, trackingId = 1, x = 360, y = 800, btnTouch = "DOWN") +
            frame(160, trackingId = -1, btnTouch = "UP")
        val result = gestures(recognizer, lines)
        assertEquals(1, result.size)
        val gesture = result.single()
        assertEquals(InteractionTypes.TAP, gesture.type)
        assertEquals(360, gesture.x)
        assertEquals(800, gesture.y)
        assertEquals(0, gesture.dx)
        assertEquals(0, gesture.dy)
        assertEquals(60L, gesture.durationMs)
    }

    @Test
    fun recognizesLongPressWithSmallJitter() {
        val recognizer = EvdevGestureRecognizer(identityMapper())
        val lines = frame(100, trackingId = 1, x = 300, y = 900, btnTouch = "DOWN") +
            frame(300, x = 303, y = 902) +
            frame(750, trackingId = -1, btnTouch = "UP")
        val gesture = gestures(recognizer, lines).single()
        assertEquals(InteractionTypes.LONG_PRESS, gesture.type)
        assertEquals(300, gesture.x)
        assertEquals(900, gesture.y)
        assertEquals(650L, gesture.durationMs)
    }

    @Test
    fun recognizesVerticalSwipeAndScroll() {
        val swipeRecognizer = EvdevGestureRecognizer(identityMapper())
        val swipeLines = frame(100, trackingId = 1, x = 100, y = 1500, btnTouch = "DOWN") +
            frame(180, x = 100, y = 1000) +
            frame(260, x = 100, y = 500) +
            frame(300, trackingId = -1, btnTouch = "UP")
        val swipe = gestures(swipeRecognizer, swipeLines).single()
        assertEquals(InteractionTypes.SWIPE, swipe.type)
        assertEquals(100, swipe.x)
        assertEquals(1500, swipe.y)
        assertEquals(0, swipe.dx)
        assertEquals(-1000, swipe.dy)

        val scrollRecognizer = EvdevGestureRecognizer(identityMapper())
        val scrollLines = frame(100, trackingId = 1, x = 300, y = 1200, btnTouch = "DOWN") +
            frame(300, x = 300, y = 1100) +
            frame(500, x = 300, y = 1000) +
            frame(700, x = 300, y = 900) +
            frame(900, trackingId = -1, btnTouch = "UP")
        val scroll = gestures(scrollRecognizer, scrollLines).single()
        assertEquals(InteractionTypes.SCROLL, scroll.type)
        assertEquals(300, scroll.x)
        assertEquals(1200, scroll.y)
        assertEquals(0, scroll.dx)
        assertEquals(-300, scroll.dy)
    }

    @Test
    fun recognizesHorizontalSwipeAndIgnoresSecondFinger() {
        val recognizer = EvdevGestureRecognizer(identityMapper())
        val lines = frame(100, trackingId = 1, x = 100, y = 700, btnTouch = "DOWN") +
            frame(130, slot = 1, trackingId = 2, x = 600, y = 400) +
            frame(160, slot = 0, x = 500, y = 700) +
            frame(200, slot = 1, trackingId = -1) +
            frame(220, slot = 0, trackingId = -1, btnTouch = "UP")
        val gesture = gestures(recognizer, lines).single()
        assertEquals(InteractionTypes.SWIPE, gesture.type)
        assertEquals(100, gesture.x)
        assertEquals(700, gesture.y)
        assertEquals(400, gesture.dx)
        assertEquals(0, gesture.dy)
    }

    @Test
    fun recognizesSingleTouchFallbackWithoutTrackingIds() {
        val recognizer = EvdevGestureRecognizer(identityMapper())
        val lines = listOf(
            line(100, "EV_ABS", "ABS_X", "00000064"),
            line(100, "EV_ABS", "ABS_Y", "000000c8"),
            line(100, "EV_KEY", "BTN_TOUCH", "DOWN"),
            line(100, "EV_SYN", "SYN_REPORT", "00000000"),
            line(180, "EV_KEY", "BTN_TOUCH", "UP"),
            line(180, "EV_SYN", "SYN_REPORT", "00000000"),
        )
        val gesture = gestures(recognizer, lines).single()
        assertEquals(InteractionTypes.TAP, gesture.type)
        assertEquals(100, gesture.x)
        assertEquals(200, gesture.y)
    }

    @Test
    fun accessibilityEventsMapToEventsAndRedactText() {
        val clickSignal = AccessibilitySignal(
            kind = AccessibilityKind.CLICK,
            tMs = 1_000L,
            packageName = "com.example.app",
            className = "android.widget.Button",
            label = "Save\n  changes",
            bounds = IntBounds(100, 200, 300, 260),
        )
        val click = AccessibilityEventMapper.map(clickSignal)!!
        assertEquals(InteractionTypes.TAP, click.type)
        assertEquals(1_000L, click.tMs)
        assertEquals(200L, click.x)
        assertEquals(230L, click.y)
        assertEquals("Save changes", click.label)
        assertEquals(InteractionSources.ACCESSIBILITY, click.source)
        assertEquals(IntBounds(100, 200, 300, 260), click.bounds)

        val scroll = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.SCROLL,
                tMs = 2_000L,
                packageName = "com.example.app",
                className = "androidx.recyclerview.widget.RecyclerView",
                label = "List",
                bounds = IntBounds(0, 0, 720, 1600),
                scrollDx = 0,
                scrollDy = -450,
            ),
        )!!
        assertEquals(InteractionTypes.SCROLL, scroll.type)
        assertEquals(0L, scroll.dx)
        assertEquals(-450L, scroll.dy)
        assertEquals(360L, scroll.x)

        val window = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.WINDOW,
                tMs = 2_500L,
                packageName = "com.android.settings",
                className = "com.android.settings.HomepageActivity",
                label = "Settings",
            ),
        )!!
        assertEquals(InteractionTypes.WINDOW, window.type)
        assertEquals("Settings", window.label)
        assertNull(window.x)
        assertNull(window.bounds)

        assertNull(
            AccessibilityEventMapper.map(
                AccessibilitySignal(
                    kind = AccessibilityKind.TEXT_CHANGED,
                    tMs = 3_000L,
                    packageName = "com.example.app",
                    label = "secret typed text",
                    textCaptureEnabled = false,
                ),
            ),
        )
        assertNull(
            AccessibilityEventMapper.map(
                AccessibilitySignal(
                    kind = AccessibilityKind.TEXT_CHANGED,
                    tMs = 3_000L,
                    packageName = "com.example.app",
                    label = "hunter2",
                    isPassword = true,
                    textCaptureEnabled = true,
                ),
            ),
        )
        val text = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.TEXT_CHANGED,
                tMs = 3_000L,
                packageName = "com.example.app",
                className = "android.widget.EditText",
                label = "secret typed text",
                isEditable = true,
                textCaptureEnabled = true,
                bounds = IntBounds(10, 20, 210, 80),
            ),
        )!!
        assertEquals(InteractionTypes.TEXT, text.type)
        assertEquals(AccessibilityEventMapper.REDACTED_TEXT, text.label)
        assertFalse(text.label!!.contains("secret"))

        val passwordClick = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.CLICK,
                tMs = 4_000L,
                packageName = "com.example.app",
                label = "hunter2",
                isPassword = true,
                textCaptureEnabled = true,
            ),
        )!!
        assertNull(passwordClick.label)
        val editableClick = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.CLICK,
                tMs = 4_100L,
                packageName = "com.example.app",
                label = "typed text",
                isEditable = true,
                textCaptureEnabled = true,
            ),
        )!!
        assertNull(editableClick.label)

        val longLabel = AccessibilityEventMapper.sanitizeLabel("a".repeat(200))
        assertEquals(AccessibilityEventMapper.MAX_LABEL_LENGTH, longLabel!!.length)
        assertEquals(0L to 0L, AccessibilityEventMapper.sanitizeScrollDeltas(-1L, -1L))
        assertEquals(0L to 393L, AccessibilityEventMapper.sanitizeScrollDeltas(0L, 393L))
        assertEquals(-450L to 0L, AccessibilityEventMapper.sanitizeScrollDeltas(-450L, 0L))
    }

    @Test
    fun recorderMergesRawTapWithAccessibilityClick() {
        val recorder = InteractionRecorder()
        val input = InteractionEvent(
            type = InteractionTypes.TAP,
            tMs = 1_090L,
            x = 195L,
            y = 240L,
            source = InteractionSources.INPUT,
        )
        val semantic = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.CLICK,
                tMs = 1_000L,
                packageName = "com.example.app",
                className = "android.widget.Button",
                label = "Save",
                bounds = IntBounds(100, 200, 300, 260),
            ),
        )!!
        assertTrue(recorder.record(input))
        assertTrue(recorder.record(semantic))
        val events = recorder.snapshot().events
        assertEquals(1, events.size)
        val merged = events.single()
        assertEquals(InteractionTypes.TAP, merged.type)
        assertEquals(1_000L, merged.tMs)
        assertEquals(195L, merged.x)
        assertEquals(240L, merged.y)
        assertEquals("com.example.app", merged.packageName)
        assertEquals("Save", merged.label)
        assertEquals("android.widget.Button", merged.className)
        assertEquals(IntBounds(100, 200, 300, 260), merged.bounds)
        assertEquals(InteractionSources.MERGED, merged.source)
    }

    @Test
    fun recorderMergesSemanticFirstAndRespectsWindowAndDistance() {
        val semanticFirst = InteractionRecorder()
        val semantic = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.CLICK,
                tMs = 1_000L,
                packageName = "com.example.app",
                label = "Continue",
                bounds = IntBounds(200, 300, 400, 360),
            ),
        )!!
        semanticFirst.record(semantic)
        semanticFirst.record(
            InteractionEvent(
                type = InteractionTypes.TAP,
                tMs = 1_100L,
                x = 305L,
                y = 330L,
                source = InteractionSources.INPUT,
            ),
        )
        val merged = semanticFirst.snapshot().events.single()
        assertEquals(InteractionSources.MERGED, merged.source)
        assertEquals(305L, merged.x)
        assertEquals("Continue", merged.label)

        val tooLate = InteractionRecorder()
        tooLate.record(semantic)
        tooLate.record(
            InteractionEvent(
                type = InteractionTypes.TAP,
                tMs = 1_500L,
                x = 305L,
                y = 330L,
                source = InteractionSources.INPUT,
            ),
        )
        assertEquals(2, tooLate.snapshot().events.size)

        val tooFar = InteractionRecorder()
        tooFar.record(semantic)
        tooFar.record(
            InteractionEvent(
                type = InteractionTypes.TAP,
                tMs = 1_050L,
                x = 650L,
                y = 1500L,
                source = InteractionSources.INPUT,
            ),
        )
        assertEquals(2, tooFar.snapshot().events.size)
    }

    @Test
    fun recorderMergesScrollWithRawSwipe() {
        val recorder = InteractionRecorder()
        val semantic = AccessibilityEventMapper.map(
            AccessibilitySignal(
                kind = AccessibilityKind.SCROLL,
                tMs = 2_000L,
                packageName = "com.example.app",
                className = "androidx.recyclerview.widget.RecyclerView",
                label = "List",
                bounds = IntBounds(0, 100, 720, 1500),
                scrollDx = 0,
                scrollDy = -450,
            ),
        )!!
        recorder.record(semantic)
        recorder.record(
            InteractionEvent(
                type = InteractionTypes.SWIPE,
                tMs = 2_060L,
                x = 360L,
                y = 1200L,
                dx = 0L,
                dy = -500L,
                source = InteractionSources.INPUT,
            ),
        )
        val merged = recorder.snapshot().events.single()
        assertEquals(InteractionTypes.SCROLL, merged.type)
        assertEquals(InteractionSources.MERGED, merged.source)
        assertEquals(360L, merged.x)
        assertEquals(1200L, merged.y)
        assertEquals(-450L, merged.dy)
        assertEquals("List", merged.label)
    }

    @Test
    fun recorderBoundsBufferRedactsTextAndCloses() {
        val recorder = InteractionRecorder(maxEvents = 5, mergeWindowMs = 0L)
        for (index in 0 until 8) {
            recorder.record(
                InteractionEvent(
                    type = InteractionTypes.FOCUS,
                    tMs = index * 1_000L,
                    source = InteractionSources.ACCESSIBILITY,
                ),
            )
        }
        val snapshot = recorder.snapshot()
        assertEquals(5, snapshot.events.size)
        assertEquals(3, snapshot.droppedEvents)
        assertEquals(3_000L, snapshot.events.first().tMs)

        val textRecorder = InteractionRecorder()
        textRecorder.record(
            InteractionEvent(
                type = InteractionTypes.TEXT,
                tMs = 10L,
                label = "should never persist",
                source = InteractionSources.ACCESSIBILITY,
            ),
        )
        val textEvent = textRecorder.snapshot().events.single()
        assertEquals(AccessibilityEventMapper.REDACTED_TEXT, textEvent.label)

        val finished = textRecorder.finish()
        assertEquals(1, finished.events.size)
        assertFalse(
            textRecorder.record(
                InteractionEvent(
                    type = InteractionTypes.TAP,
                    tMs = 20L,
                    source = InteractionSources.ACCESSIBILITY,
                ),
            ),
        )
        assertEquals(1, textRecorder.snapshot().events.size)
    }

    private fun sampleInput(
        interactions: List<InteractionEvent>,
        interactionGaps: List<String> = emptyList(),
    ): RecordingSidecarInput = RecordingSidecarInput(
        recordingId = "clopsie-20261219-120000-ab12",
        createdAtMs = 1_797_600_000_000L,
        durationMs = 12_000L,
        profile = RecordingProfile.BALANCED,
        microphoneRequested = false,
        hasAudio = false,
        screenWidth = 720,
        screenHeight = 1600,
        densityDpi = 320,
        videoWidth = 576,
        videoHeight = 1280,
        interactions = interactions,
        interactionGaps = interactionGaps,
    )

    @Test
    fun interactionsJsonUsesExtendedV1EventFields() {
        val events = listOf(
            InteractionEvent(
                type = InteractionTypes.TAP,
                tMs = 1_200L,
                x = 195L,
                y = 240L,
                packageName = "com.example.app",
                label = "Save",
                source = InteractionSources.MERGED,
                className = "android.widget.Button",
                bounds = IntBounds(100, 200, 300, 260),
            ),
            InteractionEvent(
                type = InteractionTypes.WINDOW,
                tMs = 2_500L,
                packageName = "com.android.settings",
                label = "Settings",
                source = InteractionSources.ACCESSIBILITY,
            ),
            InteractionEvent(
                type = InteractionTypes.TEXT,
                tMs = 3_000L,
                x = 100L,
                y = 200L,
                packageName = "com.example.app",
                label = AccessibilityEventMapper.REDACTED_TEXT,
                source = InteractionSources.ACCESSIBILITY,
                bounds = IntBounds(10, 20, 190, 60),
            ),
            InteractionEvent(
                type = InteractionTypes.LONG_PRESS,
                tMs = 3_400L,
                x = 300L,
                y = 900L,
                source = InteractionSources.INPUT,
            ),
        )
        val parsed = Json.parse(ArecWriter.interactionsJson(sampleInput(events))).obj()
        assertEquals("clopsie.interactions.v1", parsed.requireString("schema"))
        assertEquals("clopsie-20261219-120000-ab12", parsed.requireString("recording_id"))
        val items = parsed.requireArray("events").items
        assertEquals(4, items.size)
        val first = items[0].obj()
        assertEquals("tap", first.requireString("type"))
        assertEquals(1_200L, first.requireLong("t_ms"))
        assertEquals(195L, first.requireLong("x"))
        assertEquals(240L, first.requireLong("y"))
        assertEquals(0L, first.requireLong("dx"))
        assertEquals(0L, first.requireLong("dy"))
        assertEquals("com.example.app", first.requireString("package"))
        assertEquals("Save", first.requireString("label"))
        assertEquals("merged", first.requireString("source"))
        assertEquals("android.widget.Button", first.requireString("class"))
        val bounds = first.requireArray("bounds").items.map { (it as JsonValue.Num).asLong() }
        assertEquals(listOf(100L, 200L, 300L, 260L), bounds)

        val window = items[1].obj()
        assertEquals("window", window.requireString("type"))
        assertTrue(window.fields["x"] is JsonValue.Null)
        assertTrue(window.fields["y"] is JsonValue.Null)
        assertTrue(window.fields["class"] is JsonValue.Null)
        assertTrue(window.fields["bounds"] is JsonValue.Null)
        assertEquals("Settings", window.requireString("label"))

        val text = items[2].obj()
        assertEquals("text", text.requireString("type"))
        assertEquals(AccessibilityEventMapper.REDACTED_TEXT, text.requireString("label"))
        assertEquals("accessibility", text.requireString("source"))

        val longPress = items[3].obj()
        assertEquals("long_press", longPress.requireString("type"))
        assertEquals("input", longPress.requireString("source"))
        assertTrue(longPress.fields["package"] is JsonValue.Null)
        assertTrue(longPress.fields["label"] is JsonValue.Null)
        assertTrue(parsed.requireArray("capture_gaps").items.isEmpty())
    }

    @Test
    fun arecReportsInteractionCountsAndHonestZeroFallback() {
        val events = listOf(
            InteractionEvent(
                type = InteractionTypes.TAP,
                tMs = 1_000L,
                x = 100L,
                y = 200L,
                source = InteractionSources.MERGED,
            ),
            InteractionEvent(
                type = InteractionTypes.WINDOW,
                tMs = 2_000L,
                packageName = "com.android.settings",
                label = "Settings",
                source = InteractionSources.ACCESSIBILITY,
            ),
            InteractionEvent(
                type = InteractionTypes.TEXT,
                tMs = 3_000L,
                label = AccessibilityEventMapper.REDACTED_TEXT,
                source = InteractionSources.ACCESSIBILITY,
            ),
        )
        val text = ArecWriter.arec(sampleInput(events))
        assertTrue(
            text.contains(
                "- Interaction sidecar: [interactions.json](interactions.json), 3 events (tap 1, text 1, window 1)",
            ),
        )
        assertTrue(text.contains("Recorded 3 interaction events"))
        assertTrue(text.contains("- tap: 1"))
        assertTrue(text.contains("- window: 1"))
        assertTrue(text.contains("- text: 1"))
        assertTrue(text.contains("[redacted]"))
        assertFalse(text.contains(ArecWriter.INTERACTIONS_GAP))
        assertTrue(text.contains("## Interactions"))

        val gap = "Accessibility interaction capture is off and privileged raw input is unavailable."
        val zeroInput = sampleInput(emptyList(), listOf(gap))
        val zeroJson = Json.parse(ArecWriter.interactionsJson(zeroInput)).obj()
        assertEquals(0, zeroJson.requireArray("events").items.size)
        assertEquals(gap, (zeroJson.requireArray("capture_gaps").items.single() as JsonValue.Str).value)
        val zeroArec = ArecWriter.arec(zeroInput)
        assertTrue(zeroArec.contains("- Interaction sidecar: [interactions.json](interactions.json), 0 events"))
        assertTrue(zeroArec.contains(gap))
        assertFalse(zeroArec.contains(ArecWriter.INTERACTIONS_GAP))
    }
}
