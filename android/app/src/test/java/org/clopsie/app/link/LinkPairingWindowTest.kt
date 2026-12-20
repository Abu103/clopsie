package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pins the three pairing windows and the SAS dialog budget together: the
 * dialog must always resolve before either peer window, and a pending attempt
 * must not be considered stale while the dialog is still open.
 */
class LinkPairingWindowTest {
    @Test
    fun windowsAlignAroundTheSasBudget() {
        assertEquals(120_000, LinkClient.PAIRING_TIMEOUT_MS)
        assertEquals(120_000, LinkServer.PAIRING_WINDOW_MS)
        assertEquals(135_000L, LinkPairingGate.DEFAULT_ATTEMPT_DEADLINE_MS)
        assertEquals(105_000L, SAS_CONFIRM_TIMEOUT_MS)

        assertTrue(SAS_CONFIRM_TIMEOUT_MS < LinkClient.PAIRING_TIMEOUT_MS)
        assertTrue(SAS_CONFIRM_TIMEOUT_MS < LinkServer.PAIRING_WINDOW_MS)
        assertTrue(LinkClient.PAIRING_TIMEOUT_MS < LinkPairingGate.DEFAULT_ATTEMPT_DEADLINE_MS)
    }

    @Test
    fun explicitAttemptDeadlineOverridesTheDefault() {
        val gate = LinkPairingGate(attemptDeadlineMs = 1_000L)
        gate.newInvite("482913", Long.MAX_VALUE)
        val first = gate.begin(0L, "code", "phone") as LinkPairingGate.Decision.Ready
        assertTrue(gate.begin(500L, "code", "phone") is LinkPairingGate.Decision.Rejected)
        val second = gate.begin(1_001L, "code", "phone") as LinkPairingGate.Decision.Ready
        assertTrue(second.attemptId > first.attemptId)
        gate.abort(second.attemptId)
    }

    @Test
    fun defaultGateStillAllowsOnlyOneAttemptInsideTheDeadline() {
        val gate = LinkPairingGate()
        gate.newInvite("482913", Long.MAX_VALUE)
        val first = gate.begin(0L, "code", "phone") as LinkPairingGate.Decision.Ready
        assertTrue(gate.begin(134_999L, "code", "phone") is LinkPairingGate.Decision.Rejected)
        val second = gate.begin(135_000L, "code", "phone") as LinkPairingGate.Decision.Ready
        assertTrue(second.attemptId > first.attemptId)
        gate.abort(second.attemptId)
    }
}
