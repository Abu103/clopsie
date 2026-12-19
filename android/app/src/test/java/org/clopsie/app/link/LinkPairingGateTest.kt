package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkPairingGateTest {
    @Test
    fun oneAttemptInFlightAtATimeAndAbortReleasesIt() {
        val gate = LinkPairingGate()
        gate.newInvite("123456", 10_000)
        val first = gate.begin(0L, "code", "10.0.0.1") as LinkPairingGate.Decision.Ready
        assertEquals("123456", first.code)
        assertTrue(gate.begin(1L, "code", "10.0.0.2") is LinkPairingGate.Decision.Rejected)
        gate.abort(first.attemptId)
        assertTrue(gate.begin(2L, "code", "10.0.0.2") is LinkPairingGate.Decision.Ready)
    }

    @Test
    fun malformedAttemptsDoNotBurnTheInvite() {
        val gate = LinkPairingGate(maxAttempts = 1)
        gate.newInvite("123456", 10_000)
        repeat(5) { index ->
            val ready = gate.begin(index.toLong(), "code", "src") as LinkPairingGate.Decision.Ready
            gate.abort(ready.attemptId)
        }
        assertNotNull(gate.activeInvite())
        assertTrue(gate.begin(10L, "code", "src") is LinkPairingGate.Decision.Ready)
    }

    @Test
    fun failedGuessesAreCappedAndOneSourceCannotBurnAll() {
        val gate = LinkPairingGate(maxAttempts = 5, maxAttemptsPerSource = 2)
        gate.newInvite("123456", 100_000)
        repeat(2) { index ->
            val ready = gate.begin(index.toLong(), "code", "bad") as LinkPairingGate.Decision.Ready
            gate.failedGuess(ready.attemptId, index.toLong(), "bad")
        }
        // The bad source is cut off, but another source can still pair.
        assertTrue(gate.begin(10L, "code", "bad") is LinkPairingGate.Decision.Rejected)
        assertNotNull(gate.activeInvite())
        val other = gate.begin(11L, "code", "good") as LinkPairingGate.Decision.Ready
        assertTrue(gate.consume(other.attemptId, 12L))
        assertNull(gate.activeInvite())
    }

    @Test
    fun exhaustedInviteIsCleared() {
        val gate = LinkPairingGate(maxAttempts = 2, maxAttemptsPerSource = 2)
        gate.newInvite("123456", 100_000)
        repeat(2) { index ->
            val ready = gate.begin(index.toLong(), "code", "s$index") as LinkPairingGate.Decision.Ready
            gate.failedGuess(ready.attemptId, index.toLong(), "s$index")
        }
        assertNull(gate.activeInvite())
        assertTrue(gate.begin(10L, "code", "s9") is LinkPairingGate.Decision.Rejected)
    }

    @Test
    fun abandonedAttemptRecoversAfterItsDeadlineAndStaleCallsAreIgnored() {
        val gate = LinkPairingGate(attemptDeadlineMs = 1_000L)
        gate.newInvite("123456", 100_000)
        val stale = gate.begin(0L, "code", "a") as LinkPairingGate.Decision.Ready
        assertTrue(gate.begin(500L, "code", "b") is LinkPairingGate.Decision.Rejected)
        val fresh = gate.begin(1_500L, "code", "b") as LinkPairingGate.Decision.Ready
        // The abandoned attempt must not release or consume the newer one.
        gate.abort(stale.attemptId)
        assertFalse(gate.consume(stale.attemptId, 1_600L))
        assertNotNull(gate.activeInvite())
        assertTrue(gate.consume(fresh.attemptId, 1_700L))
        assertNull(gate.activeInvite())
    }

    @Test
    fun staleAttemptFromAnOldInviteCannotConsumeANewOne() {
        val gate = LinkPairingGate()
        gate.newInvite("111111", 100_000)
        val old = gate.begin(0L, "code", "a") as LinkPairingGate.Decision.Ready
        gate.newInvite("222222", 100_000)
        val fresh = gate.begin(1L, "code", "a") as LinkPairingGate.Decision.Ready
        assertEquals("222222", fresh.code)
        assertFalse(gate.consume(old.attemptId, 2L))
        assertNotNull(gate.activeInvite())
        assertTrue(gate.consume(fresh.attemptId, 3L))
    }

    @Test
    fun expiredInviteIsRejectedAndCleared() {
        val gate = LinkPairingGate()
        gate.newInvite("123456", 1_000L)
        val rejected = gate.begin(2_000L, "code", "a") as LinkPairingGate.Decision.Rejected
        assertTrue(rejected.reason.contains("expired", ignoreCase = true))
        assertNull(gate.activeInvite())
    }

    @Test
    fun wrongPasswordKindDoesNotReserveTheAttemptSlot() {
        val gate = LinkPairingGate()
        gate.newInvite("123456", 100_000)
        assertTrue(gate.begin(0L, "secret", "a") is LinkPairingGate.Decision.Rejected)
        assertTrue(gate.begin(1L, "code", "a") is LinkPairingGate.Decision.Ready)
    }
}
