package org.clopsie.app.link

import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Formats
import org.clopsie.app.core.Json
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.concurrentSnapshotSet
import org.clopsie.app.core.jsonLong
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantLock

class TransferPathException(message: String) : Exception(message)
class TransferVerificationException(message: String) : Exception(message)

/** Random-access read-only payload for resumable sending (file or content URI). */
class PayloadSource(
    val size: Long,
    val openStream: () -> InputStream,
)

fun File.asPayloadSource(): PayloadSource = PayloadSource(length()) { inputStream() }

data class BeginTransferResult(
    val transferId: String,
    val acceptedOffset: Long,
    val finalRelativePath: String,
)

data class CompletedTransfer(
    val transferId: String,
    val file: File,
    val relativePath: String,
    val size: Long,
    val sha256: String,
)

object LinkPaths {
    /** Longest file-name component in UTF-8 bytes; leaves room for a conflict suffix. */
    const val MAX_NAME_BYTES = 200

    /** Deepest bundle member path accepted, counted in path components. */
    const val MAX_BUNDLE_COMPONENTS = 32

    /** Longest bundle member relative path accepted, in characters. */
    const val MAX_BUNDLE_PATH_CHARS = 512

    /** Sanitize a plain file offer into a single path component. */
    fun sanitizeFileName(name: String): String {
        val base = name.substringAfterLast('/').substringAfterLast('\\')
        val cleaned = buildString {
            for (ch in base) {
                when {
                    ch.code < 0x20 || ch.code == 0x7F -> Unit
                    ch in "<>:\"|?*" -> append('_')
                    else -> append(ch)
                }
            }
        }.trim().trimEnd('.')
        if (cleaned.isBlank() || cleaned == "." || cleaned == "..") {
            throw TransferPathException("File name is empty or invalid after sanitizing: \"$name\"")
        }
        return limitComponentBytes(cleaned, MAX_NAME_BYTES)
    }

    /**
     * Truncate a name to [maxBytes] UTF-8 bytes at a character boundary,
     * keeping a short extension when one fits. Never splits a code point.
     */
    fun limitComponentBytes(value: String, maxBytes: Int = MAX_NAME_BYTES): String {
        if (value.toByteArray(Charsets.UTF_8).size <= maxBytes) return value
        val dot = value.lastIndexOf('.')
        val extension = if (dot > 0 && value.length - dot <= 16) value.substring(dot) else ""
        val base = if (extension.isEmpty()) value else value.substring(0, dot)
        val extensionBytes = extension.toByteArray(Charsets.UTF_8).size
        val budget = (maxBytes - extensionBytes).coerceAtLeast(1)
        val truncated = StringBuilder()
        var used = 0
        var index = 0
        while (index < base.length) {
            // Keep a surrogate pair together so a code point is never split.
            val chars = if (base[index].isHighSurrogate() &&
                index + 1 < base.length &&
                base[index + 1].isLowSurrogate()
            ) {
                2
            } else {
                1
            }
            val piece = base.substring(index, index + chars)
            val bytes = piece.toByteArray(Charsets.UTF_8).size
            if (used + bytes > budget) break
            truncated.append(piece)
            used += bytes
            index += chars
        }
        val keptBase = truncated.toString().trimEnd('.', ' ')
        return keptBase.ifBlank { "file" } + extension
    }

    /**
     * Bundle member names must be relative and must not contain `..`.
     * Each component is sanitized to a safe single path component.
     */
    fun validateBundleMemberName(name: String): String {
        if (name.isBlank() || name.startsWith("/") || name.startsWith("\\") || name.contains("..") || name.contains("\\")) {
            throw TransferPathException("Bundle member name must be a safe relative path: \"$name\"")
        }
        if (name.contains(':')) {
            throw TransferPathException("Bundle member name must not contain a drive or colon: \"$name\"")
        }
        val parts = name.split('/')
        if (parts.any { it.isBlank() || it == "." || it == ".." }) {
            throw TransferPathException("Bundle member path has an empty or dot segment: \"$name\"")
        }
        if (parts.size > MAX_BUNDLE_COMPONENTS) {
            throw TransferPathException("Bundle member path is too deep: \"$name\"")
        }
        val sanitized = parts.joinToString("/") { sanitizeFileName(it) }
        if (sanitized.length > MAX_BUNDLE_PATH_CHARS) {
            throw TransferPathException("Bundle member path is too long: \"$name\"")
        }
        return sanitized
    }

