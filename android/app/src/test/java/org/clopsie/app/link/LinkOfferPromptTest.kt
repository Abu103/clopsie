package org.clopsie.app.link

import org.clopsie.app.ui.offerCountdownText
import org.clopsie.app.ui.offerThresholdAnnouncement
import org.clopsie.app.ui.pendingOfferDialogTarget
import org.clopsie.app.ui.pruneSnoozedIds
import org.clopsie.app.ui.snoozedBannerOffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkOfferPromptTest {
    private fun offer(id: String, expiresAtMs: Long): PendingIncomingOffer = PendingIncomingOffer(
        peerId = "peer-1",
        peerName = "Pixel PC",
        transferId = id,
        name = "$id.mp4",
        sizeBytes = 1024L,
        kind = "file",
        expiresAtMs = expiresAtMs,
    )

    @Test
    fun targetIsTheEarliestDeadline() {
        val offers = listOf(offer("late", 5_000), offer("soon", 2_000), offer("mid", 3_000))
        assertEquals("soon", pendingOfferDialogTarget(offers, emptySet())?.transferId)
    }

    @Test
    fun snoozedEarliestYieldsTheNext() {
        val offers = listOf(offer("a", 1_000), offer("b", 2_000))
        assertEquals("b", pendingOfferDialogTarget(offers, setOf("a"))?.transferId)
    }

    @Test
    fun allSnoozedYieldsNull() {
        val offers = listOf(offer("a", 1_000), offer("b", 2_000))
        assertNull(pendingOfferDialogTarget(offers, setOf("a", "b")))
    }

    @Test
    fun emptyYieldsNull() {
        assertNull(pendingOfferDialogTarget(emptyList(), emptySet()))
    }

    @Test
    fun pruneDropsResolvedIds() {
        val offers = listOf(offer("b", 2_000))
        assertEquals(setOf("b"), pruneSnoozedIds(offers, setOf("a", "b")))
        assertEquals(emptySet<String>(), pruneSnoozedIds(emptyList(), setOf("a")))
    }

    @Test
    fun bannerOnlyWhenTheOldestOfferIsSnoozed() {
        val offers = listOf(offer("a", 1_000), offer("b", 2_000))
        assertEquals("a", snoozedBannerOffer(offers, setOf("a"))?.transferId)
        assertNull(snoozedBannerOffer(offers, setOf("b")))
        assertNull(snoozedBannerOffer(offers, emptySet()))
        assertNull(snoozedBannerOffer(emptyList(), setOf("a")))
    }

    @Test
    fun countdownWordingAtThresholds() {
        // Above 30 s the clause explains inaction; at and below 30 s it is dropped.
        assertTrue(offerCountdownText(61_000).contains("if you do nothing"))
        assertFalse(offerCountdownText(30_000).contains("if you do nothing"))
        assertFalse(offerCountdownText(29_000).contains("if you do nothing"))
        assertEquals("Declined automatically in 01:01 if you do nothing.", offerCountdownText(61_000))
        assertEquals("Declined automatically in 00:30.", offerCountdownText(30_000))
        assertEquals("Declined automatically in 00:29.", offerCountdownText(29_000))
        assertEquals("Declined automatically in 00:00.", offerCountdownText(0))
        assertEquals("Declined automatically in 00:00.", offerCountdownText(-5_000))
    }

    @Test
    fun announcementOnlyAtThresholdBands() {
        assertNull(offerThresholdAnnouncement(120_000))
        assertNull(offerThresholdAnnouncement(61_000))
        assertEquals("One minute left to decide.", offerThresholdAnnouncement(60_000))
        assertEquals("One minute left to decide.", offerThresholdAnnouncement(31_000))
        assertEquals("30 seconds left to decide.", offerThresholdAnnouncement(30_000))
        assertEquals("30 seconds left to decide.", offerThresholdAnnouncement(11_000))
        assertEquals("10 seconds left to decide.", offerThresholdAnnouncement(10_000))
        assertEquals("10 seconds left to decide.", offerThresholdAnnouncement(1_000))
        assertNull(offerThresholdAnnouncement(0))
    }
}
