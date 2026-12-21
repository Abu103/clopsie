package org.clopsie.app.bridge.broker

import org.clopsie.app.bridge.BridgeCapabilities
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class BrokerStateTest {
    private fun state() = BrokerState(
        sessionId = "s-test",
        allowUid = 10123,
        capabilities = BridgeCapabilities(
            rootUid = false,
            capEff = 0,
            mountNamespaceShared = true,
            tarSelinux = true,
            stagingProbeOk = false,
            defaultStateSupported = true,
            backupRestoreAvailable = false,
            backupBlockReason = "root required",
        ),
        backendUid = 2000,
        backendGid = 2000,
        backendLabel = "shell",
    )

    @Test
    fun trackedChildrenReturnsEmptySnapshotWithoutChildren() {
        assertTrue(state().trackedChildren().isEmpty())
    }

    @Test
    fun trackedChildrenSnapshotSurvivesUntrack() {
        val brokerState = state()
        val child = brokerState.trackChild(111, "first") {}
        val snapshot = brokerState.trackedChildren()
        assertEquals(listOf(child), snapshot)
        brokerState.untrackChild(child)
        assertTrue(brokerState.trackedChildren().isEmpty())
        assertEquals(listOf(child), snapshot)
    }
}
