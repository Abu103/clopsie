package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkScoringTest {
    private val adbFast = TransportCandidate(LinkTransportKind.ADB, true, 8.0, 120.0, 0)
    private val lanFast = TransportCandidate(LinkTransportKind.LAN, true, 25.0, 450.0, 0)

    @Test
    fun constantsMatchContract() {
        assertEquals(1, LinkProtocol.VERSION)
        assertEquals(47923, LinkProtocol.DEFAULT_PORT)
        assertEquals("_clopsie-link._tcp", LinkProtocol.MDNS_SERVICE)
        assertEquals(0x4A, LinkProtocol.FRAME_JSON)
        assertEquals(0x42, LinkProtocol.FRAME_BINARY)
        assertEquals(44, LinkProtocol.BINARY_HEADER_BYTES)
        assertEquals(1024 * 1024, LinkProtocol.MAX_CONTROL_FRAME)
        assertEquals(1024 * 1024, LinkProtocol.MAX_BINARY_FRAME)
        assertEquals(256 * 1024, LinkProtocol.DEFAULT_CHUNK_SIZE)
    }

    @Test
    fun prefersLowerLatencyForSmallPayloads() {
        assertEquals(LinkTransportKind.ADB, LinkScoring.chooseTransport(listOf(lanFast, adbFast), 512)?.kind)
    }

    @Test
    fun prefersHigherThroughputForLargePayloads() {
        assertEquals(LinkTransportKind.LAN, LinkScoring.chooseTransport(listOf(adbFast, lanFast), 64L * 1024 * 1024)?.kind)
    }

    @Test
    fun penalizesRecentFailures() {
        val flaky = adbFast.copy(recentFailures = 3)
        assertEquals(LinkTransportKind.LAN, LinkScoring.chooseTransport(listOf(flaky, lanFast), 64L * 1024 * 1024)?.kind)
        assertEquals(Double.NEGATIVE_INFINITY, LinkScoring.scoreCandidate(TransportCandidate(LinkTransportKind.ADB, false), 100), 0.0)
    }

    @Test
    fun returnsNullWhenNothingAvailableOrForcedMissing() {
        val down = listOf(
            TransportCandidate(LinkTransportKind.ADB, false),
            TransportCandidate(LinkTransportKind.LAN, false),
        )
        assertNull(LinkScoring.chooseTransport(down, 100))
        assertNull(LinkScoring.chooseTransport(listOf(adbFast), 100, LinkPreference.LAN))
    }

    @Test
    fun honorsPreferenceAndExplainsAutoChoice() {
        val forced = LinkScoring.chooseTransport(listOf(adbFast, lanFast), 512, LinkPreference.LAN)
        assertEquals(LinkTransportKind.LAN, forced?.kind)
        assertTrue(forced?.reason?.contains("forced") == true)
        val auto = LinkScoring.chooseTransport(listOf(adbFast, lanFast), 512)
        assertTrue(auto?.reason?.contains("adb best latency") == true)
    }

    @Test
    fun defaultsMatchSharedTypeScriptScoring() {
        val defaultCandidate = TransportCandidate(LinkTransportKind.ADB, true)
        assertEquals(100.0 / 6.0, LinkScoring.scoreCandidate(defaultCandidate, 10), 1e-9)
        assertEquals(50.0, LinkScoring.scoreCandidate(defaultCandidate, LinkProtocol.LARGE_PAYLOAD_BYTES), 1e-9)
        assertEquals(100.0 / 6.0 - 50.0, LinkScoring.scoreCandidate(defaultCandidate.copy(recentFailures = 1), 10), 1e-9)
    }
}
