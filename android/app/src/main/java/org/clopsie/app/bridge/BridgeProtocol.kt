package org.clopsie.app.bridge

import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.StandardCharsets
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID

class BridgeProtocolException(message: String) : Exception(message)

data class BridgeFrame(val kind: Int, val payload: ByteArray)

object BridgeFraming {
    const val KIND_JSON = 0x4A
    const val KIND_BINARY = 0x42
    const val MAX_JSON_FRAME = 64 * 1024
    const val MAX_BINARY_FRAME = 1024 * 1024
    const val MAX_RESPONSE_FRAME = 1024 * 1024
    const val BINARY_HEADER_SIZE = 36 + 8
    const val TRANSFER_ID_BYTES = 36

    private val transferIdRegex = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

    fun isValidTransferId(value: String): Boolean =
        value.length == TRANSFER_ID_BYTES && transferIdRegex.matches(value)

    @Throws(IOException::class)
    fun readFrame(
        input: InputStream,
        maxJsonBytes: Int = MAX_JSON_FRAME,
        maxBinaryBytes: Int = MAX_BINARY_FRAME,
    ): BridgeFrame? {
        val first = input.read()
        if (first < 0) return null
        val kind = first and 0xFF
        val header = readFully(input, 4)
        val length = ((header[0].toLong() and 0xFF) shl 24) or
            ((header[1].toLong() and 0xFF) shl 16) or
            ((header[2].toLong() and 0xFF) shl 8) or
            (header[3].toLong() and 0xFF)
        val max = when (kind) {
            KIND_JSON -> maxJsonBytes
            KIND_BINARY -> maxBinaryBytes
            else -> throw BridgeProtocolException("unknown frame kind 0x${kind.toString(16)}")
        }
        if (length < 0 || length > max.toLong()) {
            throw BridgeProtocolException("frame length $length exceeds limit $max")
        }
        val payload = readFully(input, length.toInt())
        return BridgeFrame(kind, payload)
    }

    @Throws(IOException::class)
    fun writeFrame(output: OutputStream, kind: Int, payload: ByteArray) {
        if (kind != KIND_JSON && kind != KIND_BINARY) {
            throw BridgeProtocolException("unknown frame kind $kind")
        }
        val max = if (kind == KIND_JSON) MAX_JSON_FRAME else MAX_BINARY_FRAME
        if (payload.size > max) throw BridgeProtocolException("frame too large: ${payload.size}")
        val header = ByteArray(5)
        header[0] = kind.toByte()
        header[1] = ((payload.size ushr 24) and 0xFF).toByte()
        header[2] = ((payload.size ushr 16) and 0xFF).toByte()
        header[3] = ((payload.size ushr 8) and 0xFF).toByte()
        header[4] = (payload.size and 0xFF).toByte()
        synchronized(output) {
            output.write(header)
            output.write(payload)
            output.flush()
        }
    }

    @Throws(IOException::class)
    fun readJsonFrame(input: InputStream, maxBytes: Int = MAX_JSON_FRAME): JsonValue.Obj? {
        val frame = readFrame(input, maxBytes, MAX_BINARY_FRAME) ?: return null
        if (frame.kind != KIND_JSON) throw BridgeProtocolException("expected JSON frame")
        return decodeJsonObject(frame.payload)
    }

    fun encodeJson(value: JsonValue): ByteArray =
        Json.stringify(value).toByteArray(StandardCharsets.UTF_8)

    fun writeJson(output: OutputStream, value: JsonValue) {
        writeFrame(output, KIND_JSON, encodeJson(value))
    }

    fun decodeJsonObject(payload: ByteArray): JsonValue.Obj {
        val text = decodeUtf8(payload)
        val parsed = try {
            Json.parse(text)
        } catch (error: JsonException) {
            throw BridgeProtocolException("invalid JSON: ${error.message}")
        }
        return try {
            parsed.obj("frame")
        } catch (error: JsonException) {
            throw BridgeProtocolException("JSON frame must be an object")
        }
    }

    fun decodeUtf8(payload: ByteArray): String {
        val decoder = StandardCharsets.UTF_8.newDecoder()
        return try {
            decoder.decode(ByteBuffer.wrap(payload)).toString()
        } catch (error: CharacterCodingException) {
            throw BridgeProtocolException("invalid UTF-8 frame")
        }
    }

