package org.clopsie.app.bridge

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FilterInputStream
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.zip.GZIPInputStream

class TarGuardException(val code: String, message: String) : Exception(message)

data class TarPolicy(
    val packageName: String,
    val maxDecompressedBytes: Long = 4L * 1024 * 1024 * 1024,
    val maxCompressedBytes: Long = 4L * 1024 * 1024 * 1024,
    val maxEntries: Int = 200_000,
    val maxFileBytes: Long = 2L * 1024 * 1024 * 1024,
)

data class TarEntryInfo(
    val path: String,
    val isDirectory: Boolean,
    val size: Long,
)

data class TarScanResult(
    val entries: List<TarEntryInfo>,
    val fileBytes: Long,
    val decompressedBytes: Long,
    val fileCount: Int,
    val directoryCount: Int,
)

/**
 * Validates a gzip+tar archive before extraction. Rejects absolute paths, any
 * `..` or `.` segment, paths outside `<package>/`, symlinks, hardlinks,
 * devices, FIFOs, sparse entries, duplicate entries, oversized files, too many
 * entries, and decompression bombs. Counts decompressed bytes during the pass.
 */
object TarGuard {
    private const val BLOCK = 512

    fun scanGzip(file: File, policy: TarPolicy): TarScanResult {
        FileInputStream(file).use { raw ->
            return scanGzip(raw, policy)
        }
    }

    fun scanGzip(rawInput: InputStream, policy: TarPolicy): TarScanResult {
        val compressed = CountingInputStream(rawInput, policy.maxCompressedBytes, "COMPRESSED_LIMIT")
        val gzip = try {
            GZIPInputStream(compressed, 32 * 1024)
        } catch (error: IOException) {
            throw TarGuardException("BAD_GZIP", "Archive is not a valid gzip stream.")
        }
        val input = CountingInputStream(gzip, policy.maxDecompressedBytes, "DECOMPRESSED_LIMIT")
        return try {
            parseTar(input, policy, input)
        } catch (error: TarGuardException) {
            throw error
        } catch (error: IOException) {
            throw TarGuardException("BAD_ARCHIVE", error.message ?: "Could not read archive.")
        }
    }

