package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkServiceTimeoutTest {
    private class FakeHost : LinkServiceHost {
        val events = ArrayList<String>()
        var message: String? = null

        override fun markTimedOut(message: String) {
            this.message = message
            events.add("timeout")
        }

        override fun stopEngineAsync() {
            events.add("stopEngine")
        }

        override fun stopForegroundAndSelf() {
            events.add("stopSelf")
        }
    }

    @Test
    fun onTimeoutMarksSixHourLimitAndStopsCleanly() {
        val host = FakeHost()
        val lifecycle = LinkServiceLifecycle(host, clock = { 1_000L })
        lifecycle.onStart()
        assertFalse(lifecycle.timedOut)
        lifecycle.onTimeout()
        assertTrue(lifecycle.timedOut)
        assertEquals(listOf("timeout", "stopEngine", "stopSelf"), host.events)
        assertTrue(host.message?.contains("six-hour", ignoreCase = true) == true)
        assertTrue(host.message?.contains("Start Link again", ignoreCase = true) == true)
        lifecycle.onTimeout()
        assertEquals(3, host.events.size)
    }

    @Test
    fun stickyRestartWithoutIntentStopsInsteadOfListening() {
        val host = FakeHost()
        val lifecycle = LinkServiceLifecycle(host)
        assertEquals(
            LinkServiceStartDecision.START,
            lifecycle.onStartCommand(intentPresent = true),
        )
        assertEquals(
            LinkServiceStartDecision.STOP,
            lifecycle.onStartCommand(intentPresent = false),
        )
        assertEquals(0L, lifecycle.elapsedMs())
    }

    @Test
    fun onStartClearsTimedOutStateAndTracksElapsed() {
        val host = FakeHost()
        var now = 0L
        val lifecycle = LinkServiceLifecycle(host, clock = { now })
        lifecycle.onStart()
        now = 60_000L
        assertEquals(60_000L, lifecycle.elapsedMs())
        lifecycle.onTimeout()
        assertTrue(lifecycle.timedOut)
        lifecycle.onStart(nowMs = 100L)
        assertFalse(lifecycle.timedOut)
        assertEquals(0L, lifecycle.elapsedMs(nowMs = 100L))
        lifecycle.onStopRequested()
        assertEquals(0L, lifecycle.elapsedMs(nowMs = 9_999L))
        assertEquals(LinkServiceLifecycle.SIX_HOUR_LIMIT_MS, 6L * 60 * 60 * 1000)
    }
}
