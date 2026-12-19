package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.util.Base64

class PairingQrTest {
    private val fingerprint = "ab".repeat(32)
    private val secret = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { it.toByte() })

    @Test
    fun parsesUriAndJsonPayloadsAndRoundTripsEncode() {
        val uri = "clopsie://pair/v1?host=192.168.1.20&port=47923&fp=$fingerprint&secret=$secret"
        val parsed = PairingQr.parse(uri)
        assertEquals(1, parsed.version)
        assertEquals("192.168.1.20", parsed.host)
        assertEquals(47923, parsed.port)
        assertEquals(fingerprint, parsed.fingerprint)
        assertEquals(secret, parsed.secret)
        assertNull(parsed.name)

        val encoded = PairingQr.encode(
            parsed.copy(
                name = "Pixel 10",
                id = "11111111-1111-4111-8111-111111111111",
                transport = "lan",
            ),
        )
        val reparsed = PairingQr.parse(encoded)
        assertEquals("Pixel 10", reparsed.name)
        assertEquals("11111111-1111-4111-8111-111111111111", reparsed.id)
        assertEquals("lan", reparsed.transport)

        val json = """{"host":"10.0.0.2","port":47924,"fp":"$fingerprint","secret":"$secret"}"""
        val fromJson = PairingQr.parse(json)
        assertEquals("10.0.0.2", fromJson.host)
        assertEquals(47924, fromJson.port)
        assertEquals(fingerprint, fromJson.fingerprint)
        assertEquals(secret, fromJson.secret)
    }

    @Test
    fun rejectsBadSchemeFingerprintSecretPortAndVersion() {
        assertThrows(PairingQrException::class.java) { PairingQr.parse("https://pair/v1?host=h") }
        assertThrows(PairingQrException::class.java) {
            PairingQr.parse("clopsie://pair/v1?host=h&port=47923&fp=zz&secret=$secret")
        }
        assertThrows(PairingQrException::class.java) {
            PairingQr.parse("clopsie://pair/v1?host=h&port=47923&fp=$fingerprint&secret=short")
        }
        assertThrows(PairingQrException::class.java) {
            PairingQr.parse("clopsie://pair/v1?port=47923&fp=$fingerprint&secret=$secret")
        }
        assertThrows(PairingQrException::class.java) {
            PairingQr.parse("clopsie://pair/v1?host=h&port=70000&fp=$fingerprint&secret=$secret")
        }
        assertThrows(PairingQrException::class.java) {
            PairingQr.parse("clopsie://pair/v1?host=h&port=47923&fp=$fingerprint&secret=$secret&v=9")
        }
    }
}
