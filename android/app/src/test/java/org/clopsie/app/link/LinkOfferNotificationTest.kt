package org.clopsie.app.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LinkOfferNotificationTest {
    private fun offer(
        id: String,
        name: String = "take-2026-12-20.mp4",
        kind: String = "file",
        peer: String = "Pixel PC",
        size: Long = 88_000_000L,
    ): PendingIncomingOffer = PendingIncomingOffer(
        peerId = "peer-1",
        peerName = peer,
        transferId = id,
        name = name,
        sizeBytes = size,
        kind = kind,
        expiresAtMs = 1_000L,
    )

    @Test
    fun planPostsOnlyNewlyAdmittedIds() {
        val a = offer("a")
        val b = offer("b")
        val plan = planOfferNotifications(previous = listOf(a), current = listOf(a, b))
        assertEquals(listOf("b"), plan.post.map { it.transferId })
        assertTrue(plan.cancelIds.isEmpty())
    }

    @Test
    fun planCancelsOnlyDepartedIds() {
        val a = offer("a")
        val b = offer("b")
        val plan = planOfferNotifications(previous = listOf(a, b), current = listOf(b))
        assertEquals(listOf(offerNotificationId("a")), plan.cancelIds)
        assertTrue(plan.post.isEmpty())
    }

    @Test
    fun idsAreStableAndNeverTheServiceId() {
        assertEquals(offerNotificationId("offer-1"), offerNotificationId("offer-1"))
        assertNotEquals(offerNotificationId("offer-1"), offerNotificationId("offer-2"))
        // 2001 belongs to the foreground service notification.
        assertTrue(offerNotificationId("anything") >= 2002)
        assertNotEquals(2001, offerNotificationId(""))
    }

    @Test
    fun duplicateCurrentIdsPostOnce() {
        val a = offer("a")
        val plan = planOfferNotifications(emptyList(), listOf(a, a))
        assertEquals(1, plan.post.size)
        assertEquals("a", plan.post.single().transferId)
    }

    @Test
    fun titleAndTextForFileAndBundleMember() {
        val file = offer("a", kind = "file")
        assertEquals("Incoming file from Pixel PC", offerNotificationTitle(file))
        assertTrue(offerNotificationText(file).contains("take-2026-12-20.mp4"))
        assertTrue(offerNotificationText(file).contains("expires in about two minutes"))
        assertTrue(offerNotificationText(file).contains("83.9 MiB"))

        val bundle = offer("b", kind = "bundle-member")
        assertEquals("Incoming recording file from Pixel PC", offerNotificationTitle(bundle))
    }

    @Test
    fun sanitizerStripsControlsCollapsesSpacesAndKeepsEmojiWhole() {
        assertEquals("a b c", sanitizeDisplayText("a\n\tb\r\nc"))
        assertEquals("a b", sanitizeDisplayText("  a   b  "))
        assertEquals("a b", sanitizeDisplayText("a\u0000b"))
        assertEquals("", sanitizeDisplayText("\n\t\u0000"))

        // A ZWJ family emoji is one grapheme of several code points; none may
        // be split by truncation.
        val family = "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67"
        assertEquals(family, sanitizeDisplayText(family))

        val emoji = "\uD83D\uDE00" // one code point, two UTF-16 units
        val capped = sanitizeDisplayText(emoji.repeat(100), maxCodePoints = 80)
        assertEquals(emoji.repeat(80), capped)
        assertEquals(80, capped.codePointCount(0, capped.length))

        val odd = sanitizeDisplayText("a" + emoji.repeat(10), maxCodePoints = 3)
        assertEquals("a" + emoji.repeat(2), odd)
        assertEquals(3, odd.codePointCount(0, odd.length))

        // Short input is returned unchanged apart from cleaning.
        assertEquals("short name", sanitizeDisplayText("short name"))
        assertEquals(80, sanitizeDisplayText("x".repeat(200)).length)
    }
}
