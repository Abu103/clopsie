package org.clopsie.app.bridge

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.clopsie.app.core.Json
import org.clopsie.app.core.asLong
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.obj
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString

class BridgeProtocolTest {
    @Test
    fun jsonFrameRoundTripAndRejectsOversized() {
        val out = ByteArrayOutputStream()
        BridgeFraming.writeJson(out, buildJson { put("type", "hello"); put("n", 1) })
        val frame = BridgeFraming.readFrame(ByteArrayInputStream(out.toByteArray()))
        assertNotNull(frame)
        assertEquals(BridgeFraming.KIND_JSON, frame!!.kind)
        val decoded = BridgeFraming.decodeJsonObject(frame.payload)
        assertEquals("hello", decoded.optString("type"))
        assertEquals(1L, decoded.fields["n"]?.let { (it as org.clopsie.app.core.JsonValue.Num).asLong() })

        val oversized = ByteArrayOutputStream()
        oversized.write(BridgeFraming.KIND_JSON)
        oversized.write(byteArrayOf(0, 0, 1, 0)) // 256 bytes
        oversized.write(ByteArray(256))
        assertThrows(BridgeProtocolException::class.java) {
            BridgeFraming.readFrame(ByteArrayInputStream(oversized.toByteArray()), maxJsonBytes = 64)
        }
    }

    @Test
    fun unknownKindAndInvalidUtf8AreProtocolErrors() {
        val badKind = byteArrayOf(0x5A, 0, 0, 0, 0)
        assertThrows(BridgeProtocolException::class.java) {
            BridgeFraming.readFrame(ByteArrayInputStream(badKind))
        }
        val invalid = byteArrayOf(BridgeFraming.KIND_JSON.toByte(), 0, 0, 0, 2, 0xFF.toByte(), 0xFE.toByte())
        val frame = BridgeFraming.readFrame(ByteArrayInputStream(invalid))
        assertNotNull(frame)
        assertThrows(BridgeProtocolException::class.java) {
            BridgeFraming.decodeJsonObject(frame!!.payload)
        }
    }

    @Test
    fun eofReturnsNullAndPartialFrameThrows() {
        assertNull(BridgeFraming.readFrame(ByteArrayInputStream(ByteArray(0))))
        val partial = byteArrayOf(BridgeFraming.KIND_JSON.toByte(), 0, 0, 0, 10, 1, 2)
        assertThrows(java.io.IOException::class.java) {
            BridgeFraming.readFrame(ByteArrayInputStream(partial))
        }
    }

    @Test
    fun binaryChunkRoundTrip() {
        val transferId = BridgeAuth.newTransferId()
        assertTrue(BridgeFraming.isValidTransferId(transferId))
        val out = ByteArrayOutputStream()
        val data = "backup-bytes".toByteArray()
        BridgeFraming.writeBinaryChunk(out, transferId, 4096L, data)
        val frame = BridgeFraming.readFrame(ByteArrayInputStream(out.toByteArray()))!!
        val chunk = BridgeFraming.decodeBinaryChunk(frame)
        assertEquals(transferId, chunk.transferId)
        assertEquals(4096L, chunk.offset)
        assertArrayEquals(data, chunk.data)
        assertFalse(BridgeFraming.isValidTransferId("not-a-uuid"))
    }

