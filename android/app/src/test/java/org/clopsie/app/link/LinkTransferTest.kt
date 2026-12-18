package org.clopsie.app.link

import org.clopsie.app.core.Hashes
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException

class LinkTransferTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun offer(
        name: String,
        bytes: ByteArray,
        transferId: String = "00000000-0000-4000-8000-000000000101",
        kind: String = "file",
        bundleId: String? = null,
    ): OfferMessage = OfferMessage(
        transferId = transferId,
        name = name,
        size = bytes.size.toLong(),
        sha256 = Hashes.sha256Hex(bytes),
        kind = kind,
        bundleId = bundleId,
    )

    private fun source(bytes: ByteArray): PayloadSource =
        PayloadSource(bytes.size.toLong()) { ByteArrayInputStream(bytes) }

    private fun sendAll(
        receiver: LinkTransferReceiver,
        offer: OfferMessage,
        bytes: ByteArray,
        startOffset: Long = 0L,
        chunkSize: Int = 4,
    ) {
        LinkTransferSender.sendChunks(offer, source(bytes), startOffset, chunkSize) { offset, data ->
            receiver.writeChunk(offer.transferId, offset, data)
        }
    }

    @Test
    fun receivesChunksVerifiesAndCommitsAtomically() {
        val root = temp.newFolder("inbox")
        val bytes = "hello resumable world".toByteArray()
        val receiver = LinkTransferReceiver(root)
        val offer = offer("notes.txt", bytes)
        val begin = receiver.begin(offer)
        assertEquals(0L, begin.acceptedOffset)
        assertEquals("notes.txt", begin.finalRelativePath)
        assertTrue(receiver.activeTransferIds().contains(offer.transferId))

        val offsets = ArrayList<Long>()
        LinkTransferSender.sendChunks(offer, source(bytes), 0L, 4) { offset, data ->
            offsets.add(offset)
            receiver.writeChunk(offer.transferId, offset, data)
        }
        assertEquals(listOf(0L, 4L, 8L, 12L, 16L, 20L), offsets)
        val completed = receiver.complete(offer.transferId, offer.sha256)
        assertEquals("notes.txt", completed.relativePath)
        assertEquals(bytes.size.toLong(), completed.size)
        assertArrayEquals(bytes, File(root, "notes.txt").readBytes())
        assertTrue(receiver.activeTransferIds().isEmpty())
        assertFalse(File(root, "notes.txt.part").exists())
        assertFalse(File(root, "notes.txt.part.json").exists())
    }

    @Test
    fun conflictsGetDeterministicSuffixWithoutOverwriting() {
        val root = temp.newFolder("conflicts")
        val firstBytes = "first".toByteArray()
        val secondBytes = "second".toByteArray()
        val firstOffer = offer("take.mp4", firstBytes, "00000000-0000-4000-8000-000000000111")
        val secondOffer = offer("take.mp4", secondBytes, "00000000-0000-4000-8000-000000000112")

        val receiver = LinkTransferReceiver(root)
        receiver.begin(firstOffer)
        sendAll(receiver, firstOffer, firstBytes)
        receiver.complete(firstOffer.transferId, firstOffer.sha256)

        val begin2 = receiver.begin(secondOffer)
        assertEquals("take (2).mp4", begin2.finalRelativePath)
        sendAll(receiver, secondOffer, secondBytes)
        val completed2 = receiver.complete(secondOffer.transferId, secondOffer.sha256)
        assertEquals("take (2).mp4", completed2.relativePath)
        assertArrayEquals(firstBytes, File(root, "take.mp4").readBytes())
        assertArrayEquals(secondBytes, File(root, "take (2).mp4").readBytes())
    }

    @Test
    fun sanitizesFileNamesAndRejectsUnsafeBundlePaths() {
        assertEquals("file.txt", LinkPaths.sanitizeFileName("../../dir/file.txt"))
        assertEquals("a_b_c.txt", LinkPaths.sanitizeFileName("a:b?c.txt"))
        assertEquals("clean.txt", LinkPaths.sanitizeFileName("clean\u0001.txt"))
        assertThrows(TransferPathException::class.java) { LinkPaths.sanitizeFileName("...") }
        assertThrows(TransferPathException::class.java) { LinkPaths.sanitizeFileName("..") }
        assertThrows(TransferPathException::class.java) { LinkPaths.sanitizeFileName("dir/") }

        assertEquals("frames/001.jpg", LinkPaths.validateBundleMemberName("frames/001.jpg"))
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("../escape.txt") }
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("/absolute.txt") }
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("a\\b.txt") }
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("C:/drive.txt") }
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("a//b.txt") }
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("a/./b.txt") }
        assertThrows(TransferPathException::class.java) { LinkPaths.validateBundleMemberName("") }
    }

    @Test
    fun bundleMembersKeepRelativePathsUnderBundleDirectory() {
        val root = temp.newFolder("bundles")
        val bundleId = "00000000-0000-4000-8000-000000000201"
        val bytes = "jpeg-bytes".toByteArray()
        val offer = offer("frames/001.jpg", bytes, "00000000-0000-4000-8000-000000000202", "bundle-member", bundleId)
        val receiver = LinkTransferReceiver(root)
        val begin = receiver.begin(offer)
        assertEquals("bundles/$bundleId/frames/001.jpg", begin.finalRelativePath)
        sendAll(receiver, offer, bytes)
        val completed = receiver.complete(offer.transferId, offer.sha256)
        assertEquals("bundles/$bundleId/frames/001.jpg", completed.relativePath)
        assertArrayEquals(bytes, File(root, "bundles/$bundleId/frames/001.jpg").readBytes())

        val badOffer = offer("../evil.txt", bytes, "00000000-0000-4000-8000-000000000203", "bundle-member", bundleId)
        assertThrows(TransferPathException::class.java) { receiver.begin(badOffer) }
    }

    @Test
    fun resumesFromPartAfterDroppedConnection() {
        val root = temp.newFolder("resume")
        val bytes = ByteArray(20) { (it + 1).toByte() }
        val offer = offer("photo.bin", bytes)

        val firstReceiver = LinkTransferReceiver(root)
        assertEquals(0L, firstReceiver.begin(offer).acceptedOffset)
        LinkTransferSender.sendChunks(offer, source(bytes), 0L, 4) { offset, data ->
            if (offset < 8L) firstReceiver.writeChunk(offer.transferId, offset, data)
        }
        val part = root.listFiles()!!.firstOrNull { it.name.endsWith(".part") }
        assertNotNull(part)
        assertEquals(8L, part!!.length())
        firstReceiver.suspendAll()

        val secondReceiver = LinkTransferReceiver(root)
        val resumed = secondReceiver.begin(offer)
        assertEquals(8L, resumed.acceptedOffset)
        assertThrows(LinkProtocolException::class.java) {
            secondReceiver.writeChunk(offer.transferId, 4L, byteArrayOf(1, 2, 3, 4))
        }
        sendAll(secondReceiver, offer, bytes, startOffset = 8L, chunkSize = 4)
        secondReceiver.complete(offer.transferId, offer.sha256)
        assertArrayEquals(bytes, File(root, "photo.bin").readBytes())
    }

    @Test
    fun rejectsGapsOverflowAndVerificationFailures() {
        val root = temp.newFolder("rejects")
        val bytes = "12345678".toByteArray()
        val offer = offer("data.bin", bytes)
        val receiver = LinkTransferReceiver(root)
        receiver.begin(offer)

        assertThrows(LinkProtocolException::class.java) {
            receiver.writeChunk(offer.transferId, 2L, byteArrayOf(1, 2))
        }
        assertThrows(LinkProtocolException::class.java) {
            receiver.writeChunk(offer.transferId, 0L, ByteArray(20))
        }
        assertThrows(LinkProtocolException::class.java) {
            receiver.writeChunk("00000000-0000-4000-8000-000000000999", 0L, byteArrayOf(1))
        }
        receiver.writeChunk(offer.transferId, 0L, bytes.copyOfRange(0, 4))
        receiver.writeChunk(offer.transferId, 4L, bytes.copyOfRange(4, 8))
        assertThrows(TransferVerificationException::class.java) {
            receiver.complete(offer.transferId, "b".repeat(64))
        }
        assertFalse(File(root, "data.bin").exists())
        assertFalse(File(root, "data.bin.part").exists())
        assertTrue(receiver.activeTransferIds().isEmpty())

        val badContent = "wrong-content".toByteArray()
        val badOffer = OfferMessage(
            transferId = "00000000-0000-4000-8000-000000000301",
            name = "mismatch.bin",
            size = badContent.size.toLong(),
            sha256 = Hashes.sha256Hex("expected".toByteArray()),
            kind = "file",
            bundleId = null,
        )
        receiver.begin(badOffer)
        sendAll(receiver, badOffer, badContent)
        assertThrows(TransferVerificationException::class.java) {
            receiver.complete(badOffer.transferId, badOffer.sha256)
        }
        assertFalse(File(root, "mismatch.bin").exists())
    }

    @Test
    fun senderChecksOffsetsAndComputesSha() {
        val bytes = "payload".toByteArray()
        val offer = offer("p.bin", bytes)
        assertEquals(Hashes.sha256Hex(bytes), LinkTransferSender.sha256(source(bytes)))
        assertThrows(LinkProtocolException::class.java) {
            LinkTransferSender.sendChunks(offer, source(bytes), 999L) { _, _ -> }
        }
        val tooSmall = PayloadSource(2L) { ByteArrayInputStream(ByteArray(2)) }
        assertThrows(IOException::class.java) {
            LinkTransferSender.sendChunks(offer, tooSmall, 0L) { _, _ -> }
        }
        var sent = 0L
        val exact = PayloadSource(bytes.size.toLong()) { ByteArrayInputStream(bytes) }
        LinkTransferSender.sendChunks(offer, exact, bytes.size.toLong()) { _, _ -> sent++ }
        assertEquals(0L, sent)
        receiverCancellationRemovesPart(root = temp.newFolder("cancel"))
    }

    private fun receiverCancellationRemovesPart(root: File) {
        val bytes = "cancel-me".toByteArray()
        val offer = offer("cancel.bin", bytes)
        val receiver = LinkTransferReceiver(root)
        receiver.begin(offer)
        receiver.writeChunk(offer.transferId, 0L, bytes.copyOfRange(0, 4))
        assertTrue(File(root, "cancel.bin.part").exists())
        receiver.cancel(offer.transferId, deletePart = true)
        assertFalse(File(root, "cancel.bin.part").exists())
        assertFalse(File(root, "cancel.bin.part.json").exists())
    }
}
