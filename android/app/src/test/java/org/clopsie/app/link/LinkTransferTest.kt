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
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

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
        assertFalse(File(root, "${offer.transferId}.part").exists())
        assertFalse(File(root, "${offer.transferId}.part.json").exists())
    }

    @Test
    fun partAndMetaNamesIncludeTransferId() {
        val root = temp.newFolder("part-names")
        val bytes = "named-by-transfer".toByteArray()
        val offer = offer("notes.txt", bytes)
        val receiver = LinkTransferReceiver(root)
        receiver.begin(offer)
        assertTrue(File(root, "${offer.transferId}.part").isFile)
        assertTrue(File(root, "${offer.transferId}.part.json").isFile)
        assertFalse(File(root, "notes.txt.part").exists())
        assertFalse(File(root, "notes.txt.part.json").exists())
        receiver.cancel(offer.transferId, deletePart = true)
        assertFalse(File(root, "${offer.transferId}.part").exists())
        assertFalse(File(root, "${offer.transferId}.part.json").exists())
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
        assertFalse(File(root, "${offer.transferId}.part").exists())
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
    fun retryAfterLostDoneReplaysTheCommittedFile() {
        val root = temp.newFolder("idempotent")
        val bytes = "only-one-copy".toByteArray()
        val offer = offer("take.mp4", bytes)

        val first = LinkTransferReceiver(root)
        first.begin(offer)
        sendAll(first, offer, bytes)
        assertEquals("take.mp4", first.complete(offer.transferId, offer.sha256).relativePath)

        // The sender never saw done and retries the same offer on a new session.
        val retry = LinkTransferReceiver(root)
        val begin = retry.begin(offer)
        assertEquals(bytes.size.toLong(), begin.acceptedOffset)
        assertEquals("take.mp4", begin.finalRelativePath)
        // No chunks are sent: the accepted offset is the full size.
        val replay = retry.complete(offer.transferId, offer.sha256)
        assertEquals("take.mp4", replay.relativePath)
        assertArrayEquals(bytes, replay.file.readBytes())
        assertEquals(1, root.listFiles()!!.count { it.isFile && it.name.startsWith("take") })
        assertFalse(File(root, "take (2).mp4").exists())
    }

    @Test
    fun doneLedgerDoesNotReplayADifferentPayload() {
        val root = temp.newFolder("idempotent-mismatch")
        val firstBytes = "first".toByteArray()
        val offer = offer("data.bin", firstBytes)
        val receiver = LinkTransferReceiver(root)
        receiver.begin(offer)
        sendAll(receiver, offer, firstBytes)
        receiver.complete(offer.transferId, offer.sha256)

        val otherBytes = "other".toByteArray()
        val reused = OfferMessage(
            transferId = offer.transferId,
            name = "data.bin",
            size = otherBytes.size.toLong(),
            sha256 = Hashes.sha256Hex(otherBytes),
            kind = "file",
            bundleId = null,
        )
        val retry = LinkTransferReceiver(root)
        assertEquals(0L, retry.begin(reused).acceptedOffset)
        sendAll(retry, reused, otherBytes)
        val completed = retry.complete(reused.transferId, reused.sha256)
        assertEquals("data (2).bin", completed.relativePath)
        assertArrayEquals(firstBytes, File(root, "data.bin").readBytes())
        assertArrayEquals(otherBytes, File(root, "data (2).bin").readBytes())
    }

    @Test
    fun doneLedgerIsDroppedWhenTheCommittedFileIsGone() {
        val root = temp.newFolder("idempotent-deleted")
        val bytes = "delete-me".toByteArray()
        val offer = offer("gone.txt", bytes)
        val receiver = LinkTransferReceiver(root)
        receiver.begin(offer)
        sendAll(receiver, offer, bytes)
        receiver.complete(offer.transferId, offer.sha256)
        assertTrue(File(root, "gone.txt").delete())

        val retry = LinkTransferReceiver(root)
        assertEquals(0L, retry.begin(offer).acceptedOffset)
        retry.cancel(offer.transferId)
    }

    @Test
    fun longFileNamesAreTruncatedOnCharacterBoundaries() {
        val sanitized = LinkPaths.sanitizeFileName("x".repeat(400) + ".mp4")
        assertTrue(sanitized.toByteArray(Charsets.UTF_8).size <= LinkPaths.MAX_NAME_BYTES)
        assertTrue(sanitized.endsWith(".mp4"))

        val truncated = LinkPaths.sanitizeFileName("😀".repeat(100) + ".txt")
        assertTrue(truncated.toByteArray(Charsets.UTF_8).size <= LinkPaths.MAX_NAME_BYTES)
        assertEquals(truncated, String(truncated.toByteArray(Charsets.UTF_8), Charsets.UTF_8))
        assertTrue(truncated.endsWith(".txt"))

        val member = LinkPaths.validateBundleMemberName("frames/" + "y".repeat(400) + "/001.jpg")
        assertTrue(member.length <= LinkPaths.MAX_BUNDLE_PATH_CHARS)
        assertThrows(TransferPathException::class.java) {
            LinkPaths.validateBundleMemberName((1..40).joinToString("/") { "d$it" })
        }
    }

    @Test
    fun longOfferedNameStillCommits() {
        val root = temp.newFolder("long-name")
        val bytes = "long".toByteArray()
        val offer = offer("z".repeat(300) + ".bin", bytes)
        val receiver = LinkTransferReceiver(root)
        val begin = receiver.begin(offer)
        assertTrue(begin.finalRelativePath.toByteArray(Charsets.UTF_8).size <= LinkPaths.MAX_NAME_BYTES)
        sendAll(receiver, offer, bytes)
        val completed = receiver.complete(offer.transferId, offer.sha256)
        assertTrue(completed.file.isFile)
        assertArrayEquals(bytes, completed.file.readBytes())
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
        assertTrue(File(root, "${offer.transferId}.part").exists())
        receiver.cancel(offer.transferId, deletePart = true)
        assertFalse(File(root, "${offer.transferId}.part").exists())
        assertFalse(File(root, "${offer.transferId}.part.json").exists())
    }

    @Test
    fun concurrentSameNameOffersGetUniquePartsAndConflictFreeCommits() {
        val root = temp.newFolder("concurrent")
        val firstBytes = "first-concurrent-content".toByteArray()
        val secondBytes = "second-concurrent-content".toByteArray()
        val first = offer("take.mp4", firstBytes, "00000000-0000-4000-8000-000000000401")
        val second = offer("take.mp4", secondBytes, "00000000-0000-4000-8000-000000000402")
        val receiverA = LinkTransferReceiver(root)
        val receiverB = LinkTransferReceiver(root)
        val executor = Executors.newFixedThreadPool(2)
        try {
            val beginA = executor.submit<BeginTransferResult> { receiverA.begin(first) }
            val beginB = executor.submit<BeginTransferResult> { receiverB.begin(second) }
            beginA.get(5, TimeUnit.SECONDS)
            beginB.get(5, TimeUnit.SECONDS)
            assertTrue(File(root, "${first.transferId}.part").isFile)
            assertTrue(File(root, "${second.transferId}.part").isFile)
            assertTrue(File(root, "${first.transferId}.part.json").isFile)
            assertTrue(File(root, "${second.transferId}.part.json").isFile)
            assertFalse(File(root, "take.mp4.part").exists())

            val writeLatch = CountDownLatch(2)
            val writeA = executor.submit<Unit> {
                LinkTransferSender.sendChunks(first, source(firstBytes), 0L, 3) { offset, data ->
                    receiverA.writeChunk(first.transferId, offset, data)
                }
                writeLatch.countDown()
            }
            val writeB = executor.submit<Unit> {
                LinkTransferSender.sendChunks(second, source(secondBytes), 0L, 3) { offset, data ->
                    receiverB.writeChunk(second.transferId, offset, data)
                }
                writeLatch.countDown()
            }
            assertTrue(writeLatch.await(5, TimeUnit.SECONDS))
            writeA.get(5, TimeUnit.SECONDS)
            writeB.get(5, TimeUnit.SECONDS)

            val completeA = executor.submit<CompletedTransfer> { receiverA.complete(first.transferId, first.sha256) }
            val completeB = executor.submit<CompletedTransfer> { receiverB.complete(second.transferId, second.sha256) }
            val doneA = completeA.get(5, TimeUnit.SECONDS)
            val doneB = completeB.get(5, TimeUnit.SECONDS)
            assertTrue(doneA.relativePath != doneB.relativePath)
            assertEquals(setOf("take.mp4", "take (2).mp4"), setOf(doneA.relativePath, doneB.relativePath))
            assertArrayEquals(firstBytes, doneA.file.readBytes())
            assertArrayEquals(secondBytes, doneB.file.readBytes())
            assertFalse(File(root, "${first.transferId}.part").exists())
            assertFalse(File(root, "${second.transferId}.part").exists())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun rejectsOversizedAndInsufficientSpaceOffers() {
        val root = temp.newFolder("limits")
        val small = LinkTransferReceiver(
            rootDirectory = root,
            maxTransferBytes = 8L,
            freeSpaceProvider = { Long.MAX_VALUE / 4 },
            freeSpaceMarginBytes = 0L,
        )
        val tooBig = offer("big.bin", ByteArray(9) { 1 }, "00000000-0000-4000-8000-000000000411")
        assertThrows(TransferLimitException::class.java) { small.begin(tooBig) }
        assertFalse(File(root, "${tooBig.transferId}.part").exists())

        val tight = LinkTransferReceiver(
            rootDirectory = root,
            maxTransferBytes = 1024L,
            freeSpaceProvider = { 4L },
            freeSpaceMarginBytes = 0L,
        )
        val noSpace = offer("space.bin", ByteArray(8) { 1 }, "00000000-0000-4000-8000-000000000412")
        val error = assertThrows(TransferLimitException::class.java) { tight.begin(noSpace) }
        assertTrue(error.message?.contains("free space", ignoreCase = true) == true)
        assertFalse(File(root, "${noSpace.transferId}.part").exists())
        assertFalse(File(root, "${noSpace.transferId}.part.json").exists())
    }

    @Test
    fun cleanupRemovesStalePartsButKeepsActiveAndFreshOnes() {
        val root = temp.newFolder("cleanup")
        val bytes = "keep-me".toByteArray()
        val activeOffer = offer("active.bin", bytes, "00000000-0000-4000-8000-000000000421")
        val receiver = LinkTransferReceiver(root)
        receiver.begin(activeOffer)
        val activePart = File(root, "${activeOffer.transferId}.part")
        val now = System.currentTimeMillis()
        val old = now - 48L * 60 * 60 * 1000
        activePart.setLastModified(old)
        val stalePart = File(root, "00000000-0000-4000-8000-000000000422.part").apply {
            writeBytes(byteArrayOf(1))
            setLastModified(old)
        }
        val staleMeta = File(root, "00000000-0000-4000-8000-000000000422.part.json").apply {
            writeText("{}")
            setLastModified(old)
        }
        val freshPart = File(root, "00000000-0000-4000-8000-000000000423.part").apply {
            writeBytes(byteArrayOf(2))
            setLastModified(now)
        }

        val removed = LinkTransferReceiver.cleanupStaleParts(root, olderThanMs = 24L * 60 * 60 * 1000, nowMs = now)
        assertEquals(2, removed)
        assertTrue(activePart.exists())
        assertFalse(stalePart.exists())
        assertFalse(staleMeta.exists())
        assertTrue(freshPart.exists())

        receiver.suspendAll()
        val removedAfterSuspend = LinkTransferReceiver.cleanupStaleParts(
            root,
            olderThanMs = 24L * 60 * 60 * 1000,
            nowMs = now,
        )
        assertTrue(removedAfterSuspend >= 1)
        assertFalse(activePart.exists())
    }

    @Test
    fun incomingOfferBrokerHandlesAcceptRejectAndTimeout() {
        val broker = IncomingOfferBroker()
        val accepted = CompletableFuture<Boolean>()
        val acceptThread = Thread { accepted.complete(broker.request("offer-1", 2_000)) }
        acceptThread.start()
        waitForPending(broker, "offer-1")
        assertTrue(broker.resolve("offer-1", true))
        acceptThread.join(2_000)
        assertTrue(accepted.get(1, TimeUnit.SECONDS))

        val rejected = CompletableFuture<Boolean>()
        val rejectThread = Thread { rejected.complete(broker.request("offer-2", 2_000)) }
        rejectThread.start()
        waitForPending(broker, "offer-2")
        assertTrue(broker.resolve("offer-2", false))
        rejectThread.join(2_000)
        assertFalse(rejected.get(1, TimeUnit.SECONDS))

        val started = System.currentTimeMillis()
        assertFalse(broker.request("offer-3", 50))
        assertTrue(System.currentTimeMillis() - started >= 40)
    }

    @Test
    fun incomingOfferBrokerBoundsPendingOffers() {
        val broker = IncomingOfferBroker(maxPending = 1)
        val first = CompletableFuture<Boolean>()
        val thread = Thread { first.complete(broker.request("offer-a", 2_000)) }
        thread.start()
        waitForPending(broker, "offer-a")
        assertFalse(broker.request("offer-b", 50))
        assertTrue(broker.resolve("offer-a", true))
        thread.join(2_000)
        assertTrue(first.get(1, TimeUnit.SECONDS))
    }

    @Test
    fun incomingOfferBrokerPendingIdsSnapshotSurvivesCancelAll() {
        val broker = IncomingOfferBroker()
        val result = CompletableFuture<Boolean>()
        val thread = Thread { result.complete(broker.request("offer-single", 2_000)) }
        thread.start()
        waitForPending(broker, "offer-single")
        val snapshot = broker.pendingIds()
        assertEquals(setOf("offer-single"), snapshot)
        broker.cancelAll()
        thread.join(2_000)
        assertFalse(result.get(1, TimeUnit.SECONDS))
        assertTrue(broker.pendingIds().isEmpty())
        assertEquals(setOf("offer-single"), snapshot)
    }

    private fun waitForPending(broker: IncomingOfferBroker, transferId: String) {
        val deadline = System.currentTimeMillis() + 2_000
        while (transferId !in broker.pendingIds()) {
            if (System.currentTimeMillis() > deadline) {
                throw AssertionError("offer $transferId was not registered")
            }
            Thread.sleep(5)
        }
    }
}
