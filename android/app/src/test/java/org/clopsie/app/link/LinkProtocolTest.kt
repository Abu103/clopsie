package org.clopsie.app.link

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

class LinkProtocolTest {
    private val id1 = "00000000-0000-4000-8000-000000000001"
    private val id2 = "00000000-0000-4000-8000-000000000002"
    private val bundleId = "00000000-0000-4000-8000-000000000003"
    private val sha = "a".repeat(64)
    private val sha2 = "b".repeat(64)
    private val device = LinkDevice("device-1", "Pixel Test", "android", "0.1.0")

    private fun allMessages(): List<LinkMessage> = listOf(
        HelloMessage(1, device, listOf("text", "file")),
        PingMessage("nonce-1", 1000L),
        PongMessage("nonce-1", 1001L),
        PairRequestMessage("123456", device, "f".repeat(64)),
        PairAcceptMessage(device, "e".repeat(64)),
        PairRejectMessage(device, "e".repeat(64), "bad code"),
        PairRejectMessage(device, "e".repeat(64), null),
        TextMessage(id1, "hello world", 2000L),
        OfferMessage(id1, "recording.mp4", 4096L, sha, "file", null),
        OfferMessage(id1, "recording.mp4", 4096L, sha, "bundle-member", bundleId),
        AcceptMessage(id1, 1024L),
        RejectMessage(id1, "no space"),
        CompleteMessage(id1, sha),
        DoneMessage(id1, "bundles/$bundleId/recording.mp4"),
        DoneMessage(id1, null),
        CancelMessage(id1, "user cancelled"),
        ErrorMessage("protocol_error", "bad frame", id1),
        ErrorMessage("not_paired", "pair first", null),
    )

    @Test
    fun allControlMessagesRoundTrip() {
        for (message in allMessages()) {
            val encoded = LinkMessageCodec.encode(message)
            val decoded = LinkMessageCodec.decode(encoded)
            assertEquals(message, decoded)
        }
    }

    @Test
    fun offerNormalizesShaAndValidatesBundleRequirement() {
        val encoded = """{"type":"offer","transferId":"$id1","name":"a.bin","size":3,"sha256":"${"A".repeat(64)}","kind":"file"}"""
        val decoded = LinkMessageCodec.decode(encoded) as OfferMessage
        assertEquals("a".repeat(64), decoded.sha256)
        assertThrows(LinkProtocolException::class.java) {
            LinkMessageCodec.decode(
                """{"type":"offer","transferId":"$id1","name":"a.bin","size":3,"sha256":"$sha","kind":"bundle-member"}""",
            )
        }
        assertThrows(LinkProtocolException::class.java) {
            LinkMessageCodec.decode(
                """{"type":"offer","transferId":"$id1","name":"a.bin","size":3,"sha256":"$sha","kind":"other"}""",
            )
        }
    }

    @Test
    fun invalidControlMessagesAreProtocolErrors() {
        val invalid = listOf(
            "not json",
            "[]",
            """{"type":"unknown"}""",
            """{"type":"hello","protocol":1}""",
            """{"type":"text","id":"not-a-uuid","body":"hi","sentAt":1}""",
            """{"type":"text","id":"$id1","body":"hi","sentAt":-1}""",
            """{"type":"accept","transferId":"$id1","offset":-5}""",
            """{"type":"offer","transferId":"$id1","name":"x","size":-1,"sha256":"$sha","kind":"file"}""",
            """{"type":"offer","transferId":"$id1","name":"x","size":1,"sha256":"short","kind":"file"}""",
            """{"type":"complete","transferId":"$id1","sha256":"$sha2"}""".replace(sha2, "zzz"),
            """{"type":"ping","nonce":"","sentAt":1}""",
            """{"type":"pair.request","code":"1","device":{"id":"d","name":"n","platform":"android","version":"1"},"fingerprint":""}""",
        )
        for (text in invalid) {
            assertThrows(LinkProtocolException::class.java) { LinkMessageCodec.decode(text) }
        }
        val tooLong = "a".repeat(LinkProtocol.MAX_TEXT_BYTES + 1)
        assertThrows(LinkProtocolException::class.java) {
            LinkMessageCodec.decode("""{"type":"text","id":"$id1","body":"$tooLong","sentAt":1}""")
        }
    }

    @Test
    fun spake2ControlMessagesRoundTripAndAcceptContractAliases() {
        val point = "04" + "11".repeat(64)
        val spake2 = PairSpake2Message(device, "a".repeat(64), point, "secret")
        assertEquals(spake2, LinkMessageCodec.decode(LinkMessageCodec.encode(spake2)))
        val reply = PairSpake2ReplyMessage(device, "b".repeat(64), point)
        assertEquals(reply, LinkMessageCodec.decode(LinkMessageCodec.encode(reply)))
        val confirm = PairConfirmMessage("c".repeat(64))
        assertEquals(confirm, LinkMessageCodec.decode(LinkMessageCodec.encode(confirm)))
        val accept = PairAcceptMessage(device, "d".repeat(64), mac = "e".repeat(64))
        assertEquals(accept, LinkMessageCodec.decode(LinkMessageCodec.encode(accept)))

        val alias = LinkMessageCodec.decode(
            """{"type":"pair.spake2","device":{"id":"d","name":"n","platform":"android","version":"1"},"fingerprint":"${"a".repeat(64)}","pA":"${point.uppercase()}"}""",
        ) as PairSpake2Message
        assertEquals(point, alias.message)
        assertThrows(LinkProtocolException::class.java) {
            LinkMessageCodec.decode("""{"type":"pair.confirm","mac":"short"}""")
        }
        assertThrows(LinkProtocolException::class.java) {
            LinkMessageCodec.decode(
                """{"type":"pair.spake2","device":{"id":"d","name":"n","platform":"android","version":"1"},"fingerprint":"${"a".repeat(64)}","message":"${"05" + "11".repeat(64)}"}""",
            )
        }
    }

