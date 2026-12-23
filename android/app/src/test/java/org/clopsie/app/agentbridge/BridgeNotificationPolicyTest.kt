package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Issue #60: the foreground notification is the visible remote-control
 * indicator; while a peer controls, its copy names the peer and the Stop
 * action ends the session and turns control off.
 */
class BridgeNotificationPolicyTest {
    @Test
    fun listeningStateShowsPortAndStopAction() {
        val title = BridgeNotificationPolicy.title(null)
        assertTrue("listening title: $title", title.contains("listening", ignoreCase = true))
        val text = BridgeNotificationPolicy.text(null, listening = true)
        assertTrue("listening text must name the port: $text", text.contains("47924"))
        assertEquals("Stop", BridgeNotificationPolicy.actionLabel(null))
        val detail = BridgeNotificationPolicy.detail(null)
        assertTrue("detail must name the restart path: $detail", detail.contains("Clopsie Settings"))
        assertTrue("detail must say the user can start it again: $detail", detail.contains("start it again"))
        assertFalse("nothing prompts the user automatically: $detail", detail.contains("asks you"))
    }

    @Test
    fun controllingStateNamesThePeerAndStopTurnsControlOff() {
        val title = BridgeNotificationPolicy.title("Test PC")
        assertTrue("controlling title must name the peer: $title", title.contains("Test PC"))
        assertTrue("controlling title must say controlling: $title", title.contains("controlling"))
        val text = BridgeNotificationPolicy.text("Test PC", listening = true)
        assertTrue("controlling text must offer Stop: $text", text.contains("Stop"))
        assertTrue("controlling text must say Stop turns control off: $text", text.contains("turns remote control off"))
        val detail = BridgeNotificationPolicy.detail("Test PC")
        assertTrue("controlling detail must name the peer: $detail", detail.contains("Test PC"))
        assertTrue("controlling detail must say Stop turns control off: $detail", detail.contains("turns remote control off"))
        assertEquals("Stop", BridgeNotificationPolicy.actionLabel("Test PC"))
    }

    @Test
    fun peerNameIsSanitizedInNotificationCopy() {
        val hostile = "Evil\nPC\u0000"
        val title = BridgeNotificationPolicy.title(hostile)
        assertFalse(title.contains("\n"))
        assertFalse(title.contains("\u0000"))
        assertTrue(title.contains("Evil PC"))
        val text = BridgeNotificationPolicy.text(hostile, listening = true)
        assertFalse(text.contains("\n"))
        assertFalse(text.contains("\u0000"))
    }

    @Test
    fun blankPeerFallsBackToListening() {
        assertEquals(BridgeNotificationPolicy.title(null), BridgeNotificationPolicy.title("   "))
        assertEquals(BridgeNotificationPolicy.actionLabel(null), BridgeNotificationPolicy.actionLabel("   "))
        val starting = BridgeNotificationPolicy.text(null, listening = false)
        assertTrue("starting text: $starting", starting.contains("Starting"))
    }
}
