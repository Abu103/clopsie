package org.clopsie.app.link

import org.clopsie.app.core.arr
import org.clopsie.app.core.obj
import org.clopsie.app.core.requireString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.math.BigInteger

class Spake2Test {
    @Test
    fun matchesSharedRfc9382Vector() {
        val fixture = ConformanceFixtures.loadObject("spake2.json")
        assertEquals(SPAKE2_CIPHERSUITE, fixture.requireString("ciphersuite"))
        assertEquals(SPAKE2_M_HEX, fixture.requireString("mHex"))
        assertEquals(SPAKE2_N_HEX, fixture.requireString("nHex"))
        assertEquals("642669", LinkSpake2.deriveSas(hexToBytes(fixture.fields["vectors"]!!.arr("vectors").items.first().obj("vector").requireString("Ke"))))
        val vector = fixture.fields["vectors"]!!.arr("vectors").items.first().obj("vector")
        val w = BigInteger(vector.requireString("w"), 16)
        val x = BigInteger(vector.requireString("x"), 16)
        val y = BigInteger(vector.requireString("y"), 16)
        val a = vector.requireString("a")
        val b = vector.requireString("b")
        val alice = Spake2Session(
            role = "A",
            identityA = a,
            identityB = b,
            passwordScalar = w,
            ephemeralScalar = x,
        )
        val bob = Spake2Session(
            role = "B",
            identityA = a,
            identityB = b,
            passwordScalar = w,
            ephemeralScalar = y,
        )
        assertEquals(vector.requireString("pA"), alice.messageHex)
        assertEquals(vector.requireString("pB"), bob.messageHex)
        val aliceResult = alice.finish(vector.requireString("pB"))
        val bobResult = bob.finish(vector.requireString("pA"))

        for (result in listOf(aliceResult, bobResult)) {
            assertEquals(vector.requireString("pA"), result.pAHex)
            assertEquals(vector.requireString("pB"), result.pBHex)
            assertEquals(vector.requireString("K"), result.kHex)
            assertEquals(vector.requireString("TT"), result.transcriptHex)
            assertEquals(vector.requireString("hashTT"), result.hashTranscriptHex)
            assertEquals(vector.requireString("Ke"), result.keHex)
            assertEquals(vector.requireString("Ka"), result.kaHex)
            assertEquals(vector.requireString("KcA"), result.kcAHex)
            assertEquals(vector.requireString("KcB"), result.kcBHex)
            assertEquals(vector.requireString("confirmA"), result.confirmAHex)
            assertEquals(vector.requireString("confirmB"), result.confirmBHex)
            assertTrue(LinkSpake2.isValidSas(result.sas))
            assertEquals(aliceResult.sas, bobResult.sas)
        }
        assertTrue(alice.verifyPeerConfirmation(bobResult.confirmBHex))
        assertTrue(bob.verifyPeerConfirmation(aliceResult.confirmAHex))
        assertTrue(alice.verifyConfirmation("B", bobResult.confirmBHex))
        assertFalse(alice.verifyConfirmation("A", bobResult.confirmBHex))
    }

    @Test
    fun derivesPasswordScalarFromCodeAndDomain() {
        val first = LinkSpake2.derivePasswordScalar("123456")
        val second = LinkSpake2.derivePasswordScalar("123456")
        assertTrue(first > BigInteger.ZERO)
        assertTrue(first < P256.ORDER)
        assertEquals(first, second)
        assertNotEquals(first, LinkSpake2.derivePasswordScalar("123457"))
        assertThrows(PairingException::class.java) { LinkSpake2.derivePasswordScalar("") }
    }

    @Test
    fun matchingPasswordsDeriveSameKeysMacsAndSas() {
        val aad = "ctx".toByteArray(Charsets.UTF_8)
        val alice = Spake2Session(
            role = "A",
            password = "123456",
            identityA = "client-device",
            identityB = "host-device",
            aad = aad,
            ephemeralScalar = BigInteger.valueOf(7),
        )
        val bob = Spake2Session(
            role = "B",
            password = "123456",
            identityA = "client-device",
            identityB = "host-device",
            aad = aad,
            ephemeralScalar = BigInteger.valueOf(9),
        )
        val aliceResult = alice.finish(bob.messageHex)
        val bobResult = bob.finish(alice.messageHex)
        assertEquals(aliceResult.keHex, bobResult.keHex)
        assertEquals(aliceResult.sas, bobResult.sas)
        assertTrue(alice.verifyPeerConfirmation(bobResult.confirmBHex))
        assertTrue(bob.verifyPeerConfirmation(aliceResult.confirmAHex))
        alice.requireSas(bobResult.sas)
        assertEquals("123456".length, aliceResult.sas.length)
    }

    @Test
    fun wrongPasswordFailsConfirmationAndSas() {
        val alice = Spake2Session(
            role = "A",
            password = "123456",
            identityA = "a",
            identityB = "b",
        )
        val bob = Spake2Session(
            role = "B",
            password = "654321",
            identityA = "a",
            identityB = "b",
        )
        val aliceResult = alice.finish(bob.messageHex)
        val bobResult = bob.finish(alice.messageHex)
        assertNotEquals(aliceResult.keHex, bobResult.keHex)
        assertNotEquals(aliceResult.sas, bobResult.sas)
        assertFalse(alice.verifyPeerConfirmation(bobResult.confirmBHex))
        assertFalse(bob.verifyPeerConfirmation(aliceResult.confirmAHex))
        val wrongSas = if (bobResult.sas == "000000") "000001" else "000000"
        assertThrows(PairingException::class.java) { alice.requireSas(wrongSas) }
    }

    @Test
    fun aadBindsConfirmationKeysWithoutChangingSharedKey() {
        fun exchange(aad: String): Spake2KeyResult {
            val alice = Spake2Session(
                role = "A",
                password = "123456",
                identityA = "a",
                identityB = "b",
                aad = aad.toByteArray(Charsets.UTF_8),
                ephemeralScalar = BigInteger.valueOf(7),
            )
            val bob = Spake2Session(
                role = "B",
                password = "123456",
                identityA = "a",
                identityB = "b",
                aad = aad.toByteArray(Charsets.UTF_8),
                ephemeralScalar = BigInteger.valueOf(9),
            )
            alice.finish(bob.messageHex)
            return bob.finish(alice.messageHex)
        }
        val one = exchange("ctx-one")
        val two = exchange("ctx-two")
        assertEquals(one.keHex, two.keHex)
        assertNotEquals(one.kcAHex, two.kcAHex)
        assertNotEquals(one.confirmAHex, two.confirmAHex)
    }

    @Test
    fun rejectsMalformedGroupElementsAndReusedSession() {
        val session = Spake2Session(role = "A", password = "123456", identityA = "a", identityB = "b")
        assertThrows(PairingException::class.java) { session.finish("00") }
        assertThrows(PairingException::class.java) { session.finish("04" + "00".repeat(64)) }
        assertThrows(PairingException::class.java) { session.finish("04" + "ff".repeat(64)) }
        val bob = Spake2Session(role = "B", password = "123456", identityA = "a", identityB = "b")
        session.finish(bob.messageHex)
        assertThrows(PairingException::class.java) { session.finish(bob.messageHex) }
    }

    @Test
    fun pairingAadMatchesSharedFormat() {
        val clientFp = "AA:".repeat(32)
        val hostFp = "bb".repeat(32)
        assertEquals(
            "clopsie-link/spake2/pairing/v1\u0000${"aa".repeat(32)}\u0000${"bb".repeat(32)}",
            LinkSpake2.pairingAad(clientFp, hostFp),
        )
    }
}
