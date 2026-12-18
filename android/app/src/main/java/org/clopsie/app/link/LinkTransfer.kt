package org.clopsie.app.link

import org.clopsie.app.core.Hashes
import org.clopsie.app.core.Json
import org.clopsie.app.core.buildJson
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
        return cleaned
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
        return parts.joinToString("/") { sanitizeFileName(it) }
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
 * Receiver state machine for resumable, checksummed transfers. Each session
 * owns a receiver; `.part` files and `.part.json` metadata stay on disk after a
 * dropped connection so a later offer with the same transferId resumes.
 */
class LinkTransferReceiver(private val rootDirectory: File) {
    private data class Active(
        val offer: OfferMessage,
        val directory: File,
        val finalName: String,
        val partFile: File,
        val metaFile: File,
        val acceptedOffset: Long,
        var writtenOffset: Long,
        val handle: RandomAccessFile,
    )

    private val active = LinkedHashMap<String, Active>()

    fun begin(offer: OfferMessage): BeginTransferResult {
        if (active.containsKey(offer.transferId)) {
            throw LinkProtocolException("transfer ${offer.transferId} is already active")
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
        directory.mkdirs()

        // Resolve conflict against completed files only so an existing .part
        // for the same final name can resume.
        val freeFinal = LinkPaths.conflictFreeFile(directory, relativeName)
        val finalName = relativePathBetween(directory, freeFinal)
        val partFile = File(directory, "$finalName.part")
        val metaFile = File(directory, "$finalName.part.json")
        partFile.parentFile?.mkdirs()

        var resumeOffset = 0L
        val metaMatches = readMeta(metaFile)?.let { meta ->
            meta.transferId == offer.transferId &&
                meta.sha256 == offer.sha256 &&
                meta.size == offer.size &&
                meta.finalName == finalName
        } ?: false
        if (metaMatches && partFile.isFile && partFile.length() <= offer.size) {
            resumeOffset = partFile.length()
        } else {
            partFile.delete()
            metaFile.delete()
        }

        writeMeta(metaFile, offer, finalName)
        val handle = RandomAccessFile(partFile, "rw")
        handle.setLength(resumeOffset)
        handle.seek(resumeOffset)
        active[offer.transferId] = Active(
            offer = offer,
            directory = directory,
            finalName = finalName,
            partFile = partFile,
            metaFile = metaFile,
            acceptedOffset = resumeOffset,
            writtenOffset = resumeOffset,
            handle = handle,
        )
        return BeginTransferResult(
            transferId = offer.transferId,
            acceptedOffset = resumeOffset,
            finalRelativePath = relativePathFor(directory, freeFinal),
        )
    }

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

    fun complete(transferId: String, sha256: String): CompletedTransfer {
        val transfer = active[transferId]
            ?: throw LinkProtocolException("complete for unknown transfer $transferId")
        try {
            transfer.handle.fd.sync()
        } catch (_: IOException) {
            // sync is best effort; checksum verification below is authoritative.
        }
        transfer.handle.close()
        val normalizedComplete = LinkValidation.normalizeSha256(sha256, "complete.sha256")
        if (normalizedComplete != transfer.offer.sha256) {
            discard(transfer)
            throw TransferVerificationException("complete sha256 does not match the offer")
        }
        if (transfer.partFile.length() != transfer.offer.size) {
            discard(transfer)
            throw TransferVerificationException(
                "received ${transfer.partFile.length()} bytes, expected ${transfer.offer.size}",
            )
        }
        val actual = sha256File(transfer.partFile)
        if (actual != transfer.offer.sha256) {
            discard(transfer)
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
        return CompletedTransfer(
            transferId = transferId,
            file = finalFile,
            relativePath = relativePathFor(transfer.directory, finalFile),
            size = transfer.offer.size,
            sha256 = actual,
        )
    }

    fun cancel(transferId: String, deletePart: Boolean = true) {
        val transfer = active.remove(transferId) ?: return
        try {
            transfer.handle.close()
        } catch (_: IOException) {
            // ignore
        }
        if (deletePart) {
            transfer.partFile.delete()
            transfer.metaFile.delete()
        }
    }

    /** Close open handles after a dropped connection while keeping .part for resume. */
    fun suspendAll() {
        val transfers = active.values.toList()
        active.clear()
        for (transfer in transfers) {
            try {
                transfer.handle.fd.sync()
            } catch (_: IOException) {
                // ignore
            }
            try {
                transfer.handle.close()
            } catch (_: IOException) {
                // ignore
            }
        }
    }

    fun activeTransferIds(): Set<String> = active.keys.toSet()

    fun writtenBytes(transferId: String): Long? = active[transferId]?.writtenOffset

    private fun discard(transfer: Active) {
        active.remove(transfer.offer.transferId)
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
        metaFile.writeText(Json.stringify(document))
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
                finalName = root.requireString("finalName"),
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
}
