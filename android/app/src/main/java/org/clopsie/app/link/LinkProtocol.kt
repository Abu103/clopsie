package org.clopsie.app.link

import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonLong
import org.clopsie.app.core.jsonObj
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optArray
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireObject
import org.clopsie.app.core.requireString
import org.clopsie.app.core.strings
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

class LinkProtocolException(message: String) : Exception(message)

enum class LinkTransportKind(val id: String) {
    ADB("adb"),
    LAN("lan");

    companion object {
        fun fromId(id: String): LinkTransportKind =
            entries.firstOrNull { it.id == id } ?: throw LinkProtocolException("unknown transport \"$id\"")
    }
}

enum class LinkPreference(val id: String) {
    AUTO("auto"),
    ADB("adb"),
    LAN("lan");

    companion object {
        fun fromId(id: String?): LinkPreference = entries.firstOrNull { it.id == id } ?: AUTO
    }
}

data class LinkDevice(
    val id: String,
    val name: String,
    val platform: String,
    val version: String,
)

sealed interface LinkMessage {
    val type: String
}

data class HelloMessage(
    val protocol: Int,
    val device: LinkDevice,
    val capabilities: List<String>,
) : LinkMessage {
    override val type: String get() = "hello"
}

data class PingMessage(val nonce: String, val sentAt: Long) : LinkMessage {
    override val type: String get() = "ping"
}

data class PongMessage(val nonce: String, val sentAt: Long) : LinkMessage {
    override val type: String get() = "pong"
}

data class PairRequestMessage(
    val code: String,
    val device: LinkDevice,
    val fingerprint: String,
) : LinkMessage {
    override val type: String get() = "pair.request"
}

/** SPAKE2 client-to-host share (wire field `message`; legacy contract alias `pA` accepted on decode). */
data class PairSpake2Message(
    val device: LinkDevice,
    val fingerprint: String,
    val message: String,
    val passwordKind: String? = null,
) : LinkMessage {
    override val type: String get() = "pair.spake2"
}

/** SPAKE2 host-to-client share (wire field `message`; legacy contract alias `pB` accepted on decode). */
data class PairSpake2ReplyMessage(
    val device: LinkDevice,
    val fingerprint: String,
    val message: String,
) : LinkMessage {
    override val type: String get() = "pair.spake2.reply"
}

/** SPAKE2 client confirmation MAC cA (wire field `mac`; legacy contract alias `cA` accepted on decode). */
data class PairConfirmMessage(
    val mac: String,
) : LinkMessage {
    override val type: String get() = "pair.confirm"
}

data class PairAcceptMessage(
    val device: LinkDevice,
    val fingerprint: String,
    val reason: String? = null,
    val mac: String? = null,
) : LinkMessage {
    override val type: String get() = "pair.accept"
}

data class PairRejectMessage(
    val device: LinkDevice,
    val fingerprint: String,
    val reason: String? = null,
) : LinkMessage {
    override val type: String get() = "pair.reject"
}

data class TextMessage(
    val id: String,
    val body: String,
    val sentAt: Long,
) : LinkMessage {
    override val type: String get() = "text"
}

data class OfferMessage(
    val transferId: String,
    val name: String,
    val size: Long,
    val sha256: String,
    val kind: String,
    val bundleId: String? = null,
) : LinkMessage {
    override val type: String get() = "offer"
}

data class AcceptMessage(
    val transferId: String,
    val offset: Long,
) : LinkMessage {
    override val type: String get() = "accept"
}

data class RejectMessage(
    val transferId: String,
    val reason: String,
) : LinkMessage {
    override val type: String get() = "reject"
}

data class CompleteMessage(
    val transferId: String,
    val sha256: String,
) : LinkMessage {
    override val type: String get() = "complete"
}

data class DoneMessage(
    val transferId: String,
    val path: String? = null,
) : LinkMessage {
    override val type: String get() = "done"
}

data class CancelMessage(
    val transferId: String,
    val reason: String,
) : LinkMessage {
    override val type: String get() = "cancel"
}