    @Test
    fun mutualHmacIsDomainSeparatedAndConstantTimeVerified() {
        val secret = ByteArray(32) { it.toByte() }
        val sessionId = "s-abc"
        val nonceB = BridgeAuth.newNonce()
        val nonceC = BridgeAuth.newNonce()
        val macC = BridgeAuth.clientMac(secret, sessionId, nonceB, nonceC)
        val macB = BridgeAuth.brokerMac(secret, sessionId, nonceB, nonceC)
        assertTrue(macC != macB)
        assertTrue(BridgeAuth.verifyClientMac(secret, sessionId, nonceB, nonceC, macC))
        assertTrue(BridgeAuth.verifyBrokerMac(secret, sessionId, nonceB, nonceC, macB))
        assertFalse(BridgeAuth.verifyClientMac(secret, sessionId, nonceB, nonceC, macB))
        assertFalse(BridgeAuth.verifyClientMac(secret, sessionId, nonceB, nonceC, macC + "x"))
        assertFalse(BridgeAuth.verifyClientMac(ByteArray(32), sessionId, nonceB, nonceC, macC))
        assertFalse(BridgeAuth.verifyClientMac(secret, "s-other", nonceB, nonceC, macC))
        assertFalse(BridgeAuth.verifyClientMac(secret, sessionId, nonceB, nonceC + "A", macC))
        assertTrue(BridgeAuth.clientMacInput(sessionId, nonceB, nonceC).toString(Charsets.UTF_8)
            .startsWith("clopsie-auth-v1|client|s-abc|"))
        assertTrue(BridgeAuth.brokerMacInput(sessionId, nonceB, nonceC).toString(Charsets.UTF_8)
            .startsWith("clopsie-auth-v1|broker|s-abc|"))
    }

    @Test
    fun socketNameIs128BitRandomHex() {
        val a = BridgeAuth.newSocketName()
        val b = BridgeAuth.newSocketName()
        assertTrue(BridgeAuth.isValidSocketName(a))
        assertTrue(BridgeAuth.isValidSocketName(b))
        assertTrue(a != b)
        assertFalse(BridgeAuth.isValidSocketName("clopsie-su-bridge-v1-xyz"))
        assertFalse(BridgeAuth.isValidSocketName("other-" + "0".repeat(32)))
    }

    @Test
    fun launchPayloadRoundTripsAndRejectsExpiredOrNonPrimary() {
        val secret = BridgeAuth.newSecret()
        val payload = LaunchPayload(
            protocol = 1,
            socketName = BridgeAuth.newSocketName(),
            secret = secret,
            allowUid = 10234,
            userId = 0,
            expiresAtMs = 10_000L,
        )
        val line = payload.toJsonLine()
        assertFalse(line.contains("password"))
        val parsed = LaunchPayload.parse(line, nowMs = 9_000L)
        assertEquals(payload.socketName, parsed.socketName)
        assertArrayEquals(secret, parsed.secret)
        assertEquals(10234, parsed.allowUid)
        assertThrows(BridgeProtocolException::class.java) {
            LaunchPayload.parse(line, nowMs = 10_001L)
        }
        val nonPrimary = LaunchPayload(1, payload.socketName, secret, 10234, 10, 10_000L)
        assertThrows(BridgeProtocolException::class.java) {
            LaunchPayload.parse(nonPrimary.toJsonLine(), nowMs = 1_000L)
        }
        val shortSecret = LaunchPayload(1, payload.socketName, ByteArray(16), 10234, 0, 10_000L)
        assertThrows(BridgeProtocolException::class.java) {
            LaunchPayload.parse(shortSecret.toJsonLine(), nowMs = 1_000L)
        }
    }

    @Test
    fun launchPayloadReadLineBoundsInput() {
        val input = ByteArrayInputStream("{\"v\":1}\nrest".toByteArray())
        assertEquals("{\"v\":1}", LaunchPayload.readLine(input))
        assertEquals('r'.code, input.read())
        assertThrows(BridgeProtocolException::class.java) {
            LaunchPayload.readLine(ByteArrayInputStream("a".repeat(100).toByteArray()), maxBytes = 10)
        }
    }

    @Test
    fun canonicalJsonSortsKeys() {
        val a = buildJson { put("b", 1); put("a", 2) }
        val b = buildJson { put("a", 2); put("b", 1) }
        assertEquals(CanonicalJson.canonical(a), CanonicalJson.canonical(b))
        assertEquals(CanonicalJson.sha256(a), CanonicalJson.sha256(b))
    }
}
