package org.clopsie.app.agentbridge

import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.obj

/** Any Agent Bridge framing or message violation. Fatal on the wire: the session closes. */
class BridgeProtocolException(message: String) : Exception(message)

/** One decoded frame: [kind] is always [BridgeProtocol.FRAME_JSON] in this version. */
class BridgeFrame(val kind: Int, val payload: ByteArray)

/**
 * `kind:u8 | length:u32be | payload` framing over streams, following the
 * [org.clopsie.app.link.LinkFrameCodec] pattern: the length is checked against
 * the limit before the body is read, and JSON payloads must be strict UTF-8.
 */
object BridgeFrames {
    fun writeJsonFrame(output: OutputStream, value: JsonValue) {
        val payload = Json.stringify(value).toByteArray(Charsets.UTF_8)
        writeFrame(output, BridgeProtocol.FRAME_JSON, payload)
    }

    fun writeFrame(output: OutputStream, kind: Int, payload: ByteArray) {
        if (kind != BridgeProtocol.FRAME_JSON) throw BridgeProtocolException("unknown frame kind 0x${kind.toString(16)}")
        if (payload.size > BridgeProtocol.MAX_JSON_BYTES) {
            throw BridgeProtocolException("frame payload ${payload.size} exceeds ${BridgeProtocol.MAX_JSON_BYTES} byte limit")
        }
        output.write(kind and 0xFF)
        val length = payload.size
        output.write((length ushr 24) and 0xFF)
        output.write((length ushr 16) and 0xFF)
        output.write((length ushr 8) and 0xFF)
        output.write(length and 0xFF)
        output.write(payload)
        output.flush()
    }

    /**
     * Reads one frame. Returns null only on a clean EOF before any frame byte;
     * a partial header or payload and an illegal kind or length throw.
     */
    fun readFrame(input: InputStream, maxJsonBytes: Int = BridgeProtocol.MAX_JSON_BYTES): BridgeFrame? {
        val kind = input.read()
        if (kind < 0) return null
        val header = readExact(input, 4) ?: throw BridgeProtocolException("truncated frame length")
        val length = ((header[0].toLong() and 0xFFL) shl 24) or
            ((header[1].toLong() and 0xFFL) shl 16) or
            ((header[2].toLong() and 0xFFL) shl 8) or
            (header[3].toLong() and 0xFFL)
        if (kind != BridgeProtocol.FRAME_JSON) throw BridgeProtocolException("unknown frame kind 0x${kind.toString(16)}")
        if (length > maxJsonBytes.toLong()) {
            throw BridgeProtocolException("frame length $length exceeds $maxJsonBytes byte limit")
        }
        val payload = readExact(input, length.toInt()) ?: throw BridgeProtocolException("truncated frame payload")
        return BridgeFrame(kind, payload)
    }

    /** Reads one JSON frame and parses it as a JSON object; null on clean EOF. */
    fun readJsonFrame(input: InputStream, maxJsonBytes: Int = BridgeProtocol.MAX_JSON_BYTES): JsonValue.Obj? {
        val frame = readFrame(input, maxJsonBytes) ?: return null
        return decodeJsonObject(frame.payload)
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
        } catch (_: JsonException) {
            throw BridgeProtocolException("JSON frame must be an object")
        }
    }

    fun encodeJson(value: JsonValue): ByteArray = Json.stringify(value).toByteArray(Charsets.UTF_8)

    fun decodeUtf8(payload: ByteArray): String {
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        return try {
            decoder.decode(ByteBuffer.wrap(payload)).toString()
        } catch (_: CharacterCodingException) {
            throw BridgeProtocolException("JSON frame is not valid UTF-8")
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