data class ErrorMessage(
    val code: String,
    val message: String,
    val transferId: String? = null,
) : LinkMessage {
    override val type: String get() = "error"
}

object LinkProtocol {
    const val VERSION = 1

    /** This phone's Link listener, reachable from the PC through adb forward. */
    const val DEFAULT_PORT = 47923

    /** Agent Bridge listener port, reserved: never a Link candidate. */
    const val BRIDGE_RESERVED_PORT = 47924

    /**
     * Phone-side port the PC forwards to its Link listener with
     * `adb reverse tcp:<port> tcp:47923`. Mirrors LINK_ADB_REVERSE_PORT.
     */
    const val ADB_REVERSE_PORT = 47925

    const val MDNS_SERVICE = "_clopsie-link._tcp"
    const val MDNS_SERVICE_TYPE = "$MDNS_SERVICE."
    const val MAX_CONTROL_FRAME = 1024 * 1024
    const val MAX_BINARY_FRAME = 1024 * 1024
    const val DEFAULT_CHUNK_SIZE = 256 * 1024
    const val LARGE_PAYLOAD_BYTES = 1024L * 1024L
    const val MAX_TEXT_BYTES = 64 * 1024
    const val FRAME_JSON: Int = 0x4A // 'J'
    const val FRAME_BINARY: Int = 0x42 // 'B'
    const val BINARY_HEADER_BYTES = 36 + 8

    val SUPPORTED_PROTOCOLS: List<Int> get() = listOf(VERSION)
    val CAPABILITIES: List<String> get() = listOf("text", "file", "bundle", "resume", "sha256")

    /**
     * Returns null when [port] can be the phone-side ADB reverse port, or a
     * user-facing reason why it cannot. 47923 is this phone's own Link
     * listener and 47924 is reserved for Agent Bridge; neither may ever be
     * probed as a reverse candidate.
     */
    fun reversePortProblem(port: Int): String? = when {
        port !in 1..65535 -> "Enter a port between 1 and 65535."
        port == DEFAULT_PORT ->
            "$DEFAULT_PORT is this phone's own Link listener. Pick the phone-side reverse port the PC forwards from (default $ADB_REVERSE_PORT)."
        port == BRIDGE_RESERVED_PORT ->
            "$BRIDGE_RESERVED_PORT is reserved for Agent Bridge. Pick another phone-side port (default $ADB_REVERSE_PORT) and use the same number on the PC with --reverse-port."
        else -> null
    }
}

object LinkValidation {
    private val UUID_PATTERN = Regex(
        "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
    )
    private val SHA256_PATTERN = Regex("^[0-9a-fA-F]{64}$")
    private val FINGERPRINT_PATTERN = Regex("^[0-9a-f]{64}$")
    private val PLATFORMS = setOf("android", "windows", "linux", "macos", "unknown")

    fun isUuid(value: String): Boolean = UUID_PATTERN.matches(value)

    fun requireUuid(value: String, field: String) {
        if (!isUuid(value)) throw LinkProtocolException("$field must be a UUID string")
    }

    fun requireUuidOrNull(value: String?, field: String) {
        if (value != null) requireUuid(value, field)
    }

    fun requireNonEmpty(value: String, field: String) {
        if (value.isBlank()) throw LinkProtocolException("$field must not be empty")
    }

    fun normalizeSha256(value: String, field: String): String {
        if (!SHA256_PATTERN.matches(value)) throw LinkProtocolException("$field must be a 64-character SHA-256 hex string")
        return value.lowercase()
    }

    fun normalizeFingerprint(value: String, field: String): String {
        val normalized = LinkCrypto.normalizeFingerprint(value)
        if (!FINGERPRINT_PATTERN.matches(normalized)) {
            throw LinkProtocolException("$field must be a 64-character hex SHA-256 fingerprint")
        }
        return normalized
    }

    fun requirePlatform(value: String, field: String): String {
        if (value !in PLATFORMS) throw LinkProtocolException("$field is not a known platform")
        return value
    }

