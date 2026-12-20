package org.clopsie.app.bridge

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.GZIPOutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TarGuardTest {
    private data class Entry(val name: String, val type: Char, val data: ByteArray = ByteArray(0))

    private fun tarHeader(name: String, size: Long, type: Char): ByteArray {
        val header = ByteArray(512)
        val nameBytes = name.toByteArray(Charsets.UTF_8)
        require(nameBytes.size <= 100)
        System.arraycopy(nameBytes, 0, header, 0, nameBytes.size)
        writeAscii(header, 100, 8, "0000644")
        writeAscii(header, 108, 8, "0000000")
        writeAscii(header, 116, 8, "0000000")
        writeAscii(header, 124, 12, java.lang.Long.toOctalString(size).padStart(11, '0'))
        writeAscii(header, 136, 12, "00000000000")
        for (i in 148 until 156) header[i] = 0x20
        header[156] = type.code.toByte()
        writeAscii(header, 257, 6, "ustar")
        header[263] = '0'.code.toByte()
        header[264] = '0'.code.toByte()
        var sum = 0
        for (b in header) sum += b.toInt() and 0xFF
        writeAscii(header, 148, 7, java.lang.Long.toOctalString(sum.toLong()).padStart(6, '0'))
        header[154] = 0
        header[155] = 0x20
        return header
    }

    private fun writeAscii(target: ByteArray, offset: Int, length: Int, text: String) {
        val bytes = text.toByteArray(Charsets.US_ASCII)
        System.arraycopy(bytes, 0, target, offset, minOf(bytes.size, length))
    }

    private fun buildTar(entries: List<Entry>): ByteArray {
        val out = ByteArrayOutputStream()
        for (entry in entries) {
            out.write(tarHeader(entry.name, entry.data.size.toLong(), entry.type))
            if (entry.data.isNotEmpty()) {
                out.write(entry.data)
                val pad = (512 - (entry.data.size % 512)) % 512
                if (pad > 0) out.write(ByteArray(pad))
            }
        }
        out.write(ByteArray(1024))
        return out.toByteArray()
    }

    private fun gzip(bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(bytes) }
        return out.toByteArray()
    }

    private fun paxRecord(key: String, value: String): ByteArray {
        val body = " $key=$value\n"
        var length = body.length + 1
        while (length != body.length + length.toString().length) {
            length = body.length + length.toString().length
        }
        return "$length$body".toByteArray(Charsets.US_ASCII)
    }

    @Test
    fun paxSizeRecordAppliesToTheNextEntryAndPadsFromTheHeaderSize() {
        val pax = paxRecord("size", "600")
        val tar = ByteArrayOutputStream()
        tar.write(tarHeader("com.example.app/x", pax.size.toLong(), 'x'))
        tar.write(pax)
        tar.write(ByteArray((512 - pax.size % 512) % 512))
        // Header claims 100 bytes but the PAX size record says 600.
        tar.write(tarHeader("com.example.app/big", 100, '0'))
        tar.write(ByteArray(600) { 1 })
        tar.write(ByteArray((512 - 600 % 512) % 512))
        tar.write(ByteArray(1024))

        val result = TarGuard.scanGzip(
            ByteArrayInputStream(gzip(tar.toByteArray())),
            TarPolicy("com.example.app"),
        )
        assertEquals(1, result.entries.size)
        assertEquals(600L, result.entries[0].size)
        assertEquals(600L, result.fileBytes)
    }

    @Test
    fun paxSizeRecordMustBeNonNegative() {
        assertCode("BAD_SIZE", archive(Entry("com.example.app/x", 'x', paxRecord("size", "-1"))))
    }

    private fun archive(vararg entries: Entry): ByteArray = gzip(buildTar(entries.toList()))

    private fun assertCode(expected: String, bytes: ByteArray, policy: TarPolicy = TarPolicy("com.example.app")) {
        val error = assertThrows(TarGuardException::class.java) {
            TarGuard.scanGzip(ByteArrayInputStream(bytes), policy)
        }
        assertEquals(expected, error.code)
    }

    @Test
    fun acceptsRegularFilesAndDirectoriesUnderPackage() {
        val payload = "hello restore".toByteArray()
        val result = TarGuard.scanGzip(
            ByteArrayInputStream(
                archive(
                    Entry("com.example.app/", '5'),
                    Entry("com.example.app/files/", '5'),
                    Entry("com.example.app/files/a.txt", '0', payload),
                ),
            ),
            TarPolicy("com.example.app"),
        )
        assertEquals(3, result.entries.size)
        assertEquals(2, result.directoryCount)
        assertEquals(1, result.fileCount)
        assertEquals(payload.size.toLong(), result.fileBytes)
        assertTrue(result.decompressedBytes > result.fileBytes)
        assertEquals("com.example.app/files/a.txt", result.entries.last().path)
        assertFalse(result.entries.last().isDirectory)
    }

    @Test
    fun rejectsTraversalAbsoluteAndOutsidePackage() {
        val good = byteArrayOf(1)
        assertCode("ABSOLUTE_PATH", archive(Entry("/data/user/0/com.example.app/x", '0', good)))
        assertCode("PATH_TRAVERSAL", archive(Entry("com.example.app/../evil", '0', good)))
        assertCode("PATH_TRAVERSAL", archive(Entry("com.example.app/./x", '0', good)))
        assertCode("OUTSIDE_PACKAGE", archive(Entry("com.other.app/x", '0', good)))
        assertCode("BAD_NAME", archive(Entry("com.example.app\\x", '0', good)))
        assertThrows(TarGuardException::class.java) {
            TarGuard.normalizeAndValidatePath("com.example.app//x", "com.example.app")
        }
        assertThrows(TarGuardException::class.java) {
            TarGuard.normalizeAndValidatePath("com.example.app/bad\nname", "com.example.app")
        }
    }

    @Test
    fun rejectsLinksDevicesFifosSparseAndUnknownTypes() {
        assertCode("FORBIDDEN_LINK", archive(Entry("com.example.app/link", '2')))
        assertCode("FORBIDDEN_LINK", archive(Entry("com.example.app/hard", '1')))
        assertCode("FORBIDDEN_DEVICE", archive(Entry("com.example.app/dev", '3')))
        assertCode("FORBIDDEN_DEVICE", archive(Entry("com.example.app/blk", '4')))
        assertCode("FORBIDDEN_FIFO", archive(Entry("com.example.app/fifo", '6')))
        assertCode("FORBIDDEN_SPARSE", archive(Entry("com.example.app/sparse", 'S')))
        assertCode("FORBIDDEN_TYPE", archive(Entry("com.example.app/weird", 'Z')))
    }

    @Test
    fun rejectsDuplicatesTooManyEntriesAndOversizedExpansion() {
        assertCode(
            "DUPLICATE_ENTRY",
            archive(
                Entry("com.example.app/x", '0', byteArrayOf(1)),
                Entry("com.example.app/x", '0', byteArrayOf(2)),
            ),
        )
        assertCode(
            "TOO_MANY_ENTRIES",
            archive(
                Entry("com.example.app/a", '0', byteArrayOf(1)),
                Entry("com.example.app/b", '0', byteArrayOf(2)),
            ),
            TarPolicy("com.example.app", maxEntries = 1),
        )
        assertCode(
            "DECOMPRESSED_LIMIT",
            archive(Entry("com.example.app/big", '0', ByteArray(4096) { 7 })),
            TarPolicy("com.example.app", maxDecompressedBytes = 1024),
        )
        assertCode(
            "FILE_TOO_LARGE",
            archive(Entry("com.example.app/big", '0', ByteArray(2000))),
            TarPolicy("com.example.app", maxFileBytes = 1000),
        )
    }

    @Test
    fun rejectsBadGzipBadChecksumTruncatedAndTrailingGarbage() {
        assertCode("BAD_GZIP", "not gzip".toByteArray())
        val tar = buildTar(listOf(Entry("com.example.app/x", '0', byteArrayOf(1))))
        val corrupted = tar.copyOf()
        corrupted[0] = (corrupted[0].toInt() xor 0x01).toByte()
        assertCode("BAD_CHECKSUM", gzip(corrupted))
        assertCode("TRUNCATED", gzip(tar.copyOfRange(0, 512 + 10)))
        val trailing = tar + ByteArray(512) { 0x41 }
        assertCode("TRAILING_GARBAGE", gzip(trailing))
    }
}