    private fun parseTar(
        input: CountingInputStream,
        policy: TarPolicy,
        counter: CountingInputStream,
    ): TarScanResult {
        val entries = ArrayList<TarEntryInfo>()
        val seen = HashSet<String>()
        var fileBytes = 0L
        var fileCount = 0
        var dirCount = 0
        var pendingPaxPath: String? = null
        var pendingPaxSize: Long? = null
        var pendingLongName: String? = null
        val packageName = policy.packageName

        while (true) {
            val block = readBlock(input) ?: throw TarGuardException("TRUNCATED", "Archive ended without a tar end marker.")
            if (block.all { it.toInt() == 0 }) {
                drainZeros(input)
                break
            }
            verifyChecksum(block)
            var size = parseOctal(block, 124, 12)
            val typeFlag = block[156].toInt().toChar()
            val name = readHeaderString(block, 0, 100)
            val prefix = readHeaderString(block, 345, 155)
            val magic = readHeaderString(block, 257, 6)

            when (typeFlag) {
                'x' -> {
                    // The PAX payload length comes from this header, never from
                    // the PAX "size" record: that record describes the next entry.
                    val payload = readPayload(input, size, policy)
                    val parsed = parsePax(payload)
                    parsed["path"]?.let { pendingPaxPath = it }
                    if (parsed.containsKey("linkpath")) {
                        throw TarGuardException("FORBIDDEN_LINK", "PAX linkpath entries are not allowed.")
                    }
                    parsed["size"]?.let { rawSize ->
                        val paxSize = rawSize.toLongOrNull()
                            ?: throw TarGuardException("BAD_SIZE", "Invalid PAX size.")
                        if (paxSize < 0) throw TarGuardException("BAD_SIZE", "Invalid PAX size.")
                        pendingPaxSize = paxSize
                    }
                    skipPadding(input, size)
                    continue
                }
                'g' -> throw TarGuardException("UNSUPPORTED_METADATA", "Global PAX headers are not supported.")
                'L' -> {
                    val payload = readPayload(input, size, policy)
                    val end = payload.indexOf(0.toByte())
                    val raw = if (end >= 0) payload.copyOfRange(0, end) else payload
                    pendingLongName = decodeUtf8(raw)
                    skipPadding(input, size)
                    continue
                }
                'K' -> throw TarGuardException("FORBIDDEN_LINK", "GNU long link entries are not allowed.")
                '0', '\u0000', '5' -> Unit
                '1', '2' -> throw TarGuardException("FORBIDDEN_LINK", "Links are not allowed in restore archives.")
                '3', '4' -> throw TarGuardException("FORBIDDEN_DEVICE", "Device nodes are not allowed.")
                '6' -> throw TarGuardException("FORBIDDEN_FIFO", "FIFOs are not allowed.")
                'S' -> throw TarGuardException("FORBIDDEN_SPARSE", "Sparse files are not allowed.")
                else -> throw TarGuardException("FORBIDDEN_TYPE", "Unsupported tar entry type '$typeFlag'.")
            }

            // A PAX size record describes the next real entry and overrides its
            // header size for both accounting and padding.
            pendingPaxSize?.let { paxSize ->
                size = paxSize
                pendingPaxSize = null
            }

            val rawName = pendingLongName ?: pendingPaxPath ?: if (
                prefix.isNotEmpty() && !name.startsWith("/")
            ) {
                "$prefix/$name"
            } else {
                name
            }
            pendingLongName = null
            pendingPaxPath = null
            if (rawName.isEmpty()) throw TarGuardException("BAD_NAME", "Empty entry name.")
            val isDirectory = typeFlag == '5' || rawName.endsWith("/")
            if (rawName.any { it == '\u0000' || it == '\n' || it == '\r' }) {
                throw TarGuardException("BAD_NAME", "Entry name contains a control character.")
            }
            val normalized = normalizeAndValidatePath(rawName, packageName)
            if (!seen.add(normalized)) {
                throw TarGuardException("DUPLICATE_ENTRY", "Duplicate archive entry: $normalized")
            }
            if (entries.size >= policy.maxEntries) {
                throw TarGuardException("TOO_MANY_ENTRIES", "Archive has too many entries.")
            }
            if (isDirectory && size != 0L) {
                throw TarGuardException("INVALID_DIR_SIZE", "Directory entry has a non-zero size.")
            }
            if (!isDirectory) {
                if (size < 0 || size > policy.maxFileBytes) {
                    throw TarGuardException("FILE_TOO_LARGE", "Archive entry is too large.")
                }
                if (fileBytes > policy.maxDecompressedBytes - size) {
                    throw TarGuardException("DECOMPRESSED_LIMIT", "Archive expands beyond the configured limit.")
                }
                fileBytes += size
                fileCount++
            } else {
                dirCount++
            }
            entries.add(TarEntryInfo(normalized, isDirectory, size))
            if (isDirectory) {
                // Directory headers carry no payload.
                if (size > 0) skipData(input, size)
            } else {
                skipData(input, size)
            }
            if (!isDirectory) {
                skipPadding(input, size)
            }
            if (counter.count > policy.maxDecompressedBytes) {
                throw TarGuardException("DECOMPRESSED_LIMIT", "Archive expands beyond the configured limit.")
            }
            if (magic.isNotEmpty() && !magic.startsWith("ustar")) {
                // Tolerate v7 tar headers; structural checks already passed.
            }
        }
        return TarScanResult(
            entries = entries,
            fileBytes = fileBytes,
            decompressedBytes = counter.count,
            fileCount = fileCount,
            directoryCount = dirCount,
        )
    }

    fun normalizeAndValidatePath(rawName: String, packageName: String): String {
        if (rawName.any { it == '\u0000' || it == '\n' || it == '\r' }) {
            throw TarGuardException("BAD_NAME", "Entry name contains a control character.")
        }
        if (rawName.startsWith("/")) throw TarGuardException("ABSOLUTE_PATH", "Absolute paths are not allowed.")
        if (rawName.contains('\\')) throw TarGuardException("BAD_NAME", "Backslash is not allowed in archive paths.")
        val stripped = rawName.trimEnd('/')
        if (stripped.isEmpty()) throw TarGuardException("BAD_NAME", "Empty entry name.")
        val segments = stripped.split('/')
        for (segment in segments) {
            if (segment.isEmpty() || segment == "." || segment == "..") {
                throw TarGuardException("PATH_TRAVERSAL", "Archive path contains an unsafe segment.")
            }
        }
        if (segments[0] != packageName) {
            throw TarGuardException("OUTSIDE_PACKAGE", "Archive entries must be under $packageName/.")
        }
        return segments.joinToString("/")
    }

    private fun readBlock(input: InputStream): ByteArray? {
        val buffer = ByteArray(BLOCK)
        var offset = 0
        while (offset < BLOCK) {
            val read = input.read(buffer, offset, BLOCK - offset)
            if (read < 0) {
                if (offset == 0) return null
                throw TarGuardException("TRUNCATED", "Truncated tar header.")
            }
            offset += read
        }
        return buffer
    }

    private fun verifyChecksum(block: ByteArray) {
        val stored = try {
            parseOctal(block, 148, 8)
        } catch (_: TarGuardException) {
            throw TarGuardException("BAD_CHECKSUM", "Invalid tar header checksum field.")
        }
        var unsigned = 0L
        var signed = 0L
        for (i in block.indices) {
            val value = if (i in 148..155) 0x20 else block[i].toInt() and 0xFF
            unsigned += value
            val s = if (i in 148..155) 0x20 else block[i].toInt()
            signed += s
        }
        if (stored != unsigned && stored != signed) {
            throw TarGuardException("BAD_CHECKSUM", "Tar header checksum mismatch.")
        }
    }