    fun conflictFreeFile(directory: File, name: String): File {
        val direct = File(directory, name)
        if (!direct.exists()) return direct
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        val extension = if (dot > 0) name.substring(dot) else ""
        for (index in 2..100_000) {
            val candidate = File(directory, "$base ($index)$extension")
            if (!candidate.exists()) return candidate
        }
        throw IOException("Could not find a free conflict name for $name")
    }
}

/** Sends one offered payload from a resume offset in <= 256 KiB chunks. */
object LinkTransferSender {
    fun sendChunks(
        offer: OfferMessage,
        source: PayloadSource,
        startOffset: Long,
        chunkSize: Int = LinkProtocol.DEFAULT_CHUNK_SIZE,
        writeChunk: (offset: Long, data: ByteArray) -> Unit,
    ) {
        if (source.size != offer.size) {
            throw IOException("Payload size ${source.size} does not match offered size ${offer.size}")
        }
        if (startOffset < 0 || startOffset > offer.size) {
            throw LinkProtocolException("resume offset $startOffset is outside offered size ${offer.size}")
        }
        if (chunkSize <= 0 || chunkSize > LinkProtocol.MAX_BINARY_FRAME - LinkProtocol.BINARY_HEADER_BYTES) {
            throw IllegalArgumentException("chunkSize must fit within one binary frame")
        }
        if (startOffset == offer.size) return
        source.openStream().use { stream ->
            skipFully(stream, startOffset)
            var offset = startOffset
            val buffer = ByteArray(chunkSize)
            while (offset < offer.size) {
                val want = minOf(chunkSize.toLong(), offer.size - offset).toInt()
                val data = readFully(stream, want)
                    ?: throw IOException("Payload ended at $offset before offered size ${offer.size}")
                writeChunk(offset, data)
                offset += want
            }
        }
    }

