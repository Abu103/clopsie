package org.clopsie.app.link

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkSasConfirmationTest {
    private fun awaitPending(events: List<PendingSasConfirmation?>): PendingSasConfirmation {
        val deadline = System.currentTimeMillis() + 5_000
        while (System.currentTimeMillis() < deadline) {
            val last = synchronized(events) { events.lastOrNull { it != null } }
            if (last != null) return last
            Thread.sleep(10)
        }
        throw AssertionError("The broker never published a pending confirmation.")
    }

    @Test
    fun resolveUnblocksConfirmWithItsAnswerAndClearsThePublication() {
        for (answer in listOf(true, false)) {
            val events = CopyOnWriteArrayList<PendingSasConfirmation?>()
            val broker = SasConfirmationBroker(onPending = { synchronized(events) { events.add(it) } })
            val result = AtomicReference<Boolean?>(null)
            val worker = thread { result.set(broker.confirm("PC", "f".repeat(64), "123456", "client")) }
            val pending = awaitPending(events)
            assertEquals("123456", pending.sas)
            assertEquals("PC", pending.peerName)
            assertEquals("client", pending.role)
            assertTrue(pending.expiresAtMs > System.currentTimeMillis())

            assertTrue(broker.resolve(pending.id, answer))
            worker.join(5_000)
            assertEquals(answer, result.get())
            assertNull(synchronized(events) { events.last() })
            // A stale resolve changes nothing.
            assertFalse(broker.resolve(pending.id, !answer))
        }
    }

    @Test
    fun timeoutReturnsFalseAndClearsThePublication() {
        val events = CopyOnWriteArrayList<PendingSasConfirmation?>()
        val broker = SasConfirmationBroker(
            onPending = { synchronized(events) { events.add(it) } },
            timeoutMs = 50L,
        )
        assertFalse(broker.confirm("PC", "f".repeat(64), "123456", "client"))
        assertNull(synchronized(events) { events.last() })
        assertTrue(synchronized(events) { events.any { it != null } })
    }

    @Test
    fun secondConcurrentConfirmIsRefusedImmediately() {
        val events = CopyOnWriteArrayList<PendingSasConfirmation?>()
        val broker = SasConfirmationBroker(onPending = { synchronized(events) { events.add(it) } })
        val result = AtomicReference<Boolean?>(null)
        val worker = thread { result.set(broker.confirm("PC", "a".repeat(64), "123456", "host")) }
        val pending = awaitPending(events)
        val startedAt = System.currentTimeMillis()
        assertFalse(broker.confirm("Other", "b".repeat(64), "654321", "client"))
        assertTrue(System.currentTimeMillis() - startedAt < 2_000)
        assertTrue(broker.resolve(pending.id, true))
        worker.join(5_000)
        assertEquals(true, result.get())
    }

    @Test
    fun cancelAllUnblocksWithFalse() {
        val events = CopyOnWriteArrayList<PendingSasConfirmation?>()
        val broker = SasConfirmationBroker(onPending = { synchronized(events) { events.add(it) } })
        val result = AtomicReference<Boolean?>(null)
        val worker = thread { result.set(broker.confirm("PC", "a".repeat(64), "123456", "host")) }
        awaitPending(events)
        broker.cancelAll()
        worker.join(5_000)
        assertEquals(false, result.get())
        assertNull(synchronized(events) { events.last() })
        // Nothing left to cancel or resolve.
        broker.cancelAll()
        assertFalse(broker.resolve(1L, true))
    }

    @Test
    fun idsAreNeverReused() {
        val events = CopyOnWriteArrayList<PendingSasConfirmation?>()
        val broker = SasConfirmationBroker(onPending = { synchronized(events) { events.add(it) } })
        val result = AtomicReference<Boolean?>(null)
        val worker = thread { result.set(broker.confirm("PC", "a".repeat(64), "111111", "client")) }
        val first = awaitPending(events)
        assertTrue(broker.resolve(first.id, true))
        worker.join(5_000)
        assertEquals(true, result.get())

        val second = AtomicReference<Boolean?>(null)
        val worker2 = thread { second.set(broker.confirm("PC", "a".repeat(64), "222222", "client")) }
        val deadline = System.currentTimeMillis() + 5_000
        var next: PendingSasConfirmation? = null
        while (System.currentTimeMillis() < deadline && next == null) {
            next = synchronized(events) { events.filterNotNull().lastOrNull { it.sas == "222222" } }
            Thread.sleep(10)
        }
        assertNotNull(next)
        assertNotEquals(first.id, next!!.id)
        assertTrue(broker.resolve(next.id, false))
        worker2.join(5_000)
        assertEquals(false, second.get())
    }
}
