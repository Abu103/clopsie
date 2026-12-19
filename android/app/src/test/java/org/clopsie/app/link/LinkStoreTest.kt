package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class LinkStoreTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun peer(id: String, fingerprint: String): PairedPeer = PairedPeer(
        id = id,
        name = "Peer $id",
        platform = "windows",
        version = "0.1.0",
        fingerprint = fingerprint,
        host = "127.0.0.1",
        port = 47923,
        pairedAtMs = 1L,
        lastTransport = "lan",
    )

    @Test
    fun peerStoreRecoversFromBackupAfterTornWrite() {
        val file = File(temp.newFolder("link-store"), "peers.json")
        val store = LinkPeerStore(file)
        store.ensureLoadedBlocking()
        store.upsert(peer("peer-1", "a".repeat(64)))
        store.upsert(peer("peer-2", "b".repeat(64)))
        assertNotNull(store.findById("peer-2"))
        val backup = File(file.parentFile, "peers.json.bak")
        assertTrue(backup.isFile)
        file.writeText("[ torn")
        val recovered = LinkPeerStore(file)
        recovered.ensureLoadedBlocking()
        assertEquals(1, recovered.peers.value.size)
        assertEquals("peer-1", recovered.peers.value.single().id)
        val repaired = LinkPeerStore(file)
        repaired.ensureLoadedBlocking()
        assertEquals("peer-1", repaired.peers.value.single().id)
    }
}
