package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Screenshot pipeline decisions on the JVM: the encode ladder (quality then
 * downscale, budget-bounded), the base64 size estimate, the on-demand capture
 * rate limiter, and the stream fps clamp.
 */
class BridgeScreenshotPipelineTest {

    @Test
    fun ladderStopsAtTheFirstFit() {
        val encoder = FakeJpegEncoder { maxWidth, quality ->
            if (maxWidth == null && quality == 80) 100_000 else Int.MAX_VALUE / 2
        }
        val ladder = BridgeJpegLadder(encoder)
        val result = ladder.encode(BridgeGrabResult.Success("handle", 720, 1600))
        assertNotNull(result)
        assertEquals(100_000, result!!.bytes.size)
        assertEquals(720, result.width)
        assertEquals(1600, result.height)
        assertEquals(listOf<Pair<Int?, Int>>(null to 80), encoder.calls)
    }

    @Test
    fun ladderFallsThroughQualitiesBeforeDownscaling() {
        // Native widths: 1 MiB, 800 KiB, then 500 KiB fits (base64 ~667 KiB <= 900 KiB budget).
        val encoder = FakeJpegEncoder { maxWidth, quality ->
            when {
                maxWidth == null && quality == 80 -> 1_000_000
                maxWidth == null && quality == 65 -> 800_000
                maxWidth == null && quality == 50 -> 500_000
                else -> Int.MAX_VALUE / 2
            }
        }
        val ladder = BridgeJpegLadder(encoder)
        val result = ladder.encode(BridgeGrabResult.Success("handle", 720, 1600))
        assertNotNull(result)
        assertEquals(500_000, result!!.bytes.size)
        assertEquals(listOf(null to 80, null to 65, null to 50), encoder.calls)
    }

    @Test
    fun ladderDownscalesWhenEveryNativeQualityIsTooBig() {
        // 800 KiB JPEGs exceed the 900 KiB frame budget once base64-encoded
        // without allocating unrealistic test buffers.
        val encoder = FakeJpegEncoder { maxWidth, _ ->
            when (maxWidth) {
                null -> 800_000
                540 -> 400_000
                else -> 800_000
            }
        }
        val ladder = BridgeJpegLadder(encoder)
        val result = ladder.encode(BridgeGrabResult.Success("handle", 1080, 2400))
        assertNotNull(result)
        assertEquals(540, result!!.width)
        // Height scales proportionally to the encoded width.
        assertEquals(1200, result.height)
        assertEquals(540 to 80, encoder.calls.last())
    }

    @Test
    fun ladderSkipsDownscalesWiderThanNative() {
        val encoder = FakeJpegEncoder { _, _ -> 800_000 }
        val ladder = BridgeJpegLadder(encoder)
        // Native 400: 540 is wider than native and must not be tried; 360 is.
        ladder.encode(BridgeGrabResult.Success("handle", 400, 800))
        assertEquals(listOf<Int?>(null, 360), encoder.calls.map { it.first }.distinct())
    }

    @Test
    fun ladderGivesUpInsteadOfSendingOversize() {
        val encoder = FakeJpegEncoder { _, _ -> 800_000 }
        val ladder = BridgeJpegLadder(encoder)
        assertNull(ladder.encode(BridgeGrabResult.Success("handle", 720, 1600)))
        // The full ladder ran: 3 widths x 4 qualities.
        assertEquals(12, encoder.calls.size)
    }

    @Test
    fun encoderFailureStepsDownWithoutThrowing() {
        // The first ladder step fails (null); the ladder must step down without
        // throwing and still produce a fitting frame.
        val ladder = BridgeJpegLadder(object : BridgeJpegEncoder {
            override fun encode(handle: Any?, nativeWidth: Int, nativeHeight: Int, maxWidth: Int?, quality: Int): EncodedJpeg? {
                if (quality == 80 && maxWidth == null) return null // first step fails
                return EncodedJpeg(FakeJpegEncoder.jpegBytes(100_000), nativeWidth, nativeHeight)
            }
        })
        val result = ladder.encode(BridgeGrabResult.Success(null, 720, 1600))
        assertNotNull(result)
        assertEquals(720, result!!.width)
    }

    @Test
    fun base64SizeEstimateMatchesTheWireShape() {
        // 3 bytes become 4 base64 characters; padding is included.
        assertEquals(4, BridgeScreenshotLadder.base64Size(1))
        assertEquals(4, BridgeScreenshotLadder.base64Size(2))
        assertEquals(4, BridgeScreenshotLadder.base64Size(3))
        assertEquals(8, BridgeScreenshotLadder.base64Size(4))
        assertTrue(
            BridgeScreenshotLadder.encodedFrameSize(690_000) <= BridgeScreenshotLadder.FRAME_BUDGET_BYTES,
        )
        assertTrue(
            BridgeScreenshotLadder.encodedFrameSize(700_000) > BridgeScreenshotLadder.FRAME_BUDGET_BYTES,
        )
    }

    @Test
    fun jpegBytesCarryTheMagicHeader() {
        val bytes = FakeJpegEncoder.jpegBytes(16)
        assertEquals(0xFF.toByte(), bytes[0])
        assertEquals(0xD8.toByte(), bytes[1])
        assertEquals(0xFF.toByte(), bytes[2])
    }

    @Test
    fun captureRateLimiterIsTwoPerSecond() {
        val limiter = IntervalRateLimiter(500)
        assertTrue(limiter.tryAcquire(0))
        assertFalse(limiter.tryAcquire(499))
        assertTrue(limiter.tryAcquire(500))
        assertFalse(limiter.tryAcquire(900))
        assertTrue(limiter.tryAcquire(1_000))
    }

    @Test
    fun streamFpsClampsToFive() {
        assertEquals(5, BridgeScreenshotLadder.effectiveStreamFps(60))
        assertEquals(5, BridgeScreenshotLadder.effectiveStreamFps(5))
        assertEquals(3, BridgeScreenshotLadder.effectiveStreamFps(3))
        assertEquals(1, BridgeScreenshotLadder.effectiveStreamFps(1))
    }

    @Test
    fun frameFingerprintIsStableForEqualBytesAndDiffersForChangedBytes() {
        val first = FakeJpegEncoder.jpegBytes(64)
        val same = FakeJpegEncoder.jpegBytes(64)
        val changed = same.copyOf().also { it[10] = (it[10] + 1).toByte() }
        assertEquals(FrameFingerprint.of(first), FrameFingerprint.of(same))
        assertNotEquals(FrameFingerprint.of(first), FrameFingerprint.of(changed))
        assertEquals(FrameFingerprint.of(ByteArray(0)), FrameFingerprint.of(ByteArray(0)))
    }
}