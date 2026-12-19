package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class RefAllocatorTest {
    @Test
    fun refsAreStableByPathWithinTheSameTreeShape() {
        val allocator = RefAllocator()
        val first = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0),
                snapshotNode(parentIndex = 0),
            ),
        )
        assertEquals(listOf("n1", "n2", "n3"), first.nodes.map { it.node.ref })
        allocator.commit(first, 1)

        val second = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0),
                snapshotNode(parentIndex = 0),
            ),
        )
        assertEquals(listOf("n1", "n2", "n3"), second.nodes.map { it.node.ref })
    }

    @Test
    fun structuralKeyIsInheritedWhenASiblingIsInserted() {
        val allocator = RefAllocator()
        val button = BridgeBounds(10, 20, 110, 120)
        val first = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, role = "button", bounds = button),
            ),
        )
        assertEquals(listOf("n1", "n2"), first.nodes.map { it.node.ref })
        allocator.commit(first, 1)

        val second = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, role = "text", bounds = BridgeBounds(0, 0, 5, 5)),
                snapshotNode(parentIndex = 0, role = "button", bounds = button),
            ),
        )
        assertEquals(listOf("n1", "n3", "n2"), second.nodes.map { it.node.ref })
    }

    @Test
    fun structuralMatchPrefersEqualLabel() {
        val allocator = RefAllocator()
        val bounds = BridgeBounds(0, 0, 10, 10)
        val first = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, label = "A", bounds = bounds),
                snapshotNode(parentIndex = 0, label = "B", bounds = bounds),
            ),
        )
        assertEquals(listOf("n1", "n2", "n3"), first.nodes.map { it.node.ref })
        allocator.commit(first, 1)

        val second = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, role = "text", bounds = BridgeBounds(1, 1, 2, 2)),
                snapshotNode(parentIndex = 0, role = "text", bounds = BridgeBounds(3, 3, 4, 4)),
                snapshotNode(parentIndex = 0, label = "B", bounds = bounds),
            ),
        )
        assertEquals("n3", second.nodes.last().node.ref)
    }

    @Test
    fun aRemovedRefIsNeverReused() {
        val allocator = RefAllocator()
        val bounds = BridgeBounds(0, 0, 10, 10)
        val first = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, label = "A", bounds = bounds),
                snapshotNode(parentIndex = 0, label = "B", bounds = bounds),
            ),
        )
        allocator.commit(first, 1)

        val second = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, label = "A", bounds = bounds),
            ),
        )
        allocator.commit(second, 2)
        assertNull(allocator.index("n3"))

        val third = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0, label = "A", bounds = bounds),
                snapshotNode(parentIndex = 0, label = "B", bounds = bounds),
            ),
        )
        val recreated = third.nodes.last().node.ref
        assertNotEquals("n3", recreated)
        assertEquals("n4", recreated)
    }

    @Test
    fun refIndexTracksTheLastEmittedTree() {
        val allocator = RefAllocator()
        val bounds = BridgeBounds(10, 20, 110, 120)
        val assigned = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window", bounds = BridgeBounds(0, 0, 1080, 2400)),
                snapshotNode(parentIndex = 0, bounds = bounds, label = "Save"),
            ),
        )
        allocator.commit(assigned, 7)
        val entry = allocator.index("n2")
        assertNotNull(entry)
        val indexEntry = entry!!
        assertEquals("button", indexEntry.role)
        assertEquals("0/0", indexEntry.path)
        assertEquals("n1", indexEntry.parentRef)
        assertEquals(bounds, indexEntry.bounds)
        assertEquals(7L, indexEntry.snapshotSeq)
        assertNull(allocator.index("n9"))
    }

    @Test
    fun pathMatchSurvivesAPackageChange() {
        val allocator = RefAllocator()
        val first = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window", packageName = "com.a"),
                snapshotNode(parentIndex = 0, packageName = "com.a"),
                packageName = "com.a",
            ),
        )
        allocator.commit(first, 1)

        val second = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window", packageName = "com.b"),
                snapshotNode(parentIndex = 0, packageName = "com.b"),
                packageName = "com.b",
            ),
        )
        // Harmless: the PC treats a package change as a full snapshot anyway.
        assertEquals(listOf("n1", "n2"), second.nodes.map { it.node.ref })
    }

    @Test
    fun resetStartsANewConnectionAtRefOne() {
        val allocator = RefAllocator()
        val tree = snapshotTree(snapshotNode(role = "window"), snapshotNode(parentIndex = 0))
        allocator.commit(allocator.assign(tree), 1)
        allocator.reset()
        val assigned = allocator.assign(tree)
        assertEquals(listOf("n1", "n2"), assigned.nodes.map { it.node.ref })
        assertNull(allocator.index("n1"))
    }

    @Test
    fun theRefIndexIsBounded() {
        val allocator = RefAllocator(maxEntries = 2)
        val assigned = allocator.assign(
            snapshotTree(
                snapshotNode(role = "window"),
                snapshotNode(parentIndex = 0),
                snapshotNode(parentIndex = 0),
            ),
        )
        allocator.commit(assigned, 1)
        assertNotNull(allocator.index("n1"))
        assertNotNull(allocator.index("n2"))
        assertNull(allocator.index("n3"))
    }
}
