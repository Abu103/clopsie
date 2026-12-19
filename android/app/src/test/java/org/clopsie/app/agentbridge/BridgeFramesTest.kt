package org.clopsie.app.agentbridge

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.optString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class BridgeFramesTest {
    @Test
    fun jsonFrameRoundTrips() {
        val out = ByteArrayOutputStream()
        BridgeFrames.writeJsonFrame(
            out,
            buildJson {
                put("type", "hello")
                put("n", 1)
            },
        )
        val decoded = BridgeFrames.readJsonFrame(ByteArrayInputStream(out.toByteArray()))
        assertNotNull(decoded)
        assertEquals("hello", decoded!!.optString("type"))
    }

    @Test
    fun oversizeLengthIsRejectedBeforeTheBodyIsRead() {
        val header = byteArrayOf(BridgeProtocol.FRAME_JSON.toByte(), 0x00, 0x10, 0x00, 0x01)
        val input = object : InputStream() {
            private var reads = 0
            override fun read(): Int {
                if (reads >= header.size) throw AssertionError("body was read")
                return header[reads++].toInt() and 0xFF
            }
        }
        assertThrows(BridgeProtocolException::class.java) { BridgeFrames.readFrame(input) }
    }

    @Test
    fun invalidFramesFromTheContractFixtureAreRejected() {
        // Hex values copied from packages/agent-bridge/test/fixtures/agent-bridge-v1.json
        // ("invalidFrames"): unknown kind, oversize length, empty payload, invalid UTF-8,
        // invalid JSON.
        val cases = listOf(
            "unknownKind" to "42000000027b7d",
            "frameTooLarge" to "4a00100001",
            "emptyPayload" to "4a00000000",
            "invalidUtf8" to "4a00000001ff",
            "invalidJson" to "4a000000017b",
        )
        for ((name, encoded) in cases) {
            assertThrows(name, BridgeProtocolException::class.java) {
                BridgeFrames.readJsonFrame(ByteArrayInputStream(hex(encoded)))
            }
        }
    }

    @Test
    fun cleanEofReturnsNullAndPartialFramesThrow() {
        assertNull(BridgeFrames.readFrame(ByteArrayInputStream(ByteArray(0))))
        assertThrows(BridgeProtocolException::class.java) {
            BridgeFrames.readFrame(ByteArrayInputStream(byteArrayOf(BridgeProtocol.FRAME_JSON.toByte(), 0, 0)))
        }
        assertThrows(BridgeProtocolException::class.java) {
            BridgeFrames.readFrame(
                ByteArrayInputStream(byteArrayOf(BridgeProtocol.FRAME_JSON.toByte(), 0, 0, 0, 10, 1, 2)),
            )
        }
    }

    @Test
    fun writingAnOversizePayloadIsRejected() {
        assertThrows(BridgeProtocolException::class.java) {
            BridgeFrames.writeFrame(
                ByteArrayOutputStream(),
                BridgeProtocol.FRAME_JSON,
                ByteArray(BridgeProtocol.MAX_JSON_BYTES + 1),
            )
        }
    }

    private fun hex(text: String): ByteArray {
        val clean = text.replace(" ", "")
        return ByteArray(clean.length / 2) { index ->
            clean.substring(index * 2, index * 2 + 2).toInt(16).toByte()
        }
    }
}
