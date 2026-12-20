package org.clopsie.app.bridge

import org.clopsie.app.bridge.broker.IncomingTransfer
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Mode-bit decisions for the fail-closed staging permission check. The
 * filesystem side runs in the broker on Android; these are the exact masks it
 * evaluates, so a regression is caught here on any machine.
 */
class BrokerStagingModeTest {
    @Test
    fun ownerOnlyModeAcceptsOnlyOwnerAccess() {
        assertTrue(IncomingTransfer.ownerOnlyMode(0x41C0, directory = true)) // dir 0700
        assertTrue(IncomingTransfer.ownerOnlyMode(0x8180, directory = false)) // file 0600
        assertTrue(IncomingTransfer.ownerOnlyMode(0x81C0, directory = false)) // file 0700, exec kept
    }

    @Test
    fun ownerOnlyModeRejectsGroupOtherAndMissingOwnerAccess() {
        assertFalse(IncomingTransfer.ownerOnlyMode(0x41ED, directory = true)) // dir 0755
        assertFalse(IncomingTransfer.ownerOnlyMode(0x81A4, directory = false)) // file 0644
        assertFalse(IncomingTransfer.ownerOnlyMode(0x41A0, directory = true)) // dir 0640
        assertFalse(IncomingTransfer.ownerOnlyMode(0x4180, directory = true)) // dir 0600, not traversable
        assertFalse(IncomingTransfer.ownerOnlyMode(0x8040, directory = false)) // owner exec only
        assertFalse(IncomingTransfer.ownerOnlyMode(0x8000, directory = false)) // no owner access
    }
}