    @Test
    fun jsonAndBinaryFramesRoundTripInSequence() {
        val out = ByteArrayOutputStream()
        val hello = HelloMessage(1, device, LinkProtocol.CAPABILITIES)
        val accept = AcceptMessage(id1, 2048L)
        val data = ByteArray(4096) { (it % 251).toByte() }
        LinkFrameCodec.writeJsonFrame(out, hello)
        LinkFrameCodec.writeBinaryFrame(out, id1, 2048L, data)
        LinkFrameCodec.writeJsonFrame(out, accept)
        val input = ByteArrayInputStream(out.toByteArray())

        val first = LinkFrameCodec.readFrame(input) as LinkFrame.Json
        assertEquals(hello, first.message)
        val second = LinkFrameCodec.readFrame(input) as LinkFrame.Binary
        assertEquals(id1, second.transferId)
        assertEquals(2048L, second.offset)
        assertArrayEquals(data, second.data)
        val third = LinkFrameCodec.readFrame(input) as LinkFrame.Json
        assertEquals(accept, third.message)
        assertNull(LinkFrameCodec.readFrame(input))
    }

    @Test
    fun rejectsUnknownKindsOversizeAndTruncatedFrames() {
        val unknown = ByteArrayInputStream(byteArrayOf('X'.code.toByte()))
        assertThrows(LinkProtocolException::class.java) { LinkFrameCodec.readFrame(unknown) }

        val oversized = ByteArrayInputStream(
            byteArrayOf(
                'J'.code.toByte(),
                0, 0x10, 0x00, 0x01, // 1 MiB + 1
            ),
        )
        assertThrows(LinkProtocolException::class.java) { LinkFrameCodec.readFrame(oversized) }

        val truncatedHeader = ByteArrayInputStream(byteArrayOf('J'.code.toByte(), 0, 0))
        assertThrows(LinkProtocolException::class.java) { LinkFrameCodec.readFrame(truncatedHeader) }

        val truncatedPayload = ByteArrayInputStream(byteArrayOf('J'.code.toByte(), 0, 0, 0, 10, '{'.code.toByte()))
        assertThrows(LinkProtocolException::class.java) { LinkFrameCodec.readFrame(truncatedPayload) }
    }

    @Test
    fun rejectsInvalidUtf8AndInvalidJsonFrames() {
        val invalidUtf8 = ByteArrayOutputStream().apply {
            write('J'.code)
            write(byteArrayOf(0, 0, 0, 2))
            write(byteArrayOf(0xC3.toByte(), 0x28))
        }.toByteArray()
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.readFrame(ByteArrayInputStream(invalidUtf8))
        }
        val invalidJson = ByteArrayOutputStream().apply {
            val payload = "{oops".toByteArray()
            write('J'.code)
            write(byteArrayOf(0, 0, 0, payload.size.toByte()))
            write(payload)
        }.toByteArray()
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.readFrame(ByteArrayInputStream(invalidJson))
        }
    }

    @Test
    fun rejectsMalformedBinaryFrames() {
        val shortHeader = ByteArrayOutputStream().apply {
            write('B'.code)
            write(byteArrayOf(0, 0, 0, 10))
            write(ByteArray(10))
        }.toByteArray()
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.readFrame(ByteArrayInputStream(shortHeader))
        }
        val badUuidPayload = ByteArray(44)
        val badUuid = ByteArrayOutputStream().apply {
            write('B'.code)
            write(byteArrayOf(0, 0, 0, 44))
            write(badUuidPayload)
        }.toByteArray()
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.readFrame(ByteArrayInputStream(badUuid))
        }
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.writeBinaryFrame(ByteArrayOutputStream(), "nope", 0, ByteArray(1))
        }
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.writeBinaryFrame(ByteArrayOutputStream(), id1, -1, ByteArray(1))
        }
    }

    @Test
    fun rejectsOversizedBinaryPayload() {
        val tooBig = ByteArray(LinkProtocol.MAX_BINARY_FRAME)
        assertThrows(LinkProtocolException::class.java) {
            LinkFrameCodec.writeBinaryFrame(ByteArrayOutputStream(), id1, 0, tooBig)
        }
        val maxData = ByteArray(LinkProtocol.MAX_BINARY_FRAME - LinkProtocol.BINARY_HEADER_BYTES) { 7 }
        val out = ByteArrayOutputStream()
        LinkFrameCodec.writeBinaryFrame(out, id1, 5L, maxData)
        val decoded = LinkFrameCodec.readFrame(ByteArrayInputStream(out.toByteArray())) as LinkFrame.Binary
        assertEquals(5L, decoded.offset)
        assertArrayEquals(maxData, decoded.data)
    }
}