    fun writeBinaryChunk(
        output: OutputStream,
        transferId: String,
        offset: Long,
        data: ByteArray,
        maxChunkBytes: Int = MAX_BINARY_FRAME - BINARY_HEADER_SIZE,
    ) {
        if (!isValidTransferId(transferId)) throw BridgeProtocolException("bad transfer id")
        if (offset < 0) throw BridgeProtocolException("negative offset")
        if (data.size > maxChunkBytes) throw BridgeProtocolException("binary chunk too large")
        val payload = ByteArray(BINARY_HEADER_SIZE + data.size)
        val idBytes = transferId.toByteArray(StandardCharsets.US_ASCII)
        System.arraycopy(idBytes, 0, payload, 0, TRANSFER_ID_BYTES)
        ByteBuffer.wrap(payload, TRANSFER_ID_BYTES, 8).putLong(offset)
        System.arraycopy(data, 0, payload, BINARY_HEADER_SIZE, data.size)
        writeFrame(output, KIND_BINARY, payload)
    }

    fun decodeBinaryChunk(frame: BridgeFrame): BinaryChunk {
        if (frame.kind != KIND_BINARY) throw BridgeProtocolException("expected binary frame")
        if (frame.payload.size < BINARY_HEADER_SIZE) throw BridgeProtocolException("short binary frame")
        val idBytes = frame.payload.copyOfRange(0, TRANSFER_ID_BYTES)
        val transferId = String(idBytes, StandardCharsets.US_ASCII)
        if (!isValidTransferId(transferId)) throw BridgeProtocolException("bad transfer id in binary frame")
        val offset = ByteBuffer.wrap(frame.payload, TRANSFER_ID_BYTES, 8).long
        if (offset < 0) throw BridgeProtocolException("negative binary offset")
        val data = frame.payload.copyOfRange(BINARY_HEADER_SIZE, frame.payload.size)
        return BinaryChunk(transferId, offset, data)
    }

    private fun readFully(input: InputStream, size: Int): ByteArray {
        val buffer = ByteArray(size)
        var offset = 0
        while (offset < size) {
            val read = input.read(buffer, offset, size - offset)
            if (read < 0) throw EOFException("unexpected end of frame")
            offset += read
        }
        return buffer
    }
}

data class BinaryChunk(val transferId: String, val offset: Long, val data: ByteArray)

object BridgeAuth {
    const val PROTOCOL_VERSION = 1
    private const val DOMAIN = "clopsie-auth-v1"
    private val random = SecureRandom()
    private val socketNameRegex = Regex("^clopsie-su-bridge-v1-[0-9a-f]{32}$")

    fun newSocketName(): String = "clopsie-su-bridge-v1-" + hex(randomBytes(16))

    fun newSessionId(): String = "s-" + hex(randomBytes(12))

    fun newNonce(): String = Base64.getEncoder().encodeToString(randomBytes(16))

    fun newSecret(): ByteArray = randomBytes(32)

    fun newTransferId(): String = UUID.randomUUID().toString()

    fun isValidSocketName(name: String): Boolean = socketNameRegex.matches(name)

    fun clientMac(secret: ByteArray, sessionId: String, nonceB: String, nonceC: String): String =
        hmacBase64(secret, clientMacInput(sessionId, nonceB, nonceC))

    fun brokerMac(secret: ByteArray, sessionId: String, nonceB: String, nonceC: String): String =
        hmacBase64(secret, brokerMacInput(sessionId, nonceB, nonceC))

    fun clientMacInput(sessionId: String, nonceB: String, nonceC: String): ByteArray =
        "$DOMAIN|client|$sessionId|$nonceB|$nonceC".toByteArray(StandardCharsets.UTF_8)

    fun brokerMacInput(sessionId: String, nonceB: String, nonceC: String): ByteArray =
        "$DOMAIN|broker|$sessionId|$nonceB|$nonceC".toByteArray(StandardCharsets.UTF_8)

    fun verifyClientMac(
        secret: ByteArray,
        sessionId: String,
        nonceB: String,
        nonceC: String,
        macBase64: String,
    ): Boolean = constantTimeEquals(clientMac(secret, sessionId, nonceB, nonceC), macBase64)

    fun verifyBrokerMac(
        secret: ByteArray,
        sessionId: String,
        nonceB: String,
        nonceC: String,
        macBase64: String,
    ): Boolean = constantTimeEquals(brokerMac(secret, sessionId, nonceB, nonceC), macBase64)

