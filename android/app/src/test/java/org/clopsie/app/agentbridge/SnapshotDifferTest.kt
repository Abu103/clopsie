package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SnapshotDifferTest {
    @Test
    fun theFirstSnapshotIsFull() {
        val differ = SnapshotDiffer()
        val message = differ.next(assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", parent = "n1")), 1, 1000)
        assertNotNull(message)
        val snapshot = message!!
        assertNull(snapshot.diff)
        assertEquals(2, snapshot.nodes.size)
        assertEquals(1L, differ.lastSeq)
    }

    @Test
    fun anIdenticalTreeEmitsNothingAndSpendsNoSequence() {
        val differ = SnapshotDiffer()
        val tree = assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", parent = "n1"))
        assertNotNull(differ.next(tree, 1, 1000))
        assertNull(differ.next(tree, 2, 1100))
        assertEquals(1L, differ.lastSeq)
    }

    @Test
    fun changedNodesAreUpsertedInADiff() {
        val differ = SnapshotDiffer()
        differ.next(assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", label = "Save")), 1, 1000)
        val diff = differ.next(
            assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", label = "Done")),
            2,
            1100,
        )
        assertNotNull(diff)
        val message = diff!!
        assertEquals(1L, message.diff!!.baseSeq)
        assertEquals(listOf("n2"), message.nodes.map { it.ref })
        assertTrue(message.diff!!.removed.isEmpty())
    }

    @Test
    fun removedRefsAreSortedByNumericSuffix() {
        val differ = SnapshotDiffer()
        differ.next(
            assignedSnapshot(
                wireNode("n1", role = "window"),
                wireNode("n2"),
                wireNode("n10"),
                wireNode("n3"),
            ),
            1,
            1000,
        )
        val diff = differ.next(assignedSnapshot(wireNode("n1", role = "window")), 2, 1100)
        assertEquals(listOf("n2", "n3", "n10"), diff!!.diff!!.removed)
    }

    @Test
    fun moreThanHalfUpsertsForcesAFullSnapshot() {
        val differ = SnapshotDiffer()
        differ.next(assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", label = "A")), 1, 1000)
        val message = differ.next(
            assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", label = "B")),
            2,
            1100,
        )
        // One upsert out of two nodes is exactly 50 percent, so this diff is allowed.
        assertNotNull(message)
        assertNotNull(message!!.diff)

        val second = differ.next(
            assignedSnapshot(wireNode("n1", role = "window", label = "changed"), wireNode("n2", label = "C")),
            3,
            1200,
        )
        assertNotNull(second)
        val full = second!!
        assertNull(full.diff)
        assertEquals(2, full.nodes.size)
    }

    @Test
    fun packageOrScreenChangesForceAFullSnapshot() {
        val differ = SnapshotDiffer()
        differ.next(assignedSnapshot(wireNode("n1", role = "window")), 1, 1000)
        assertNull(differ.next(assignedSnapshot(wireNode("n1", role = "window"), packageName = "com.other"), 2, 1100)!!.diff)
        assertNull(
            differ.next(
                assignedSnapshot(
                    wireNode("n1", role = "window"),
                    packageName = "com.other",
                    screen = BridgeScreen(720, 1600),
                ),
                3,
                1200,
            )!!.diff,
        )
    }

    @Test
    fun anOversizeDiffIsReplacedByAFullSnapshot() {
        val differ = SnapshotDiffer()
        differ.next(assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", text = "small")), 1, 1000)
        val message = differ.next(
            assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2", text = "x".repeat(300_000))),
            2,
            1100,
        )
        assertNull(message!!.diff)
        assertEquals(2, message!!.nodes.size)
    }

    @Test
    fun reorderingTheSameNodesForcesAFullSnapshot() {
        val differ = SnapshotDiffer()
        val first = wireNode("n1", role = "window")
        val second = wireNode("n2", parent = "n1")
        differ.next(assignedSnapshot(first, second), 1, 1000)
        // A diff cannot express reordering, so the differ falls back to a full snapshot.
        val message = differ.next(assignedSnapshot(second, first), 2, 1100)
        assertNull(message!!.diff)
    }

    @Test
    fun truncationIsCarriedButOnlyEncodedWhenNegotiated() {
        val differ = SnapshotDiffer()
        differ.next(assignedSnapshot(wireNode("n1", role = "window")), 1, 1000)
        val message = differ.next(
            assignedSnapshot(wireNode("n1", role = "window"), wireNode("n2"), truncated = true),
            2,
            1100,
        )
        assertTrue(message!!.truncated)
        val built = message!!
        assertFalse(BridgeMessageEncoder.encode(built, emptySet()).fields.containsKey("truncated"))
        assertTrue(
            BridgeMessageEncoder.encode(built, setOf("snapshot-truncated")).fields.containsKey("truncated"),
        )
    }

    @Test
    fun resetEmitsAFullSnapshotAgain() {
        val differ = SnapshotDiffer()
        differ.next(assignedSnapshot(wireNode("n1", role = "window")), 1, 1000)
        differ.reset()
        assertNull(differ.next(assignedSnapshot(wireNode("n1", role = "window")), 2, 1100)!!.diff)
    }

    @Test
    fun coalescerWaitsForTheQuietWindow() {
        val coalescer = SnapshotCoalescer()
        assertFalse(coalescer.shouldBuild(0))
        coalescer.markDirty(1_000)
        assertFalse(coalescer.shouldBuild(1_099))
        assertTrue(coalescer.shouldBuild(1_100))
        coalescer.onBuilt(1_100)
        coalescer.markDirty(1_150)
        // 100 ms quiet, but only 150 ms since the last build.
        assertFalse(coalescer.shouldBuild(1_250))
        assertTrue(coalescer.shouldBuild(1_300))
    }

    @Test
    fun coalescerForcesABuildAtMaxWait() {
        val coalescer = SnapshotCoalescer(coalesceWindowMs = 100, maxWaitMs = 250, minBuildIntervalMs = 1_000)
        coalescer.markDirty(0)
        coalescer.markDirty(150)
        assertFalse(coalescer.shouldBuild(249))
        assertTrue(coalescer.shouldBuild(250))
    }

    @Test
    fun coalescerKeepsPendingWhileTheQueueIsFull() {
        val coalescer = SnapshotCoalescer()
        coalescer.markDirty(0)
        assertFalse(coalescer.shouldBuild(100, queueHasRoom = false))
        assertTrue(coalescer.hasPending)
        assertTrue(coalescer.shouldBuild(100, queueHasRoom = true))
    }

    @Test
    fun builderAllocatorAndDifferCompose() {
        val allocator = RefAllocator()
        val differ = SnapshotDiffer()
        val screen = BridgeScreen(1080, 2400)

        fun frame(root: RawNode, seq: Long): SnapshotMessage? {
            val tree = SnapshotBuilder.build(listOf(rawWindow(root = root)), screen)
            val assigned = allocator.assign(tree)
            val message = differ.next(assigned, seq, seq * 100)
            if (message != null) allocator.commit(assigned, seq)
            return message
        }

        val save = rawNode(className = "android.widget.Button", text = "Save")
        val first = frame(rawNode(children = listOf(save)), 1)
        assertNotNull(first)
        val firstSnapshot = first!!
        assertNull(firstSnapshot.diff)
        assertEquals(listOf("n1", "n2"), firstSnapshot.nodes.map { it.ref })

        assertNull(frame(rawNode(children = listOf(save)), 2))

        val changed = frame(rawNode(children = listOf(save.copy(text = "Done"))), 3)
        assertNotNull(changed)
        val changedSnapshot = changed!!
        assertEquals(1L, changedSnapshot.diff!!.baseSeq)
        assertEquals(listOf("n2"), changedSnapshot.nodes.map { it.ref })
    }
}
