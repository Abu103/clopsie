package org.clopsie.app.bridge.redact

import java.text.Normalizer

data class RedactedLine(
    val text: String,
    val counts: Map<String, Int>,
    val truncated: Boolean,
)

data class RedactedText(
    val text: String,
    val counts: Map<String, Int>,
    val lines: Int,
    val truncatedLines: Int,
)

/**
 * Pure on-device redactor used before writing audit entries, log reports, and
 * crash report previews. Line-oriented, bounded to 8 KiB per line, and written
 * with possessive, length-bounded regexes so a hostile log line cannot cause
 * catastrophic backtracking.
 */
class Redactor {
    private var inPem = false
    private val counts = LinkedHashMap<String, Int>()

    fun redactLine(raw: String): RedactedLine {
        counts.clear()
        val original = raw
        var truncated = false
        var line = if (raw.length > MAX_LINE_CHARS) {
            truncated = true
            raw.substring(0, MAX_LINE_CHARS)
        } else {
            raw
        }
        line = try {
            Normalizer.normalize(line, Normalizer.Form.NFKC)
        } catch (_: Exception) {
            line
        }
        if (line.length > MAX_LINE_CHARS) {
            line = line.substring(0, MAX_LINE_CHARS)
            truncated = true
        }

        // Stateful PEM block handling.
        if (inPem) {
            val end = line.contains("-----END")
            addCount("pem")
            val redacted = "[redacted-pem]"
            if (end) inPem = false
            return RedactedLine(redacted, counts.toMap(), truncated || original.length > MAX_LINE_CHARS)
        }
        if (line.contains("-----BEGIN")) {
            addCount("pem")
            val end = line.contains("-----END")
            if (!end) inPem = true
            return RedactedLine("[redacted-pem]", counts.toMap(), truncated)
        }

        // Ordered rules.
        replace(
            line,
            Regex("(?i)([a-z][a-z0-9+.-]{0,20}://)([^/\\s@]{1,256}+)@"),
            "token",
        ) { match -> match.groupValues[1] + "[redacted]@" }
            .let { line = it }

        replace(
            line,
            Regex("(?i)(\\\\\"(?:authorization|x-api-key|api[_-]?key|apikey|password|passwd|pwd|secret|token|access_token|refresh_token|session_id|cookie)\\\\\"\\s*:\\s*\\\\\")([^\"\\\\]{1,4096}+)(\\\\\")"),
            "token",
        ) { match -> match.groupValues[1] + "[redacted]" + match.groupValues[3] }
            .let { line = it }

        replace(
            line,
            Regex("(?i)(\"(?:authorization|x-api-key|api[_-]?key|apikey|password|passwd|pwd|secret|token|access_token|refresh_token|session_id|cookie)\"\\s*:\\s*\")([^\"]{1,4096}+)(\")"),
            "token",
        ) { match -> match.groupValues[1] + "[redacted]" + match.groupValues[3] }
            .let { line = it }

        replace(
            line,
            Regex("(?i)\\b(Bearer|Basic)\\s+([A-Za-z0-9._~+/=-]{4,4096}+)"),
            "token",
        ) { match -> match.groupValues[1] + " [redacted]" }
            .let { line = it }

        replace(
            line,
            Regex("(?i)\\b(authorization|x-api-key|api[_-]?key|apikey|password|passwd|pwd|secret|token|access_token|refresh_token|session_id|cookie)\\b(\\s*[:=]\\s*)(?!\\[redacted)([^\\s,;\"'}]{1,4096}+)"),
            "token",
        ) { match -> match.groupValues[1] + match.groupValues[2] + "[redacted]" }
            .let { line = it }

        replace(
            line,
            Regex("\\bsk-[A-Za-z0-9_-]{10,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\bAIza[0-9A-Za-z_-]{20,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\bgh[pousr]_[A-Za-z0-9]{20,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\bxox[baprs]-[A-Za-z0-9-]{10,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\beyJ[A-Za-z0-9_-]{4,4096}+\\.[A-Za-z0-9_-]{4,4096}+\\.[A-Za-z0-9_-]{4,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\bgithub_pat_[A-Za-z0-9_]{20,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\bnpm_[A-Za-z0-9]{20,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\bhf_[A-Za-z0-9]{20,4096}+"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\b\\d{6,12}:[A-Za-z0-9_-]{30,64}+\\b"),
            "token",
        ) { "[redacted]" }
            .let { line = it }
        replace(
            line,
            Regex("\\b[0-9a-fA-F]{32,4096}+\\b"),
            "token",
        ) { "[redacted]" }
            .let { line = it }

        replace(
            line,
            Regex("[A-Za-z0-9._%+-]{1,128}+@(?:[A-Za-z0-9-]{1,63}+\\.){1,8}[A-Za-z]{2,63}+"),
            "email",
        ) { "[redacted-email]" }
            .let { line = it }

        replace(
            line,
            Regex("\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b"),
            "ip",
        ) { "[redacted-ip]" }
            .let { line = it }

        replace(
            line,
            Regex("(?i)(?<![0-9a-f:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![0-9a-f:])"),
            "ip",
        ) { match ->
            val candidate = match.value
            val colonCount = candidate.count { it == ':' }
            val hasHex = candidate.any { it.isDigit() || (it in 'a'..'f') || (it in 'A'..'F') }
            if (hasHex && (candidate.contains("::") || colonCount >= 7)) "[redacted-ip]" else candidate
        }
            .let { line = it }

        line = replaceNumbers(line)

        replace(
            line,
            Regex("([?&][A-Za-z0-9_.\\-]{1,64}=)([^&#\\s\"]{1,4096}+)"),
            "query",
        ) { match -> match.groupValues[1] + "[redacted-query]" }
            .let { line = it }

        replace(
            line,
            Regex("([a-zA-Z][a-zA-Z0-9+.-]*://[^\\s#]{1,2048}+#)([^\\s\"']{1,4096}+)"),
            "query",
        ) { match -> match.groupValues[1] + "[redacted-query]" }
            .let { line = it }

        replace(
            line,
            Regex("(/storage/emulated/\\d+/|/sdcard/)([^\\s\"'`,;)\\]]{1,4096}+)"),
            "path",
        ) { match -> match.groupValues[1] + "[redacted-path]" }
            .let { line = it }

        replace(
            line,
            Regex("\\b[A-Za-z0-9+/]{64,4096}+={0,2}(?![A-Za-z0-9+/=])"),
            "token",
        ) { "[redacted]" }
            .let { line = it }

        if (line.length > MAX_LINE_CHARS) {
            line = line.substring(0, MAX_LINE_CHARS)
            truncated = true
        }
        return RedactedLine(line, counts.toMap(), truncated)
    }

    fun redactText(text: String): RedactedText {
        val out = StringBuilder()
        val total = LinkedHashMap<String, Int>()
        var lineCount = 0
        var truncatedCount = 0
        val lines = text.split('\n')
        for ((index, line) in lines.withIndex()) {
            val result = redactLine(line)
            if (index > 0) out.append('\n')
            out.append(result.text)
            if (result.truncated) truncatedCount++
            lineCount++
            for ((key, value) in result.counts) {
                total[key] = (total[key] ?: 0) + value
            }
        }
        return RedactedText(out.toString(), total, lineCount, truncatedCount)
    }

    private fun replaceNumbers(line: String): String {
        val regex = Regex("(?<![A-Za-z0-9])\\+?\\d[\\d ()\\-]{8,30}\\d(?![A-Za-z0-9])")
        return regex.replace(line) { match ->
            val digits = match.value.count { it.isDigit() }
            if (digits in 10..19) {
                addCount("number")
                "[redacted-number]"
            } else {
                match.value
            }
        }
    }

    private fun replace(
        input: String,
        regex: Regex,
        category: String,
        transform: (MatchResult) -> String,
    ): String = regex.replace(input) { match ->
        addCount(category)
        transform(match)
    }

    private fun addCount(category: String) {
        counts[category] = (counts[category] ?: 0) + 1
    }

    companion object {
        const val MAX_LINE_CHARS = 8192

        val auditProtectedKeys: Set<String> = setOf(
            "ts", "op", "phase", "result", "errorCode", "backend", "session", "planId", "journalId",
            "id", "pkg", "package", "permission", "appOp", "sha256", "prev", "hash", "feature",
            "state", "type", "version", "code", "uid", "pid", "brokerUid", "backendUid", "codeName",
        )

        fun redactLine(line: String): RedactedLine = Redactor().redactLine(line)

        fun redactText(text: String): RedactedText = Redactor().redactText(text)

        fun redactStructured(key: String?, value: String): String =
            if (key != null && key in auditProtectedKeys) value else Redactor().redactLine(value).text

        fun summarize(counts: Map<String, Int>): String {
            if (counts.isEmpty()) return "Nothing redacted"
            val labels = mapOf(
                "token" to "tokens",
                "email" to "emails",
                "ip" to "IP addresses",
                "number" to "phone/account numbers",
                "query" to "URL queries",
                "path" to "storage paths",
                "pem" to "PEM blocks",
            )
            return counts.entries.joinToString(", ") { (key, value) ->
                "$value ${labels[key] ?: key}"
            }
        }
    }
}
