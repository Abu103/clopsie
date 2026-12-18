package org.clopsie.app.core

import java.security.MessageDigest
import java.text.NumberFormat
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

object Hashes {
    fun sha256Hex(bytes: ByteArray): String =
        sha256Hex(bytes, 0, bytes.size)

    fun sha256Hex(bytes: ByteArray, offset: Int, length: Int): String {
        val digest = MessageDigest.getInstance("SHA-256")
        digest.update(bytes, offset, length)
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}

object Formats {
    fun duration(ms: Long): String {
        val safe = (ms.coerceAtLeast(0)) / 1000
        val hours = safe / 3600
        val minutes = (safe % 3600) / 60
        val seconds = safe % 60
        return if (hours > 0) {
            String.format(Locale.US, "%d:%02d:%02d", hours, minutes, seconds)
        } else {
            String.format(Locale.US, "%02d:%02d", minutes, seconds)
        }
    }

    fun preciseDuration(ms: Long): String {
        val safe = ms.coerceAtLeast(0)
        val hours = safe / 3_600_000
        val minutes = (safe % 3_600_000) / 60_000
        val seconds = (safe % 60_000) / 1000
        val millis = safe % 1000
        return String.format(Locale.US, "%02d:%02d:%02d.%03d", hours, minutes, seconds, millis)
    }

    fun bytes(size: Long): String {
        if (size < 0) return "unknown"
        if (size < 1024) return "$size B"
        val kb = size / 1024.0
        if (kb < 1024) return String.format(Locale.US, "%.1f KiB", kb)
        val mb = kb / 1024.0
        if (mb < 1024) return String.format(Locale.US, "%.1f MiB", mb)
        return String.format(Locale.US, "%.2f GiB", mb / 1024.0)
    }

    fun localDateTime(epochMs: Long): String {
        val format = SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US)
        return format.format(Date(epochMs))
    }

    fun isoUtc(epochMs: Long): String {
        val format = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        format.timeZone = TimeZone.getTimeZone("UTC")
        return format.format(Date(epochMs))
    }

    fun compactTimestamp(epochMs: Long): String {
        val format = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
        return format.format(Date(epochMs))
    }

    fun percent(value: Double): String = String.format(Locale.US, "%.0f%%", value)
}

fun Double.toFixed(digits: Int): String =
    String.format(Locale.US, "%.${digits}f", this)

object NumberFormatting {
    fun integer(value: Long): String = NumberFormat.getIntegerInstance(Locale.US).format(value)
}