    fun normalizeSpake2Point(value: String, field: String): String {
        val lower = value.lowercase()
        if (!Regex("^[0-9a-f]{130}$").matches(lower) || !lower.startsWith("04")) {
            throw LinkProtocolException("$field must be an uncompressed SEC1 P-256 point (0x04 prefix)")
        }
        return lower
    }
}

object LinkMessageCodec {
    fun encode(message: LinkMessage): String {
        val document: JsonValue.Obj = when (message) {
            is HelloMessage -> buildJson {
                put("type", message.type)
                put("protocol", message.protocol)
                put("device", encodeDevice(message.device))
                put("capabilities", jsonArr(message.capabilities.map { jsonString(it) }))
            }
            is PingMessage -> buildJson {
                put("type", message.type)
                put("nonce", message.nonce)
                put("sentAt", jsonLong(message.sentAt))
            }
            is PongMessage -> buildJson {
                put("type", message.type)
                put("nonce", message.nonce)
                put("sentAt", jsonLong(message.sentAt))
            }
            is PairRequestMessage -> buildJson {
                put("type", message.type)
                put("code", message.code)
                put("device", encodeDevice(message.device))
                put("fingerprint", message.fingerprint)
            }
            is PairSpake2Message -> buildJson {
                put("type", message.type)
                put("device", encodeDevice(message.device))
                put("fingerprint", message.fingerprint)
                put("message", message.message.lowercase())
                message.passwordKind?.let { put("passwordKind", it) }
            }
            is PairSpake2ReplyMessage -> buildJson {
                put("type", message.type)
                put("device", encodeDevice(message.device))
                put("fingerprint", message.fingerprint)
                put("message", message.message.lowercase())
            }
            is PairConfirmMessage -> buildJson {
                put("type", message.type)
                put("mac", message.mac.lowercase())
            }
            is PairAcceptMessage -> buildJson {
                put("type", message.type)
                put("device", encodeDevice(message.device))
                put("fingerprint", message.fingerprint)
                message.reason?.let { put("reason", it) }
                message.mac?.let { put("mac", it.lowercase()) }
            }
            is PairRejectMessage -> buildJson {
                put("type", message.type)
                put("device", encodeDevice(message.device))
                put("fingerprint", message.fingerprint)
                message.reason?.let { put("reason", it) }
            }
            is TextMessage -> buildJson {
                put("type", message.type)
                put("id", message.id)
                put("body", message.body)
                put("sentAt", jsonLong(message.sentAt))
            }
            is OfferMessage -> buildJson {
                put("type", message.type)
                put("transferId", message.transferId)
                put("name", message.name)
                put("size", jsonLong(message.size))
                put("sha256", message.sha256)
                put("kind", message.kind)
                message.bundleId?.let { put("bundleId", it) }
            }
            is AcceptMessage -> buildJson {
                put("type", message.type)
                put("transferId", message.transferId)
                put("offset", jsonLong(message.offset))
            }
            is RejectMessage -> buildJson {
                put("type", message.type)
                put("transferId", message.transferId)
                put("reason", message.reason)
            }
            is CompleteMessage -> buildJson {
                put("type", message.type)
                put("transferId", message.transferId)
                put("sha256", message.sha256)
            }
            is DoneMessage -> buildJson {
                put("type", message.type)
                put("transferId", message.transferId)
                message.path?.let { put("path", it) }
            }
            is CancelMessage -> buildJson {
                put("type", message.type)
                put("transferId", message.transferId)
                put("reason", message.reason)
            }
            is ErrorMessage -> buildJson {
                put("type", message.type)
                put("code", message.code)
                put("message", message.message)
                message.transferId?.let { put("transferId", it) }
            }
        }
        return Json.stringify(document)
    }

