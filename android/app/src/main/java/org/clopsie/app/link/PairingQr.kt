package org.clopsie.app.link

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.util.Base64

/** Pairing QR payload matching packages/link-core/src/qr.ts. */
data class PairingQrPayload(
    val version: Int = 1,
    val host: String,
    val port: Int,
    val fingerprint: String,
    val secret: String,
    val transport: String? = null,
    val id: String? = null,
    val name: String? = null,
)

class PairingQrException(message: String) : Exception(message)

object PairingQr {
    const val SCHEME = "clopsie"
    const val VERSION = 1
    private const val MIN_SECRET_BYTES = 16
    private val SECRET_PATTERN = Regex("^[A-Za-z0-9_-]+={0,2}$")

    fun parse(input: String): PairingQrPayload {
        val trimmed = input.trim()
        if (trimmed.isEmpty()) throw PairingQrException("pairing QR payload is empty")
        if (trimmed.startsWith("{")) {
            val root = try {
                org.clopsie.app.core.Json.parse(trimmed)
            } catch (error: Exception) {
                throw PairingQrException("pairing QR JSON is malformed: ${error.message}")
            }
            val obj = root as? org.clopsie.app.core.JsonValue.Obj
                ?: throw PairingQrException("pairing QR JSON must be an object")
            return normalize(parseJsonFields(obj))
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            throw PairingQrException("pairing QR payload is not a valid URI")
        }
        if (!uri.scheme.equals(SCHEME, ignoreCase = true)) {
            throw PairingQrException("pairing QR URI must use the $SCHEME:// scheme")
        }
        if (!uri.userInfo.isNullOrEmpty()) {
            throw PairingQrException("pairing QR URI must not contain credentials")
        }
        val authority = uri.host ?: uri.rawAuthority ?: ""
        if (authority.isNotEmpty() && !authority.equals("pair", ignoreCase = true)) {
            throw PairingQrException("pairing QR URI must target clopsie://pair")
        }
        val path = uri.path ?: ""
        if (path.isNotEmpty() && path != "/" && path != "/v1" && path != "/v$VERSION") {
            throw PairingQrException("unsupported pairing QR URI path: $path")
        }
        val params = parseQuery(uri.rawQuery ?: "")
        val raw = mapOf(
            "version" to (params["v"] ?: params["version"]),
            "host" to params["host"],
            "port" to params["port"],
            "fingerprint" to (params["fp"] ?: params["fingerprint"]),
            "secret" to params["secret"],
            "transport" to params["transport"],
            "id" to params["id"],
            "name" to params["name"],
        )
        if (raw["host"] == null) throw PairingQrException("pairing QR payload is missing host")
        if (raw["secret"] == null) throw PairingQrException("pairing QR payload is missing secret")
        if (raw["fingerprint"] == null) throw PairingQrException("pairing QR payload is missing fingerprint")
        return normalize(raw)
    }

    fun encode(payload: PairingQrPayload): String {
        val normalized = normalize(
            mapOf(
                "version" to payload.version.toString(),
                "host" to payload.host,
                "port" to payload.port.toString(),
                "fingerprint" to payload.fingerprint,
                "secret" to payload.secret,
                "transport" to payload.transport,
                "id" to payload.id,
                "name" to payload.name,
            ),
        )
        val query = ArrayList<String>()
        query.add("v=$VERSION")
        query.add("host=${URLEncoder.encode(normalized.host, "UTF-8").replace("+", "%20")}")
        query.add("port=${normalized.port}")
        query.add("fp=${normalized.fingerprint}")
        query.add("secret=${URLEncoder.encode(normalized.secret, "UTF-8").replace("+", "%20")}")
        normalized.transport?.let { query.add("transport=$it") }
        normalized.id?.let { query.add("id=${URLEncoder.encode(it, "UTF-8").replace("+", "%20")}") }
        normalized.name?.let { query.add("name=${URLEncoder.encode(it, "UTF-8").replace("+", "%20")}") }
        return "$SCHEME://pair/v$VERSION?${query.joinToString("&")}"
    }

