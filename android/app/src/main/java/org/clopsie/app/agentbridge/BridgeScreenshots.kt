package org.clopsie.app.agentbridge

/**
 * Agent Bridge screenshot pipeline, following `docs/design/agent-bridge-android.md`
 * sections 3.3 and 4: bounded frames, a JPEG encode ladder that never exceeds
 * the frame budget, an on-demand capture rate limit, and the stream fps clamp.
 *
 * Pure Kotlin with seams for capture and encoding so the pipeline decisions are
 * unit-testable on the JVM; the Android implementation (`takeScreenshot` on API
 * 30+, `Bitmap.compress`) lives in `AccessibilityNodeSource.kt`. Frame data is
 * never stored and never logged: only counts and codes reach the logs.
 */

sealed interface BridgeGrabResult {
    /** A fresh capture; [handle] is the platform bitmap (encoded, then released; never stored). */
    data class Success(val handle: Any?, val width: Int, val height: Int) : BridgeGrabResult

    /** The current surface blocks capture (FLAG_SECURE): reported to the peer as secure_window. */
    data class SecureWindow(val message: String) : BridgeGrabResult

    /** Capture is unavailable (API below 30, internal error, timeout): reported as unavailable. */
    data class Unavailable(val message: String) : BridgeGrabResult

    /**
     * The platform throttled this capture (too soon after the previous one):
     * nothing failed, so the runtime retries later instead of answering an error.
     */
    data object RetryLater : BridgeGrabResult
}

interface BridgeFrameSource {
    /** True when the platform supports takeScreenshot (API 30+); below that "screenshot" is not advertised. */
    val supported: Boolean

    /** Blocking capture on the calling (worker) thread; the handle is released after encoding. */
    fun grab(): BridgeGrabResult

    /** Releases a captured handle (bitmap recycle on Android). */
    fun release(handle: Any?)
}

data class EncodedJpeg(val bytes: ByteArray, val width: Int, val height: Int)

interface BridgeJpegEncoder {
    /**
     * Encodes [handle] at [quality], scaled so the width is at most [maxWidth]
     * (native width when null). Returns null when encoding fails.
     */
    fun encode(handle: Any?, nativeWidth: Int, nativeHeight: Int, maxWidth: Int?, quality: Int): EncodedJpeg?
}

object BridgeScreenshotLadder {
    /** Design section 4: quality 80, 65, 50, 35, then downscale width (native, 540, 360). */
    val QUALITIES: IntArray = intArrayOf(80, 65, 50, 35)
    val DOWNSCALED_WIDTHS: IntArray = intArrayOf(540, 360)

    /**
     * Stream cap, not an achievable phone rate: the PC Eye ring/clips/video
     * pipeline accepts 5 fps, but the platform takeScreenshot interval floor
     * (333 ms) and the shared 400 ms grab spacing cap sustained phone output at
     * about 2.5 fps (measured ~1.5 fps on A03). Captures take priority.
     */
    const val MAX_STREAM_FPS = 5

    fun effectiveStreamFps(maxFps: Int): Int = maxFps.coerceAtMost(MAX_STREAM_FPS)

    /** A screenshot JSON frame stays at most ~900 KiB, leaving headroom under the 1 MiB limit. */
    const val FRAME_BUDGET_BYTES = 900 * 1024

    /** Type/seq/timestamp/format/width/height/captureId overhead around the base64 data. */
    const val JSON_OVERHEAD_BYTES = 512

    /** Base64 inflates 3 bytes to 4 characters; +2 covers padding. */
    fun base64Size(jpegBytes: Int): Int = (jpegBytes + 2) / 3 * 4

    fun encodedFrameSize(jpegBytes: Int): Int = base64Size(jpegBytes) + JSON_OVERHEAD_BYTES

    fun fits(jpegBytes: Int, budgetBytes: Int): Boolean = encodedFrameSize(jpegBytes) <= budgetBytes
}

/**
 * Walks the encode ladder until the base64 JSON frame fits the budget, or gives
 * up and returns null (the frame is dropped and counted, never sent oversize).
 */
class BridgeJpegLadder(
    private val encoder: BridgeJpegEncoder,
    private val budgetBytes: Int = BridgeScreenshotLadder.FRAME_BUDGET_BYTES,
) {
    fun encode(grab: BridgeGrabResult.Success): EncodedJpeg? {
        val widths = ArrayList<Int?>()
        widths.add(null) // native width first
        for (width in BridgeScreenshotLadder.DOWNSCALED_WIDTHS) {
            if (width > 0 && width < grab.width) widths.add(width)
        }
        for (maxWidth in widths) {
            for (quality in BridgeScreenshotLadder.QUALITIES) {
                val encoded = try {
                    encoder.encode(grab.handle, grab.width, grab.height, maxWidth, quality)
                } catch (_: Exception) {
                    null
                } ?: continue
                if (BridgeScreenshotLadder.fits(encoded.bytes.size, budgetBytes)) {
                    return encoded
                }
            }
        }
        return null
    }
}

/** Single-slot interval limiter with an injected clock; used for the 2/s capture cap. */
class IntervalRateLimiter(private val minIntervalMs: Long) {
    private var lastAt = Long.MIN_VALUE / 4

    fun tryAcquire(nowMs: Long): Boolean {
        if (nowMs - lastAt < minIntervalMs) return false
        lastAt = nowMs
        return true
    }
}

/**
 * 64-bit FNV-1a over encoded frame bytes: the stream resends a frame only when
 * its fingerprint changes. A hash instead of the bytes keeps the retained
 * memory at eight bytes, far under the design's one-frame budget.
 */
object FrameFingerprint {
    private const val FNV_OFFSET_BASIS = -0x340d631b7bdddcdbL // 0xcbf29ce484222325
    private const val FNV_PRIME = 0x100000001b3L // 1099511628211

    fun of(bytes: ByteArray): Long {
        var hash = FNV_OFFSET_BASIS
        for (byte in bytes) {
            hash = hash xor (byte.toLong() and 0xFFL)
            hash *= FNV_PRIME
        }
        return hash
    }
}
