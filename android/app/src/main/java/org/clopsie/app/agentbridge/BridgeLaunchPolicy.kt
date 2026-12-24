package org.clopsie.app.agentbridge

import java.net.URI
import java.util.Locale

/**
 * Pure-JVM v1.2 action policy mirrored from
 * `packages/agent-bridge/src/action-policy.ts`: launchApp package validation,
 * openUrl validation with scheme canonicalization, notificationShade mode
 * validation, and URL-to-origin summary redaction.
 *
 * No Android imports, so every rule runs in JVM tests. Host validation uses
 * [URI.host], which rejects non-ASCII hosts, malformed labels, and non-numeric
 * ports; this is deliberately stricter than a plain string parse and keeps the
 * phone-side allowlist closed.
 */
object BridgeLaunchPolicy {
    val PACKAGE_PATTERN: Regex = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")
    val SHADE_MODES: Set<String> = setOf("open", "dismiss")
    const val INVALID_URL_MARKER = "(invalid URL)"

    /** True when [value] is a dotted Android package name within the contract bound. */
    fun isValidPackageName(value: String): Boolean =
        value.length in 1..BridgeProtocol.MAX_LAUNCH_PACKAGE_CHARS && PACKAGE_PATTERN.matches(value)

    /** True when [value] is one of the two notificationShade modes. */
    fun isValidShadeMode(value: String): Boolean = value in SHADE_MODES

    /** Whitespace, C0/C1 control characters, backslash, and BOM are never valid in a URL. */
    private fun hasForbiddenUrlChar(value: String): Boolean {
        for (ch in value) {
            if (ch == '\\') return true
            if (ch.code <= 0x1F || ch.code in 0x7F..0x9F) return true
            if (Character.isWhitespace(ch) || Character.isSpaceChar(ch)) return true
            if (ch == '\uFEFF') return true
        }
        return false
    }

    /**
     * Validates an openUrl value: 1-2048 chars, an absolute http or https URL
     * with a non-empty host, no userinfo, and no whitespace, control characters,
     * or backslash. Returns the URL with the scheme lowercased, or null when
     * invalid.
     */
    fun validateUrl(value: String): String? {
        if (value.isEmpty() || value.length > BridgeProtocol.MAX_URL_CHARS) return null
        if (hasForbiddenUrlChar(value)) return null
        val uri = try {
            URI(value)
        } catch (_: Exception) {
            return null
        }
        val rawScheme = uri.scheme ?: return null
        val scheme = rawScheme.lowercase(Locale.ROOT)
        if (scheme != "http" && scheme != "https") return null
        val authority = uri.rawAuthority ?: return null
        if (uri.rawUserInfo != null || authority.contains('@')) return null
        val host = uri.host
        if (host.isNullOrBlank()) return null
        val port = uri.port
        if (port != -1 && (port < 0 || port > 65535)) return null
        if (value.length <= rawScheme.length || value[rawScheme.length] != ':') return null
        return scheme + value.substring(rawScheme.length)
    }

    fun isValidUrl(value: String): Boolean = validateUrl(value) != null

    /**
     * Reduces a URL to its origin (scheme://host[:port]) for logs and summaries.
     * Path, query, fragment, and any userinfo are dropped; invalid or non-http(s)
     * values never echo back and return a fixed marker.
     */
    fun redactUrlToOrigin(value: String): String {
        val uri = try {
            URI(value)
        } catch (_: Exception) {
            return INVALID_URL_MARKER
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return INVALID_URL_MARKER
        if (scheme != "http" && scheme != "https") return INVALID_URL_MARKER
        val host = uri.host?.takeIf { it.isNotBlank() } ?: return INVALID_URL_MARKER
        val port = uri.port
        if (port != -1 && (port < 0 || port > 65535)) return INVALID_URL_MARKER
        val lowercaseHost = host.lowercase(Locale.ROOT)
        val defaultPort = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
        val authority = if (port == -1 || defaultPort) lowercaseHost else "$lowercaseHost:$port"
        return "$scheme://$authority"
    }
}