    fun decode(text: String): LinkMessage {
        val root = try {
            Json.parse(text)
        } catch (error: JsonException) {
            throw LinkProtocolException("invalid JSON control message: ${error.message}")
        }
        val obj = root as? JsonValue.Obj ?: throw LinkProtocolException("control message must be a JSON object")
        val type = try {
            obj.requireString("type")
        } catch (error: JsonException) {
            throw LinkProtocolException("control message is missing type: ${error.message}")
        }
        return try {
            when (type) {
                "hello" -> {
                    val protocol = obj.requireLong("protocol").toInt()
                    if (protocol != LinkProtocol.VERSION) {
                        throw LinkProtocolException("unsupported protocol version: $protocol")
                    }
                    val device = decodeDevice(obj.requireObject("device"))
                    val capabilities = obj.requireArrayCompat("capabilities").strings("capabilities")
                    if (capabilities.size > 128) throw LinkProtocolException("capabilities are too many")
                    for (capability in capabilities) {
                        if (capability.isEmpty() || capability.length > 128) {
                            throw LinkProtocolException("capabilities must contain non-empty strings")
                        }
                    }
                    HelloMessage(protocol, device, capabilities)
                }
                "ping" -> PingMessage(
                    nonce = bounded(requireNonBlank(obj.requireString("nonce"), "ping.nonce"), "ping.nonce", 256),
                    sentAt = requireNonNegative(obj.requireLong("sentAt"), "ping.sentAt"),
                )
                "pong" -> PongMessage(
                    nonce = bounded(requireNonBlank(obj.requireString("nonce"), "pong.nonce"), "pong.nonce", 256),
                    sentAt = requireNonNegative(obj.requireLong("sentAt"), "pong.sentAt"),
                )
                "pair.request" -> PairRequestMessage(
                    code = bounded(requireNonBlank(obj.requireString("code"), "pair.request.code"), "pair.request.code", 64),
                    device = decodeDevice(obj.requireObject("device")),
                    fingerprint = LinkValidation.normalizeFingerprint(
                        obj.requireString("fingerprint"),
                        "pair.request.fingerprint",
                    ),
                )
                "pair.spake2" -> {
                    val passwordKind = obj.optString("passwordKind")
                    if (passwordKind != null && passwordKind != "code" && passwordKind != "secret") {
                        throw LinkProtocolException("pair.spake2.passwordKind must be code or secret")
                    }
                    PairSpake2Message(
                        device = decodeDevice(obj.requireObject("device")),
                        fingerprint = LinkValidation.normalizeFingerprint(
                            obj.requireString("fingerprint"),
                            "pair.spake2.fingerprint",
                        ),
                        message = LinkValidation.normalizeSpake2Point(
                            decodeSpake2Field(obj, "pair.spake2.message", "message", "pA"),
                            "pair.spake2.message",
                        ),
                        passwordKind = passwordKind,
                    )
                }
                "pair.spake2.reply" -> PairSpake2ReplyMessage(
                    device = decodeDevice(obj.requireObject("device")),
                    fingerprint = LinkValidation.normalizeFingerprint(
                        obj.requireString("fingerprint"),
                        "pair.spake2.reply.fingerprint",
                    ),
                    message = LinkValidation.normalizeSpake2Point(
                        decodeSpake2Field(obj, "pair.spake2.reply.message", "message", "pB"),
                        "pair.spake2.reply.message",
                    ),
                )
                "pair.confirm" -> PairConfirmMessage(
                    mac = decodeMac(obj, "pair.confirm.mac", "mac", "cA")
                        ?: throw LinkProtocolException("missing field \"mac\""),
                )
                "pair.accept" -> PairAcceptMessage(
                    device = decodeDevice(obj.requireObject("device")),
                    fingerprint = LinkValidation.normalizeFingerprint(
                        obj.requireString("fingerprint"),
                        "pair.accept.fingerprint",
                    ),
                    reason = obj.optString("reason")?.let { bounded(it, "pair.accept.reason", 1024, allowBlank = true) },
                    mac = decodeMac(obj, "pair.accept.mac", "mac", "cB"),
                )
                "pair.reject" -> PairRejectMessage(
                    device = decodeDevice(obj.requireObject("device")),
                    fingerprint = LinkValidation.normalizeFingerprint(
                        obj.requireString("fingerprint"),
                        "pair.reject.fingerprint",
                    ),
                    reason = obj.optString("reason")?.let { bounded(it, "pair.reject.reason", 1024, allowBlank = true) },
                )
                "text" -> {
                    val id = obj.requireString("id")
                    LinkValidation.requireUuid(id, "text.id")
                    val body = obj.requireString("body")
                    if (body.toByteArray(Charsets.UTF_8).size > LinkProtocol.MAX_TEXT_BYTES) {
                        throw LinkProtocolException("text body exceeds 64 KiB")
                    }
                    TextMessage(
                        id = id,
                        body = body,
                        sentAt = requireNonNegative(obj.requireLong("sentAt"), "text.sentAt"),
                    )
                }
                "offer" -> {
                    val transferId = obj.requireString("transferId")
                    LinkValidation.requireUuid(transferId, "offer.transferId")
                    val name = bounded(requireNonBlank(obj.requireString("name"), "offer.name"), "offer.name", 1024)
                    val size = requireNonNegative(obj.requireLong("size"), "offer.size")
                    val sha256 = LinkValidation.normalizeSha256(obj.requireString("sha256"), "offer.sha256")
                    val kind = obj.requireString("kind")
                    if (kind != "file" && kind != "bundle-member") {
                        throw LinkProtocolException("offer.kind must be \"file\" or \"bundle-member\"")
                    }
                    val bundleId = obj.optString("bundleId")
                    if (bundleId != null) {
                        bounded(bundleId, "offer.bundleId", 64)
                        LinkValidation.requireUuid(bundleId, "offer.bundleId")
                    }
                    if (kind == "bundle-member" && bundleId == null) {
                        throw LinkProtocolException("bundle-member offers require bundleId")
                    }
                    OfferMessage(transferId, name, size, sha256, kind, bundleId)
                }
                "accept" -> {
                    val transferId = obj.requireString("transferId")
                    LinkValidation.requireUuid(transferId, "accept.transferId")
                    AcceptMessage(
                        transferId = transferId,
                        offset = requireNonNegative(obj.requireLong("offset"), "accept.offset"),
                    )
                }
                "reject" -> {
                    val transferId = obj.requireString("transferId")
                    LinkValidation.requireUuid(transferId, "reject.transferId")
                    RejectMessage(
                        transferId,
                        bounded(requireNonBlank(obj.requireString("reason"), "reject.reason"), "reject.reason", 1024),
                    )
                }
                "complete" -> {
                    val transferId = obj.requireString("transferId")
                    LinkValidation.requireUuid(transferId, "complete.transferId")
                    CompleteMessage(
                        transferId = transferId,
                        sha256 = LinkValidation.normalizeSha256(obj.requireString("sha256"), "complete.sha256"),
                    )
                }
                "done" -> {
                    val transferId = obj.requireString("transferId")
                    LinkValidation.requireUuid(transferId, "done.transferId")
                    DoneMessage(
                        transferId,
                        obj.optString("path")?.let { bounded(it, "done.path", 1024, allowBlank = true) },
                    )
                }
                "cancel" -> {
                    val transferId = obj.requireString("transferId")
                    LinkValidation.requireUuid(transferId, "cancel.transferId")
                    CancelMessage(
                        transferId,
                        bounded(requireNonBlank(obj.requireString("reason"), "cancel.reason"), "cancel.reason", 1024),
                    )
                }
                "error" -> {
                    val code = bounded(requireNonBlank(obj.requireString("code"), "error.code"), "error.code", 128)
                    val message = bounded(obj.requireString("message"), "error.message", 2048, allowBlank = true)
                    val transferId = obj.optString("transferId")
                    if (transferId != null) LinkValidation.requireUuid(transferId, "error.transferId")
                    ErrorMessage(code, message, transferId)
                }
                else -> throw LinkProtocolException("unknown control message type \"$type\"")
            }
        } catch (error: JsonException) {
            throw LinkProtocolException("invalid control message: ${error.message}")
        }
    }