    private fun hmacBase64(secret: ByteArray, data: ByteArray): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret, "HmacSHA256"))
        return Base64.getEncoder().encodeToString(mac.doFinal(data))
    }

    fun constantTimeEquals(a: String, b: String): Boolean {
        val aBytes = a.toByteArray(StandardCharsets.UTF_8)
        val bBytes = b.toByteArray(StandardCharsets.UTF_8)
        return MessageDigest.isEqual(aBytes, bBytes)
    }

    fun randomBytes(count: Int): ByteArray {
        val bytes = ByteArray(count)
        random.nextBytes(bytes)
        return bytes
    }

    fun hex(bytes: ByteArray): String {
        val out = StringBuilder(bytes.size * 2)
        for (byte in bytes) {
            val value = byte.toInt() and 0xFF
            out.append("0123456789abcdef"[value ushr 4])
            out.append("0123456789abcdef"[value and 0x0F])
        }
        return out.toString()
    }
}

data class LaunchPayload(
    val protocol: Int,
    val socketName: String,
    val secret: ByteArray,
    val allowUid: Int,
    val userId: Int,
    val expiresAtMs: Long,
) {
    fun toJsonLine(): String {
        val obj = org.clopsie.app.core.buildJson {
            put("v", protocol)
            put("socket", socketName)
            put("secret", Base64.getEncoder().encodeToString(secret))
            put("uid", allowUid)
            put("userId", userId)
            put("expiresAtMs", expiresAtMs)
        }
        return Json.stringify(obj) + "\n"
    }

    fun validate(nowMs: Long) {
        if (protocol != BridgeAuth.PROTOCOL_VERSION) throw BridgeProtocolException("unsupported protocol $protocol")
        if (!BridgeAuth.isValidSocketName(socketName)) throw BridgeProtocolException("invalid socket name")
        if (secret.size != 32) throw BridgeProtocolException("launch secret must be 32 bytes")
        if (allowUid <= 0) throw BridgeProtocolException("invalid allow uid")
        if (userId != 0) throw BridgeProtocolException("primary user only")
        if (nowMs > expiresAtMs) throw BridgeProtocolException("launch payload expired")
    }

    companion object {
        const val MAX_PAYLOAD_LINE_BYTES = 4096

        fun parse(line: String, nowMs: Long = System.currentTimeMillis()): LaunchPayload {
            val parsed = try {
                Json.parse(line.trim())
            } catch (error: JsonException) {
                throw BridgeProtocolException("invalid launch payload JSON")
            }
            val obj = try {
                parsed.obj("launch")
            } catch (error: JsonException) {
                throw BridgeProtocolException("launch payload must be an object")
            }
            val protocol = try {
                obj.requireLong("v").toInt()
            } catch (error: JsonException) {
                throw BridgeProtocolException("missing protocol version")
            }
            val secret = try {
                Base64.getDecoder().decode(obj.requireString("secret"))
            } catch (error: Exception) {
                throw BridgeProtocolException("invalid launch secret encoding")
            }
            val payload = LaunchPayload(
                protocol = protocol,
                socketName = try {
                    obj.requireString("socket")
                } catch (error: JsonException) {
                    throw BridgeProtocolException("missing socket name")
                },
                secret = secret,
                allowUid = try {
                    obj.requireLong("uid").toInt()
                } catch (error: JsonException) {
                    throw BridgeProtocolException("missing allow uid")
                },
                userId = try {
                    obj.requireLong("userId").toInt()
                } catch (error: JsonException) {
                    throw BridgeProtocolException("missing user id")
                },
                expiresAtMs = try {
                    obj.requireLong("expiresAtMs")
                } catch (error: JsonException) {
                    throw BridgeProtocolException("missing expiry")
                },
            )
            payload.validate(nowMs)
            return payload
        }

        fun readLine(input: InputStream, maxBytes: Int = MAX_PAYLOAD_LINE_BYTES): String {
            val out = java.io.ByteArrayOutputStream()
            while (true) {
                val byte = input.read()
                if (byte < 0) break
                if (byte == '\n'.code) break
                if (byte == '\r'.code) continue
                out.write(byte)
                if (out.size() > maxBytes) throw BridgeProtocolException("launch payload too large")
            }
            if (out.size() == 0) throw BridgeProtocolException("missing launch payload")
            return String(out.toByteArray(), StandardCharsets.UTF_8)
        }
    }
}