    private fun parseOctal(block: ByteArray, offset: Int, length: Int): Long {
        var first = offset
        val end = offset + length
        while (first < end && (block[first].toInt() == 0 || block[first].toInt() == 0x20)) first++
        if (first >= end) return 0L
        if (block[first].toInt() and 0x80 != 0) {
            throw TarGuardException("BAD_SIZE", "Base-256 numbers are not supported.")
        }
        var value = 0L
        var digits = 0
        var i = first
        while (i < end) {
            val b = block[i].toInt() and 0xFF
            if (b == 0 || b == 0x20) break
            if (b < '0'.code || b > '7'.code) throw TarGuardException("BAD_SIZE", "Invalid octal number.")
            if (value > (Long.MAX_VALUE - 7) / 8) throw TarGuardException("BAD_SIZE", "Octal number overflow.")
            value = value * 8 + (b - '0'.code)
            digits++
            i++
        }
        if (digits == 0) return 0L
        return value
    }

    private fun readHeaderString(block: ByteArray, offset: Int, length: Int): String {
        var end = offset
        val max = offset + length
        while (end < max && block[end].toInt() != 0) end++
        return decodeUtf8(block.copyOfRange(offset, end)).trim()
    }

    private fun decodeUtf8(bytes: ByteArray): String {
        val decoder = StandardCharsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            decoder.decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: Exception) {
            throw TarGuardException("BAD_ENCODING", "Archive entry name is not valid UTF-8.")
        }
    }

    private fun readPayload(input: InputStream, size: Long, policy: TarPolicy): ByteArray {
        if (size < 0 || size > 1024L * 1024) throw TarGuardException("BAD_METADATA", "Archive metadata entry is too large.")
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        var remaining = size
        while (remaining > 0) {
            val chunk = minOf(remaining, buffer.size.toLong()).toInt()
            val read = input.read(buffer, 0, chunk)
            if (read < 0) throw TarGuardException("TRUNCATED", "Truncated tar metadata entry.")
            out.write(buffer, 0, read)
            remaining -= read
        }
        return out.toByteArray()
    }

    private fun skipData(input: InputStream, size: Long) {
        val buffer = ByteArray(16 * 1024)
        var remaining = size
        while (remaining > 0) {
            val chunk = minOf(remaining, buffer.size.toLong()).toInt()
            val read = input.read(buffer, 0, chunk)
            if (read < 0) throw TarGuardException("TRUNCATED", "Truncated tar entry data.")
            remaining -= read
        }
    }

    private fun skipPadding(input: InputStream, size: Long) {
        val remainder = (size % BLOCK).toInt()
        if (remainder == 0) return
        skipData(input, (BLOCK - remainder).toLong())
    }

    private fun parsePax(payload: ByteArray): Map<String, String> {
        val result = LinkedHashMap<String, String>()
        var index = 0
        while (index < payload.size) {
            var space = index
            while (space < payload.size && payload[space] != ' '.code.toByte()) space++
            if (space >= payload.size) throw TarGuardException("BAD_PAX", "Invalid PAX record.")
            val length = String(payload, index, space - index, StandardCharsets.US_ASCII).toIntOrNull()
                ?: throw TarGuardException("BAD_PAX", "Invalid PAX record length.")
            if (length <= 0 || index + length > payload.size) {
                throw TarGuardException("BAD_PAX", "PAX record length out of range.")
            }
            val record = String(payload, space + 1, index + length - space - 2, StandardCharsets.UTF_8)
            val equals = record.indexOf('=')
            if (equals <= 0) throw TarGuardException("BAD_PAX", "Invalid PAX key/value.")
            result[record.substring(0, equals)] = record.substring(equals + 1)
            index += length
        }
        return result
    }

    private fun drainZeros(input: InputStream) {
        val buffer = ByteArray(16 * 1024)
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            for (i in 0 until read) {
                if (buffer[i].toInt() != 0) {
                    throw TarGuardException("TRAILING_GARBAGE", "Non-zero data follows the tar end marker.")
                }
            }
        }
    }

    private class CountingInputStream(
        input: InputStream,
        private val limit: Long,
        private val code: String,
    ) : FilterInputStream(input) {
        var count: Long = 0L
            private set

        override fun read(): Int {
            val value = super.read()
            if (value >= 0) add(1)
            return value
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            val read = super.read(b, off, len)
            if (read > 0) add(read.toLong())
            return read
        }

        override fun skip(n: Long): Long {
            val skipped = super.skip(n)
            if (skipped > 0) add(skipped)
            return skipped
        }

        private fun add(amount: Long) {
            if (count > limit - amount) {
                throw TarGuardException(code, "Archive exceeds the configured byte limit.")
            }
            count += amount
        }
    }
}