    private fun JsonValue.Obj.requireArrayCompat(key: String): JsonValue.Arr {
        val value = fields[key] ?: throw LinkProtocolException("missing field \"$key\"")
        return value as? JsonValue.Arr ?: throw LinkProtocolException("field \"$key\" must be an array")
    }

    private fun requireNonBlank(value: String, field: String): String {
        if (value.isBlank()) throw LinkProtocolException("$field must not be empty")
        return value
    }

    private fun requireNonNegative(value: Long, field: String): Long {
        if (value < 0) throw LinkProtocolException("$field must not be negative")
        return value
    }

    private fun bounded(value: String, field: String, maxChars: Int, allowBlank: Boolean = false): String {
        if (!allowBlank && value.isBlank()) throw LinkProtocolException("$field must not be empty")
        if (value.length > maxChars) throw LinkProtocolException("$field is too long")
        return value
    }

    private fun decodeSpake2Field(obj: JsonValue.Obj, field: String, vararg keys: String): String {
        var found: String? = null
        for (key in keys) {
            val value = obj.optString(key) ?: continue
            if (found != null) throw LinkProtocolException("$field must not be repeated")
            found = value
        }
        return found ?: throw LinkProtocolException("missing field \"${keys.first()}\"")
    }

    private fun decodeMac(obj: JsonValue.Obj, field: String, vararg keys: String): String? {
        var found: String? = null
        for (key in keys) {
            val value = obj.optString(key) ?: continue
            if (found != null) throw LinkProtocolException("$field must not be repeated")
            if (!Regex("^[0-9a-fA-F]{64}$").matches(value)) {
                throw LinkProtocolException("$field must be 64 hex characters")
            }
            found = value.lowercase()
        }
        return found
    }