    fun sha256(source: PayloadSource, bufferSize: Int = 64 * 1024): String {
        val digest = MessageDigest.getInstance("SHA-256")
        source.openStream().use { stream ->
            val buffer = ByteArray(bufferSize)
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun skipFully(stream: InputStream, count: Long) {
        var remaining = count
        val scratch = ByteArray(8 * 1024)
        while (remaining > 0) {
            val skipped = stream.skip(remaining)
            if (skipped > 0) {
                remaining -= skipped
            } else {
                val read = stream.read(scratch, 0, minOf(remaining, scratch.size.toLong()).toInt())
                if (read < 0) throw IOException("Payload ended while skipping to resume offset")
                remaining -= read
            }
        }
    }

    private fun readFully(stream: InputStream, count: Int): ByteArray? {
        val out = ByteArray(count)
        var read = 0
        while (read < count) {
            val chunk = stream.read(out, read, count - read)
            if (chunk < 0) return null
            read += chunk
        }
        return out
    }
}

/**
 * Receiver state machine for resumable, checksummed transfers. `.part` and
 * `.part.json` names include the transfer id so concurrent offers for the same
 * file name never write to the same partial file. Begin/complete/cancel are
 * serialized per destination root across receiver instances.
 */
class LinkTransferReceiver(
    private val rootDirectory: File,
    private val maxTransferBytes: Long = LinkInboxLimits.DEFAULT_MAX_TRANSFER_BYTES,
    private val freeSpaceProvider: (File) -> Long = { directory -> usableSpace(directory) },
    private val freeSpaceMarginBytes: Long = LinkInboxLimits.FREE_SPACE_MARGIN_BYTES,
) {
    private data class Active(
        val offer: OfferMessage,
        val directory: File,
        val finalName: String,
        val partFile: File,
        val metaFile: File,
        val acceptedOffset: Long,
        var writtenOffset: Long,
        val handle: RandomAccessFile,
        var handleOpen: Boolean = true,
    )

    private data class Plan(
        val offer: OfferMessage,
        val directory: File,
        val relativeName: String,
        val finalName: String,
        val finalFile: File,
        val partFile: File,
        val metaFile: File,
        val resumeOffset: Long,
        val metaMatches: Boolean,
    )

    private val active = LinkedHashMap<String, Active>()

    /**
     * Completed transfers replayed after a lost `done`: a retried offer with
     * the same transfer id, size and sha256 gets the already committed file
     * back instead of writing a second copy.
     */
    private val replays = HashMap<String, CompletedTransfer>()

    /** Validate path, size cap, and free space without creating files. */
    @Synchronized
    fun preflight(offer: OfferMessage) {
        val root = destinationRoot()
        val lock = lockFor(root)
        lock.lock()
        try {
            checkNotActiveLocked(root, offer.transferId)
            val plan = inspect(offer)
            checkFreeSpace(plan)
        } finally {
            lock.unlock()
        }
    }

    @Synchronized
    fun begin(offer: OfferMessage): BeginTransferResult {
        if (active.containsKey(offer.transferId)) {
            throw LinkProtocolException("transfer ${offer.transferId} is already active")
        }
        val root = destinationRoot()
        val lock = lockFor(root)
        lock.lock()
        try {
            checkNotActiveLocked(root, offer.transferId)
            val plan = inspect(offer)
            if (active.size + replays.size >= MAX_ACTIVE_TRANSFERS) {
                throw TransferLimitException("Too many active transfers on this session")
            }
            // A retry after a lost done reuses the committed file: no second copy,
            // no chunks (the accepted offset is the full size), no rewrite.
            val done = readDoneLocked(offer)
            if (done != null) {
                replays[offer.transferId] = done
                return BeginTransferResult(offer.transferId, offer.size, done.relativePath)
            }
            checkFreeSpace(plan)
            if (!plan.directory.exists() && !plan.directory.mkdirs() && !plan.directory.isDirectory) {
                throw IOException("Could not create inbox directory ${plan.directory.path}")
            }
            if (!plan.metaMatches) {
                plan.partFile.delete()
                plan.metaFile.delete()
            }
            writeMeta(plan.metaFile, offer, plan.finalName)
            val handle = RandomAccessFile(plan.partFile, "rw")
            try {
                handle.setLength(plan.resumeOffset)
                handle.seek(plan.resumeOffset)
            } catch (error: Exception) {
                try {
                    handle.close()
                } catch (_: IOException) {
                    // ignore
                }
                throw error
            }
            active[offer.transferId] = Active(
                offer = offer,
                directory = plan.directory,
                finalName = plan.finalName,
                partFile = plan.partFile,
                metaFile = plan.metaFile,
                acceptedOffset = plan.resumeOffset,
                writtenOffset = plan.resumeOffset,
                handle = handle,
            )
            registryForLocked(root)[offer.transferId] = this
            return BeginTransferResult(
                transferId = offer.transferId,
                acceptedOffset = plan.resumeOffset,
                finalRelativePath = relativePathFor(plan.directory, plan.finalFile),
            )
        } finally {
            lock.unlock()
        }
    }

    private fun inspect(offer: OfferMessage): Plan {
        LinkValidation.requireUuid(offer.transferId, "offer.transferId")
        if (offer.size < 0 || offer.size > maxTransferBytes) {
            throw TransferLimitException(
                "Transfer size ${Formats.bytes(offer.size)} exceeds the ${Formats.bytes(maxTransferBytes)} limit",
            )
        }
        val relativeName: String
        val directory: File
        if (offer.kind == "bundle-member") {
            val bundleId = offer.bundleId ?: throw LinkProtocolException("bundle-member offer requires bundleId")
            LinkValidation.requireUuid(bundleId, "offer.bundleId")
            val sanitized = LinkPaths.validateBundleMemberName(offer.name)
            directory = File(File(rootDirectory, "bundles"), bundleId)
            relativeName = sanitized
        } else {
            directory = rootDirectory
            relativeName = LinkPaths.sanitizeFileName(offer.name)
        }

        // Resolve conflict against completed files only so an existing .part
        // for the same transferId can resume; commit re-checks conflicts.
        val freeFinal = LinkPaths.conflictFreeFile(directory, relativeName)
        val finalName = relativePathBetween(directory, freeFinal)
        val partFile = File(directory, "${offer.transferId}.part")
        val metaFile = File(directory, "${offer.transferId}.part.json")

        var resumeOffset = 0L
        val meta = readMeta(metaFile)
        val metaMatches = meta != null &&
            meta.transferId == offer.transferId &&
            meta.sha256 == offer.sha256 &&
            meta.size == offer.size &&
            meta.kind == offer.kind &&
            meta.bundleId == offer.bundleId &&
            partFile.isFile &&
            partFile.length() <= offer.size
        if (metaMatches) resumeOffset = partFile.length()
        return Plan(
            offer = offer,
            directory = directory,
            relativeName = relativeName,
            finalName = finalName,
            finalFile = freeFinal,
            partFile = partFile,
            metaFile = metaFile,
            resumeOffset = resumeOffset,
            metaMatches = metaMatches,
        )
    }

    private fun checkFreeSpace(plan: Plan) {
        val remaining = (plan.offer.size - plan.resumeOffset).coerceAtLeast(0L)
        val required = if (remaining > Long.MAX_VALUE - freeSpaceMarginBytes) {
            Long.MAX_VALUE
        } else {
            remaining + freeSpaceMarginBytes
        }
        val free = try {
            freeSpaceProvider(plan.directory)
        } catch (_: Exception) {
            0L
        }
        if (free < required) {
            throw TransferLimitException(
                "Not enough free space for ${plan.offer.name}: need ${Formats.bytes(required)}, " +
                    "only ${Formats.bytes(free.coerceAtLeast(0L))} available",
            )
        }
    }

    @Synchronized
    fun writeChunk(transferId: String, offset: Long, data: ByteArray) {
        val transfer = active[transferId]
            ?: throw LinkProtocolException("binary chunk for unknown transfer $transferId")
        if (offset < transfer.acceptedOffset) {
            throw LinkProtocolException("chunk offset $offset is below accepted offset ${transfer.acceptedOffset}")
        }
        if (offset != transfer.writtenOffset) {
            throw LinkProtocolException("chunk offset $offset does not match expected offset ${transfer.writtenOffset}")
        }
        val end = offset + data.size
        if (end > transfer.offer.size) {
            throw LinkProtocolException("chunk exceeds offered size ${transfer.offer.size}")
        }
        transfer.handle.seek(offset)
        transfer.handle.write(data)
        transfer.writtenOffset = end
    }

    @Synchronized
    fun complete(transferId: String, sha256: String): CompletedTransfer {
        val replay = replays[transferId]
        if (replay != null) {
            val normalizedReplay = LinkValidation.normalizeSha256(sha256, "complete.sha256")
            if (normalizedReplay != replay.sha256) {
                throw TransferVerificationException("complete sha256 does not match the completed transfer")
            }
            replays.remove(transferId)
            return replay
        }
        val transfer = active[transferId]
            ?: throw LinkProtocolException("complete for unknown transfer $transferId")
        val root = destinationRoot()
        val lock = lockFor(root)
        lock.lock()
        try {
            try {
                transfer.handle.fd.sync()
            } catch (_: IOException) {
                // sync is best effort; checksum verification below is authoritative.
            }
            closeHandle(transfer)
            val normalizedComplete = LinkValidation.normalizeSha256(sha256, "complete.sha256")
            if (normalizedComplete != transfer.offer.sha256) {
                discardLocked(transfer, root)
                throw TransferVerificationException("complete sha256 does not match the offer")
            }
            if (transfer.partFile.length() != transfer.offer.size) {
                discardLocked(transfer, root)
                throw TransferVerificationException(
                    "received ${transfer.partFile.length()} bytes, expected ${transfer.offer.size}",
                )
            }
            val actual = sha256File(transfer.partFile)
            if (actual != transfer.offer.sha256) {
                discardLocked(transfer, root)
                throw TransferVerificationException("SHA-256 verification failed")
            }
            // Re-check conflicts at commit time; never overwrite an existing file.
            val finalFile = LinkPaths.conflictFreeFile(transfer.directory, transfer.finalName)
            finalFile.parentFile?.mkdirs()
            try {
                Files.move(
                    transfer.partFile.toPath(),
                    finalFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                if (!transfer.partFile.renameTo(finalFile)) {
                    throw IOException("Could not commit received file ${finalFile.name}")
                }
            } catch (_: IOException) {
                if (!transfer.partFile.renameTo(finalFile)) {
                    throw IOException("Could not commit received file ${finalFile.name}")
                }
            }
            transfer.metaFile.delete()
            active.remove(transferId)
            unregisterLocked(root, transferId)
            val completed = CompletedTransfer(
                transferId = transferId,
                file = finalFile,
                relativePath = relativePathFor(transfer.directory, finalFile),
                size = transfer.offer.size,
                sha256 = actual,
            )
            // Recorded under the destination lock, before a retry can begin.
            writeDoneLocked(completed)
            return completed
        } finally {
            lock.unlock()
        }
    }

    @Synchronized
    fun cancel(transferId: String, deletePart: Boolean = true) {
        replays.remove(transferId)
        val transfer = active.remove(transferId) ?: return
        val root = destinationRoot()
        val lock = lockFor(root)
        lock.lock()
        try {
            unregisterLocked(root, transferId)
            closeHandle(transfer)
            if (deletePart) {
                transfer.partFile.delete()
                transfer.metaFile.delete()
            }
        } finally {
            lock.unlock()
        }
    }

    /** Close open handles after a dropped connection while keeping .part for resume. */
    @Synchronized
    fun suspendAll() {
        replays.clear()
        val transfers = active.values.toList()
        if (transfers.isEmpty()) return
        active.clear()
        val root = destinationRoot()
        val lock = lockFor(root)
        lock.lock()
        try {
            for (transfer in transfers) {
                unregisterLocked(root, transfer.offer.transferId)
                try {
                    transfer.handle.fd.sync()
                } catch (_: IOException) {
                    // ignore
                }
                closeHandle(transfer)
            }
        } finally {
            lock.unlock()
        }
    }

    @Synchronized
    fun activeTransferIds(): Set<String> = active.keys.toSet()

    @Synchronized
    fun writtenBytes(transferId: String): Long? = active[transferId]?.writtenOffset

    private data class DoneRecord(
        val transferId: String,
        val sha256: String,
        val size: Long,
        val relativePath: String,
    )

    private fun doneFile(transferId: String): File =
        File(File(rootDirectory, DONE_DIRECTORY), "$transferId.json")

    /**
     * A completed record for this exact offer, if its committed file is still
     * present and unchanged. A stale record is removed so a retry starts over.
     */
    private fun readDoneLocked(offer: OfferMessage): CompletedTransfer? {
        val metaFile = doneFile(offer.transferId)
        if (!metaFile.isFile) return null
        val record = try {
            val root = Json.parse(metaFile.readText()).obj("done record")
            DoneRecord(
                transferId = root.requireString("transferId"),
                sha256 = root.requireString("sha256"),
                size = root.requireLong("size"),
                relativePath = root.requireString("relativePath"),
            )
        } catch (_: Exception) {
            null
        }
        if (record == null ||
            record.transferId != offer.transferId ||
            record.sha256 != offer.sha256 ||
            record.size != offer.size
        ) {
            return null
        }
        val root = destinationRoot()
        val finalFile = try {
            File(rootDirectory, record.relativePath).canonicalFile
        } catch (_: Exception) {
            null
        } ?: run {
            metaFile.delete()
            return null
        }
        if (!finalFile.path.startsWith(root.path + File.separator)) {
            metaFile.delete()
            return null
        }
        if (!finalFile.isFile || finalFile.length() != record.size) {
            // The user deleted or changed the file; never replay a stale path.
            metaFile.delete()
            return null
        }
        return CompletedTransfer(
            transferId = record.transferId,
            file = finalFile,
            relativePath = record.relativePath,
            size = record.size,
            sha256 = record.sha256,
        )
    }

    private fun writeDoneLocked(completed: CompletedTransfer) {
        try {
            val directory = File(rootDirectory, DONE_DIRECTORY)
            if (!directory.exists() && !directory.mkdirs() && !directory.isDirectory) return
            val document = buildJson {
                put("transferId", completed.transferId)
                put("sha256", completed.sha256)
                put("size", jsonLong(completed.size))
                put("relativePath", completed.relativePath)
                put("completedAtMs", jsonLong(System.currentTimeMillis()))
            }
            AtomicFiles.writeAtomic(doneFile(completed.transferId), Json.stringify(document))
        } catch (_: Exception) {
            // Idempotency is best effort; the delivery itself already succeeded.
        }
    }

    private fun destinationRoot(): File = rootDirectory.canonicalFile

    private fun checkNotActiveLocked(root: File, transferId: String) {
        val owner = activeByDestination[root.path]?.get(transferId)
        if (owner != null && owner !== this) {
            throw LinkProtocolException("transfer $transferId is already active on another session")
        }
    }

    private fun registryForLocked(root: File): ConcurrentHashMap<String, LinkTransferReceiver> =
        activeByDestination.computeIfAbsent(root.path) { ConcurrentHashMap<String, LinkTransferReceiver>() }

    private fun unregisterLocked(root: File, transferId: String) {
        val registry = activeByDestination[root.path] ?: return
        registry.remove(transferId, this)
        if (registry.isEmpty()) activeByDestination.remove(root.path, registry)
    }

    private fun closeHandle(transfer: Active) {
        if (!transfer.handleOpen) return
        transfer.handleOpen = false
        try {
            transfer.handle.close()
        } catch (_: IOException) {
            // ignore
        }
    }

    private fun discardLocked(transfer: Active, root: File) {
        active.remove(transfer.offer.transferId)
        unregisterLocked(root, transfer.offer.transferId)
        closeHandle(transfer)
        transfer.partFile.delete()
        transfer.metaFile.delete()
    }

    private fun relativePathFor(directory: File, file: File): String {
        val rootPath = rootDirectory.absoluteFile.toPath().normalize()
        val filePath = file.absoluteFile.toPath().normalize()
        return try {
            rootPath.relativize(filePath).toString().replace(File.separatorChar, '/')
        } catch (_: IllegalArgumentException) {
            file.name
        }
    }

    private fun relativePathBetween(directory: File, file: File): String {
        val dirPath = directory.absoluteFile.toPath().normalize()
        val filePath = file.absoluteFile.toPath().normalize()
        return try {
            dirPath.relativize(filePath).toString().replace(File.separatorChar, '/')
        } catch (_: IllegalArgumentException) {
            file.name
        }
    }

    private data class PartMeta(
        val transferId: String,
        val sha256: String,
        val size: Long,
        val finalName: String,
        val kind: String,
        val bundleId: String?,
    )

    private fun writeMeta(metaFile: File, offer: OfferMessage, finalName: String) {
        val document = buildJson {
            put("transferId", offer.transferId)
            put("sha256", offer.sha256)
            put("size", jsonLong(offer.size))
            put("finalName", finalName)
            offer.bundleId?.let { put("bundleId", it) }
            put("offerName", offer.name)
            put("kind", offer.kind)
        }
        AtomicFiles.writeAtomic(metaFile, Json.stringify(document))
    }

    private fun readMeta(metaFile: File): PartMeta? = try {
        if (!metaFile.isFile) {
            null
        } else {
            val root = Json.parse(metaFile.readText()).obj("part meta")
            PartMeta(
                transferId = root.requireString("transferId"),
                sha256 = root.requireString("sha256"),
                size = root.requireLong("size"),
                finalName = root.optString("finalName") ?: "",
                kind = root.optString("kind") ?: "file",
                bundleId = root.optString("bundleId"),
            )
        }
    } catch (_: Exception) {
        null
    }

    private fun sha256File(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { stream ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    companion object {
        private const val DONE_DIRECTORY = ".done"
        private const val MAX_ACTIVE_TRANSFERS = 8
        private val destinationLocks = ConcurrentHashMap<String, ReentrantLock>()
        private val activeByDestination = ConcurrentHashMap<String, ConcurrentHashMap<String, LinkTransferReceiver>>()

        private fun lockFor(root: File): ReentrantLock =
            destinationLocks.computeIfAbsent(root.canonicalFile.absolutePath) { ReentrantLock() }

        private fun usableSpace(directory: File): Long {
            var current: File? = directory.absoluteFile
            while (current != null && !current.exists()) current = current.parentFile
            return current?.usableSpace ?: 0L
        }

        /**
         * Remove `.part` and `.part.json` files older than [olderThanMs] that do
         * not belong to an active transfer. Returns the number of files removed.
         */
        fun cleanupStaleParts(
            rootDirectory: File,
            olderThanMs: Long = LinkInboxLimits.STALE_PART_AGE_MS,
            nowMs: Long = System.currentTimeMillis(),
        ): Int {
            val root = rootDirectory.canonicalFile
            if (!root.isDirectory) return 0
            val lock = lockFor(root)
            lock.lock()
            try {
                val activeIds = activeByDestination[root.path]?.keys?.concurrentSnapshotSet() ?: emptySet()
                val cutoff = nowMs - olderThanMs
                var removed = 0
                fun visit(directory: File) {
                    val children = directory.listFiles() ?: return
                    for (child in children) {
                        if (child.isDirectory) {
                            visit(child)
                            continue
                        }
                        val name = child.name
                        val transferId = when {
                            name.endsWith(".part.json") -> name.removeSuffix(".part.json")
                            name.endsWith(".part") -> name.removeSuffix(".part")
                            else -> continue
                        }
                        if (transferId in activeIds) continue
                        if (child.lastModified() < cutoff && child.delete()) removed += 1
                    }
                }
                visit(root)
                pruneDoneLedger(root, nowMs)
                if (removed > 0) pruneEmptyDirectories(root)
                return removed
            } finally {
                lock.unlock()
            }
        }

        private fun pruneEmptyDirectories(directory: File) {
            val children = directory.listFiles() ?: return
            for (child in children) {
                if (child.isDirectory) {
                    pruneEmptyDirectories(child)
                    if (child.listFiles()?.isEmpty() == true) child.delete()
                }
            }
        }

        /** Keep the idempotency ledger bounded in age and entries. */
        private fun pruneDoneLedger(root: File, nowMs: Long) {
            val directory = File(root, DONE_DIRECTORY)
            if (!directory.isDirectory) return
            val cutoff = nowMs - LinkInboxLimits.DONE_LEDGER_MAX_AGE_MS
            val entries = directory.listFiles()?.sortedByDescending { it.lastModified() } ?: return
            entries.forEachIndexed { index, file ->
                if (index >= LinkInboxLimits.DONE_LEDGER_MAX_ENTRIES || file.lastModified() < cutoff) {
                    file.delete()
                }
            }
            if (directory.listFiles()?.isEmpty() == true) directory.delete()
        }
    }
}
