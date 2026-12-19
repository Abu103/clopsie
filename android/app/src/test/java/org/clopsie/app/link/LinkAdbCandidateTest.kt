package org.clopsie.app.link

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.UUID

class LinkAdbCandidateTest {
    @get:Rule
    val temp = TemporaryFolder()

    private val client by lazy {
        val identity = LocalLinkIdentity(
            UUID.randomUUID().toString(),
            "Test phone",
            LinkCrypto.generateIdentity("Clopsie Test phone"),
        )
        LinkClient(identity, LinkPeerStore(File(temp.newFolder("candidates"), "peers.json")))
    }

    private fun peer(host: String = "192.168.1.50", port: Int = 47923): PairedPeer = PairedPeer(
        id = "peer-1",
        name = "PC",
        platform = "windows",
        version = "0.1.0",
        fingerprint = "a".repeat(64),
        host = host,
        port = port,
    )

    private fun TransportEndpoint.label(): String = "${kind.id}://$host:$port"

    @Test
    fun autoPrefersReverseCandidateOnDefaultPort() {
        val endpoints = client.endpointsFor(peer()).map { it.label() }
        assertEquals(listOf("adb://127.0.0.1:47925", "lan://192.168.1.50:47923"), endpoints)
    }

    @Test
    fun adbPreferenceYieldsOnlyTheReverseCandidate() {
        val endpoints = client.endpointsFor(peer(), LinkPreference.ADB).map { it.label() }
        assertEquals(listOf("adb://127.0.0.1:47925"), endpoints)
    }

    @Test
    fun customReversePortIsHonored() {
        val endpoints = client.endpointsFor(peer(), LinkPreference.AUTO, adbReversePort = 48000)
            .map { it.label() }
        assertEquals(listOf("adb://127.0.0.1:48000", "lan://192.168.1.50:47923"), endpoints)
    }

    @Test
    fun reservedOrInvalidConfiguredPortYieldsNoAdbCandidate() {
        for (port in listOf(LinkProtocol.DEFAULT_PORT, LinkProtocol.BRIDGE_RESERVED_PORT, 0, 65536)) {
            val auto = client.endpointsFor(peer(), LinkPreference.AUTO, adbReversePort = port)
            assertTrue("port $port must not probe ADB", auto.none { it.kind == LinkTransportKind.ADB })
            assertEquals("port $port keeps the LAN candidate", 1, auto.size)
            assertTrue(
                "port $port yields no forced ADB candidate",
                client.endpointsFor(peer(), LinkPreference.ADB, adbReversePort = port).isEmpty(),
            )
        }
    }

    @Test
    fun lanAtTheSameHostAndPortIsDeduplicated() {
        val endpoints = client.endpointsFor(peer(host = "127.0.0.1", port = LinkProtocol.ADB_REVERSE_PORT))
        assertEquals(1, endpoints.size)
        assertEquals(LinkTransportKind.ADB, endpoints.single().kind)
    }

    @Test
    fun extraEndpointAtTheSameHostAndPortIsDeduplicated() {
        val extra = TransportEndpoint(LinkTransportKind.LAN, "127.0.0.1", LinkProtocol.ADB_REVERSE_PORT)
        val endpoints = client.endpointsFor(peer(), LinkPreference.AUTO, listOf(extra))
        assertEquals(2, endpoints.size)
        assertEquals(LinkTransportKind.ADB, endpoints.first().kind)
    }

    @Test
    fun reversePortProblemAcceptsUsablePorts() {
        assertNull(LinkProtocol.reversePortProblem(LinkProtocol.ADB_REVERSE_PORT))
        assertNull(LinkProtocol.reversePortProblem(1024))
        assertNull(LinkProtocol.reversePortProblem(65535))
    }

    @Test
    fun reversePortProblemRejectsReservedAndOutOfRangePorts() {
        val ownListener = LinkProtocol.reversePortProblem(LinkProtocol.DEFAULT_PORT)
        assertTrue(ownListener?.contains("own Link listener") == true)
        assertTrue(ownListener?.contains("47925") == true)

        val bridge = LinkProtocol.reversePortProblem(LinkProtocol.BRIDGE_RESERVED_PORT)
        assertTrue(bridge?.contains("Agent Bridge") == true)
        assertTrue(bridge?.contains("--reverse-port") == true)

        assertTrue(LinkProtocol.reversePortProblem(0)?.contains("between 1 and 65535") == true)
        assertTrue(LinkProtocol.reversePortProblem(65536)?.contains("between 1 and 65535") == true)
    }

    private class FakeStorage(var value: Int = LinkProtocol.ADB_REVERSE_PORT) : ReversePortStorage {
        var writes = 0

        override fun read(): Int = value

        override fun write(port: Int) {
            value = port
            writes += 1
        }
    }

    private fun store(storage: FakeStorage): LinkReversePortStore =
        LinkReversePortStore(storage, CoroutineScope(Dispatchers.Unconfined))

    @Test
    fun storeDefaultsTo47925() {
        val store = store(FakeStorage())
        assertEquals(LinkProtocol.ADB_REVERSE_PORT, store.reversePort.value)
    }

    @Test
    fun storeLoadsPersistedValue() {
        val store = store(FakeStorage(value = 48000))
        assertEquals(48000, store.reversePort.value)
    }

    @Test
    fun storeSaveRoundTripsAcrossInstances() {
        val storage = FakeStorage()
        val first = store(storage)
        first.save(47930)
        assertEquals(47930, storage.value)
        assertEquals(47930, first.reversePort.value)
        val second = store(storage)
        assertEquals(47930, second.reversePort.value)
    }

    @Test
    fun storeIgnoresInvalidSaveAndKeepsStoredValue() {
        val storage = FakeStorage(value = 48000)
        val store = store(storage)
        store.save(LinkProtocol.DEFAULT_PORT)
        store.save(LinkProtocol.BRIDGE_RESERVED_PORT)
        store.save(0)
        store.save(65536)
        assertEquals(48000, storage.value)
        assertEquals(48000, store.reversePort.value)
        assertEquals(0, storage.writes)
    }
}