    private fun encodeDevice(device: LinkDevice): JsonValue.Obj = jsonObj(
        "id" to jsonString(device.id),
        "name" to jsonString(device.name),
        "platform" to jsonString(device.platform),
        "version" to jsonString(device.version),
    )

    private fun decodeDevice(value: JsonValue.Obj): LinkDevice {
        val id = bounded(requireNonBlank(value.requireString("id"), "device.id"), "device.id", 128)
        val name = bounded(requireNonBlank(value.requireString("name"), "device.name"), "device.name", 256)
        val platform = LinkValidation.requirePlatform(
            bounded(requireNonBlank(value.requireString("platform"), "device.platform"), "device.platform", 32),
            "device.platform",
        )
        val version = bounded(value.requireString("version"), "device.version", 128, allowBlank = true)
        return LinkDevice(id = id, name = name, platform = platform, version = version)
    }
}

sealed interface LinkFrame {
    data class Json(val message: LinkMessage) : LinkFrame
    data class Binary(
        val transferId: String,
        val offset: Long,
        val data: ByteArray,
    ) : LinkFrame
}

object LinkFrameCodec {
    fun writeJsonFrame(output: OutputStream, message: LinkMessage) {
        val payload = LinkMessageCodec.encode(message).toByteArray(Charsets.UTF_8)
        if (payload.size > LinkProtocol.MAX_CONTROL_FRAME) {
            throw LinkProtocolException("control frame exceeds 1 MiB limit")
        }
        writeFrame(output, LinkProtocol.FRAME_JSON, payload)
    }

    fun writeBinaryFrame(output: OutputStream, transferId: String, offset: Long, data: ByteArray) {
        LinkValidation.requireUuid(transferId, "transferId")
        if (offset < 0) throw LinkProtocolException("binary offset must not be negative")
        if (data.size > LinkProtocol.MAX_BINARY_FRAME - LinkProtocol.BINARY_HEADER_BYTES) {
            throw LinkProtocolException("binary frame payload exceeds limit")
        }
        val idBytes = transferId.toByteArray(Charsets.US_ASCII)
        if (idBytes.size != 36) throw LinkProtocolException("transferId must be 36 ASCII bytes")
        val payload = ByteArray(LinkProtocol.BINARY_HEADER_BYTES + data.size)
        System.arraycopy(idBytes, 0, payload, 0, 36)
        var value = offset
        for (index in 0 until 8) {
            payload[36 + 7 - index] = ((value ushr (index * 8)) and 0xFFL).toByte()
        }
        System.arraycopy(data, 0, payload, LinkProtocol.BINARY_HEADER_BYTES, data.size)
        writeFrame(output, LinkProtocol.FRAME_BINARY, payload)
    }