    private fun parseJsonFields(obj: org.clopsie.app.core.JsonValue.Obj): Map<String, Any?> {
        fun stringOrNull(vararg keys: String): String? {
            for (key in keys) {
                val value = obj.fields[key] ?: continue
                if (value is org.clopsie.app.core.JsonValue.Null) return null
                return (value as? org.clopsie.app.core.JsonValue.Str)?.value
                    ?: throw PairingQrException("pairing QR field $key must be a string")
            }
            return null
        }
        val portValue = obj.fields["port"]
        val port = when (portValue) {
            null -> null
            is org.clopsie.app.core.JsonValue.Null -> null
            is org.clopsie.app.core.JsonValue.Num -> portValue.raw ?: portValue.value.toString()
            is org.clopsie.app.core.JsonValue.Str -> portValue.value
            else -> throw PairingQrException("pairing QR port must be a number")
        }
        val versionValue = obj.fields["version"] ?: obj.fields["v"]
        val version = when (versionValue) {
            null -> null
            is org.clopsie.app.core.JsonValue.Null -> null
            is org.clopsie.app.core.JsonValue.Num -> versionValue.raw ?: versionValue.value.toInt().toString()
            is org.clopsie.app.core.JsonValue.Str -> versionValue.value
            else -> throw PairingQrException("unsupported pairing QR version")
        }
        return mapOf(
            "version" to version,
            "host" to stringOrNull("host"),
            "port" to port,
            "fingerprint" to stringOrNull("fingerprint", "fp"),
            "secret" to stringOrNull("secret"),
            "transport" to stringOrNull("transport"),
            "id" to stringOrNull("id"),
            "name" to stringOrNull("name"),
        )
    }

    private fun normalize(raw: Map<String, Any?>): PairingQrPayload {
        val versionRaw = raw["version"]
        val version = when (versionRaw) {
            null -> VERSION
            is String -> versionRaw.toIntOrNull() ?: -1
            is Int -> versionRaw
            else -> -1
        }
        if (version != VERSION) throw PairingQrException("unsupported pairing QR version: ${versionRaw ?: "missing"}")
        val host = validateHost(raw["host"])
        val port = validatePort(raw["port"])
        val fingerprint = validateFingerprint(raw["fingerprint"])
        val secret = validateSecret(raw["secret"])
        val transportRaw = raw["transport"]
        val transport: String? = if (transportRaw == null) {
            null
        } else {
            val value = transportRaw as? String
            if (value == "lan" || value == "adb") {
                value
            } else {
                throw PairingQrException("pairing QR transport must be lan or adb")
            }
        }
        val id = (raw["id"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
        val name = (raw["name"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
        return PairingQrPayload(
            version = VERSION,
            host = host,
            port = port,
            fingerprint = fingerprint,
            secret = secret,
            transport = transport,
            id = id,
            name = name,
        )
    }

    private fun validateHost(value: Any?): String {
        val host = (value as? String)?.trim()
            ?: throw PairingQrException("pairing QR host must be a string")
        if (host.isEmpty() || host.length > 255) throw PairingQrException("pairing QR host is invalid")
        if (host.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7F }) {
            throw PairingQrException("pairing QR host contains invalid characters")
        }
        if (host.contains('/') || host.contains('@') || host.contains('?')) {
            throw PairingQrException("pairing QR host must be a hostname or IP address")
        }
        return host
    }

    private fun validatePort(value: Any?): Int {
        val port = when (value) {
            null -> LinkProtocol.DEFAULT_PORT
            is Int -> value
            // Check the range before narrowing: a huge Long would wrap into a valid port.
            is Long -> if (value in 1..65535) value.toInt() else -1
            is String -> value.toIntOrNull() ?: -1
            else -> -1
        }
        if (port !in 1..65535) throw PairingQrException("pairing QR port must be an integer between 1 and 65535")
        return port
    }

    private fun validateFingerprint(value: Any?): String {
        val raw = value as? String ?: throw PairingQrException("pairing QR fingerprint must be a string")
        val normalized = LinkCrypto.normalizeFingerprint(raw)
        if (!Regex("^[0-9a-f]{64}$").matches(normalized)) {
            throw PairingQrException("pairing QR fingerprint must be a 64-character hex SHA-256")
        }
        return normalized
    }

    private fun validateSecret(value: Any?): String {
        val secret = value as? String
            ?: throw PairingQrException("pairing QR secret must be a string")
        if (secret.length < 22 || secret.length > 256 || !SECRET_PATTERN.matches(secret)) {
            throw PairingQrException("pairing QR secret must be a base64url string of at least 16 random bytes")
        }
        val decoded = try {
            Base64.getUrlDecoder().decode(secret)
        } catch (_: Exception) {
            throw PairingQrException("pairing QR secret is not valid base64url")
        }
        if (decoded.size < MIN_SECRET_BYTES) {
            throw PairingQrException("pairing QR secret must represent at least 16 random bytes")
        }
        return secret
    }

    private fun parseQuery(query: String): Map<String, String> {
        if (query.isEmpty()) return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (part in query.split('&')) {
            if (part.isEmpty()) continue
            val index = part.indexOf('=')
            val rawKey = if (index >= 0) part.substring(0, index) else part
            val rawValue = if (index >= 0) part.substring(index + 1) else ""
            val key = try {
                URLDecoder.decode(rawKey, "UTF-8")
            } catch (_: Exception) {
                throw PairingQrException("pairing QR query is malformed")
            }
            val value = try {
                URLDecoder.decode(rawValue, "UTF-8")
            } catch (_: Exception) {
                throw PairingQrException("pairing QR query is malformed")
            }
            result[key] = value
        }
        return result
    }
}
