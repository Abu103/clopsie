package org.clopsie.app.core

import java.util.AbstractSet
import org.junit.Assert.assertEquals
import org.junit.Test

class ConcurrentSnapshotsTest {

    /**
     * Mimics a ConcurrentHashMap key set whose last element is removed right
     * after `size` is read: Kotlin's single-element `toList()` fast path then
     * calls `iterator().next()` on the emptied set.
     */
    private class RemovedAfterSizeSet(private val element: String) : AbstractSet<String>() {
        private var removed = false

        override val size: Int
            get() {
                if (removed) return 0
                removed = true
                return 1
            }

        override fun iterator(): MutableIterator<String> =
            if (removed) {
                emptyList<String>().toMutableList().iterator()
            } else {
                mutableListOf(element).iterator()
            }

        override fun contains(element: String): Boolean = !removed && element == this.element
    }

    @Test
    fun snapshotOfAConcurrentlyEmptiedSetIsEmptyInsteadOfThrowing() {
        val set = RemovedAfterSizeSet("session")
        assertEquals(emptyList<String>(), set.concurrentSnapshot())
    }

    @Test
    fun snapshotKeepsEveryElement() {
        assertEquals(listOf("a", "b"), linkedSetOf("a", "b").concurrentSnapshot())
    }

    @Test
    fun snapshotSetOfAConcurrentlyEmptiedSetIsEmptyInsteadOfThrowing() {
        val set = RemovedAfterSizeSet("offer")
        assertEquals(emptySet<String>(), set.concurrentSnapshotSet())
    }

    @Test
    fun snapshotSetKeepsEveryElement() {
        assertEquals(linkedSetOf("a", "b"), linkedSetOf("a", "b").concurrentSnapshotSet())
    }
}