    fun writeFrame(output: OutputStream, kind: Int, payload: ByteArray) {
        output.write(kind and 0xFF)
        val length = payload.size.toLong()
        output.write(((length ushr 24) and 0xFFL).toInt())
        output.write(((length ushr 16) and 0xFFL).toInt())
        output.write(((length ushr 8) and 0xFFL).toInt())
        output.write((length and 0xFFL).toInt())
        output.write(payload)
        output.flush()
    }

    /**
     * Read one frame. Returns null only on a clean EOF before any frame byte.
     * Any protocol violation throws LinkProtocolException.
     */
    fun readFrame(input: InputStream): LinkFrame? {
        val kind = input.read()
        if (kind < 0) return null
        val lengthBytes = readExact(input, 4) ?: throw LinkProtocolException("truncated frame length")
        val length = ((lengthBytes[0].toLong() and 0xFFL) shl 24) or
            ((lengthBytes[1].toLong() and 0xFFL) shl 16) or
            ((lengthBytes[2].toLong() and 0xFFL) shl 8) or
            (lengthBytes[3].toLong() and 0xFFL)
        val max = when (kind) {
            LinkProtocol.FRAME_JSON -> LinkProtocol.MAX_CONTROL_FRAME
            LinkProtocol.FRAME_BINARY -> LinkProtocol.MAX_BINARY_FRAME
            else -> throw LinkProtocolException("unknown frame kind 0x${kind.toString(16)}")
        }
        if (length > max) throw LinkProtocolException("frame length $length exceeds $max byte limit")
        val payload = readExact(input, length.toInt()) ?: throw LinkProtocolException("truncated frame payload")
        return when (kind) {
            LinkProtocol.FRAME_JSON -> {
                val text = decodeStrictUtf8(payload)
                val message = try {
                    LinkMessageCodec.decode(text)
                } catch (error: LinkProtocolException) {
                    throw error
                } catch (error: Exception) {
                    throw LinkProtocolException("invalid control message: ${error.message}")
                }
                LinkFrame.Json(message)
            }
            LinkProtocol.FRAME_BINARY -> decodeBinary(payload)
            else -> throw LinkProtocolException("unknown frame kind 0x${kind.toString(16)}")
        }
    }

    private fun decodeBinary(payload: ByteArray): LinkFrame.Binary {
        if (payload.size < LinkProtocol.BINARY_HEADER_BYTES) {
            throw LinkProtocolException("binary frame shorter than 44-byte header")
        }
        val idBytes = payload.copyOfRange(0, 36)
        val transferId = try {
            String(idBytes, Charsets.US_ASCII)
        } catch (_: Throwable) {
            throw LinkProtocolException("binary transferId is not ASCII")
        }
        // Require exactly the ASCII characters that form a UUID.
        if (idBytes.any { it.toInt() < 0x20 || it.toInt() > 0x7E }) {
            throw LinkProtocolException("binary transferId must be ASCII")
        }
        LinkValidation.requireUuid(transferId, "binary transferId")
        var offset = 0L
        for (index in 0 until 8) {
            val value = payload[36 + index].toLong() and 0xFFL
            if (index == 0 && value >= 0x80) {
                throw LinkProtocolException("binary offset out of range")
            }
            offset = (offset shl 8) or value
        }
        val data = payload.copyOfRange(LinkProtocol.BINARY_HEADER_BYTES, payload.size)
        return LinkFrame.Binary(transferId, offset, data)
    }

    private fun decodeStrictUtf8(bytes: ByteArray): String {
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            decoder.decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: CharacterCodingException) {
            throw LinkProtocolException("control frame is not valid UTF-8")
        }
    }

    private fun readExact(input: InputStream, count: Int): ByteArray? {
        if (count == 0) return ByteArray(0)
        val buffer = ByteArray(count)
        var read = 0
        while (read < count) {
            val chunk = input.read(buffer, read, count - read)
            if (chunk < 0) return null
            read += chunk
        }
        return buffer
    }
}
