package org.clopsie.app.core

/**
 * Minimal JSON model and parser/writer so pure logic is testable on the JVM
 * without Android framework stubs or extra dependencies.
 */
class JsonException(message: String) : Exception(message)

sealed interface JsonValue {
    data object Null : JsonValue
    data class Bool(val value: Boolean) : JsonValue
    data class Num(val value: Double, val raw: String? = null) : JsonValue
    data class Str(val value: String) : JsonValue
    data class Arr(val items: List<JsonValue>) : JsonValue
    data class Obj(val fields: Map<String, JsonValue>) : JsonValue
}

fun JsonValue.obj(context: String = "value"): JsonValue.Obj =
    this as? JsonValue.Obj ?: throw JsonException("$context: expected object")

fun JsonValue.arr(context: String = "value"): JsonValue.Arr =
    this as? JsonValue.Arr ?: throw JsonException("$context: expected array")

fun JsonValue.Arr.strings(context: String = "array"): List<String> = items.mapIndexed { index, value ->
    (value as? JsonValue.Str)?.value ?: throw JsonException("$context[$index]: expected string")
}

fun JsonValue.Obj.requireString(key: String): String {
    val value = fields[key] ?: throw JsonException("missing field \"$key\"")
    return (value as? JsonValue.Str)?.value ?: throw JsonException("field \"$key\" must be a string")
}

fun JsonValue.Obj.optString(key: String): String? {
    val value = fields[key] ?: return null
    if (value is JsonValue.Null) return null
    return (value as? JsonValue.Str)?.value ?: throw JsonException("field \"$key\" must be a string")
}

fun JsonValue.Obj.requireLong(key: String): Long {
    val value = fields[key] ?: throw JsonException("missing field \"$key\"")
    return (value as? JsonValue.Num)?.asLong() ?: throw JsonException("field \"$key\" must be a number")
}

fun JsonValue.Obj.optLong(key: String): Long? {
    val value = fields[key] ?: return null
    if (value is JsonValue.Null) return null
    return (value as? JsonValue.Num)?.asLong() ?: throw JsonException("field \"$key\" must be a number")
}

fun JsonValue.Obj.requireBoolean(key: String): Boolean {
    val value = fields[key] ?: throw JsonException("missing field \"$key\"")
    return (value as? JsonValue.Bool)?.value ?: throw JsonException("field \"$key\" must be a boolean")
}

fun JsonValue.Obj.optBoolean(key: String): Boolean? {
    val value = fields[key] ?: return null
    if (value is JsonValue.Null) return null
    return (value as? JsonValue.Bool)?.value ?: throw JsonException("field \"$key\" must be a boolean")
}

fun JsonValue.Num.asLong(): Long {
    if (!value.isFinite()) throw JsonException("number is not finite")
    val whole = value == Math.rint(value)
    if (!whole || value < Long.MIN_VALUE.toDouble() || value > Long.MAX_VALUE.toDouble()) {
        // Doubles above 2^53 lose precision, so prefer the raw integer token when present.
        raw?.toLongOrNull()?.let { return it }
        throw JsonException("expected an integer number")
    }
    raw?.toLongOrNull()?.let { return it }
    return value.toLong()
}

fun JsonValue.Obj.requireObject(key: String): JsonValue.Obj {
    val value = fields[key] ?: throw JsonException("missing field \"$key\"")
    return value.obj("field \"$key\"")
}

fun JsonValue.Obj.optObject(key: String): JsonValue.Obj? {
    val value = fields[key] ?: return null
    if (value is JsonValue.Null) return null
    return value.obj("field \"$key\"")
}

fun JsonValue.Obj.requireArray(key: String): JsonValue.Arr {
    val value = fields[key] ?: throw JsonException("missing field \"$key\"")
    return value.arr("field \"$key\"")
}

fun JsonValue.Obj.optArray(key: String): JsonValue.Arr? {
    val value = fields[key] ?: return null
    if (value is JsonValue.Null) return null
    return value.arr("field \"$key\"")
}

fun jsonObj(vararg pairs: Pair<String, JsonValue>): JsonValue.Obj =
    JsonValue.Obj(LinkedHashMap<String, JsonValue>().apply {
        for ((key, value) in pairs) put(key, value)
    })

fun jsonArr(items: List<JsonValue>): JsonValue.Arr = JsonValue.Arr(items)

fun jsonString(value: String): JsonValue.Str = JsonValue.Str(value)
fun jsonLong(value: Long): JsonValue.Num = JsonValue.Num(value.toDouble(), value.toString())
fun jsonInt(value: Int): JsonValue.Num = jsonLong(value.toLong())
fun jsonBool(value: Boolean): JsonValue.Bool = JsonValue.Bool(value)
fun jsonNull(): JsonValue.Null = JsonValue.Null

fun buildJson(block: JsonObjectBuilder.() -> Unit): JsonValue.Obj =
    JsonObjectBuilder().apply(block).build()

class JsonObjectBuilder {
    private val fields = LinkedHashMap<String, JsonValue>()

    infix fun String.to(value: JsonValue) {
        fields[this] = value
    }

    fun put(key: String, value: String) { fields[key] = JsonValue.Str(value) }
    fun put(key: String, value: Long) { fields[key] = jsonLong(value) }
    fun put(key: String, value: Int) { fields[key] = jsonInt(value) }
    fun put(key: String, value: Boolean) { fields[key] = JsonValue.Bool(value) }
    fun put(key: String, value: JsonValue) { fields[key] = value }
    fun putNull(key: String) { fields[key] = JsonValue.Null }

    fun build(): JsonValue.Obj = JsonValue.Obj(fields.toMap())
}

object Json {
    fun parse(text: String): JsonValue {
        val parser = Parser(text)
        val value = parser.parseValue(0)
        parser.skipWhitespace()
        if (!parser.atEnd()) parser.fail("unexpected trailing data")
        return value
    }

    fun stringify(value: JsonValue, pretty: Boolean = false): String {
        val out = StringBuilder()
        write(value, out, pretty, 0)
        return out.toString()
    }

    private fun write(value: JsonValue, out: StringBuilder, pretty: Boolean, depth: Int) {
        when (value) {
            is JsonValue.Null -> out.append("null")
            is JsonValue.Bool -> out.append(if (value.value) "true" else "false")
            is JsonValue.Num -> {
                val raw = value.raw
                if (raw != null) {
                    out.append(raw)
                } else {
                    if (!value.value.isFinite()) throw JsonException("cannot serialize non-finite number")
                    if (value.value == Math.rint(value.value) && Math.abs(value.value) < 9.0e15) {
                        out.append(value.value.toLong().toString())
                    } else {
                        out.append(value.value.toString())
                    }
                }
            }
            is JsonValue.Str -> writeString(value.value, out)
            is JsonValue.Arr -> {
                if (value.items.isEmpty()) {
                    out.append("[]")
                    return
                }
                out.append('[')
                value.items.forEachIndexed { index, item ->
                    if (index > 0) out.append(',')
                    if (pretty) {
                        out.append('\n')
                        indent(out, depth + 1)
                    }
                    write(item, out, pretty, depth + 1)
                }
                if (pretty) {
                    out.append('\n')
                    indent(out, depth)
                }
                out.append(']')
            }
            is JsonValue.Obj -> {
                if (value.fields.isEmpty()) {
                    out.append("{}")
                    return
                }
                out.append('{')
                var first = true
                for ((key, field) in value.fields) {
                    if (!first) out.append(',')
                    first = false
                    if (pretty) {
                        out.append('\n')
                        indent(out, depth + 1)
                    }
                    writeString(key, out)
                    out.append(':')
                    if (pretty) out.append(' ')
                    write(field, out, pretty, depth + 1)
                }
                if (pretty) {
                    out.append('\n')
                    indent(out, depth)
                }
                out.append('}')
            }
        }
    }

    private fun indent(out: StringBuilder, depth: Int) {
        repeat(depth) { out.append("  ") }
    }

    private fun writeString(value: String, out: StringBuilder) {
        out.append('"')
        for (ch in value) {
            when (ch) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\b' -> out.append("\\b")
                '\u000C' -> out.append("\\f")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        out.append("\\u")
                        out.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        out.append(ch)
                    }
                }
            }
        }
        out.append('"')
    }

    private class Parser(private val text: String) {
        private var pos = 0

        fun atEnd(): Boolean = pos >= text.length

        fun fail(message: String): Nothing = throw JsonException("$message at position $pos")

        fun skipWhitespace() {
            while (pos < text.length) {
                when (text[pos]) {
                    ' ', '\t', '\n', '\r' -> pos++
                    else -> return
                }
            }
        }

        fun parseValue(depth: Int): JsonValue {
            if (depth > 128) fail("nesting too deep")
            skipWhitespace()
            if (atEnd()) fail("unexpected end of input")
            return when (val ch = text[pos]) {
                '{' -> parseObject(depth)
                '[' -> parseArray(depth)
                '"' -> JsonValue.Str(parseString())
                't' -> {
                    expectLiteral("true")
                    JsonValue.Bool(true)
                }
                'f' -> {
                    expectLiteral("false")
                    JsonValue.Bool(false)
                }
                'n' -> {
                    expectLiteral("null")
                    JsonValue.Null
                }
                else -> {
                    if (ch == '-' || ch in '0'..'9') parseNumber() else fail("unexpected character '$ch'")
                }
            }
        }

        private fun expectLiteral(literal: String) {
            if (!text.startsWith(literal, pos)) fail("expected $literal")
            pos += literal.length
        }

        private fun parseObject(depth: Int): JsonValue.Obj {
            pos++ // {
            val fields = LinkedHashMap<String, JsonValue>()
            skipWhitespace()
            if (pos < text.length && text[pos] == '}') {
                pos++
                return JsonValue.Obj(fields)
            }
            while (true) {
                skipWhitespace()
                if (atEnd()) fail("unterminated object")
                if (text[pos] != '"') fail("expected object key")
                val key = parseString()
                skipWhitespace()
                if (atEnd() || text[pos] != ':') fail("expected ':' after object key")
                pos++
                val value = parseValue(depth + 1)
                fields[key] = value
                skipWhitespace()
                if (atEnd()) fail("unterminated object")
                when (text[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return JsonValue.Obj(fields)
                    }
                    else -> fail("expected ',' or '}' in object")
                }
            }
        }

        private fun parseArray(depth: Int): JsonValue.Arr {
            pos++ // [
            val items = ArrayList<JsonValue>()
            skipWhitespace()
            if (pos < text.length && text[pos] == ']') {
                pos++
                return JsonValue.Arr(items)
            }
            while (true) {
                val value = parseValue(depth + 1)
                items.add(value)
                skipWhitespace()
                if (atEnd()) fail("unterminated array")
                when (text[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return JsonValue.Arr(items)
                    }
                    else -> fail("expected ',' or ']' in array")
                }
            }
        }

        private fun parseString(): String {
            pos++ // opening quote
            val out = StringBuilder()
            while (true) {
                if (atEnd()) fail("unterminated string")
                val ch = text[pos++]
                when {
                    ch == '"' -> return out.toString()
                    ch == '\\' -> {
                        if (atEnd()) fail("unterminated escape")
                        when (val esc = text[pos++]) {
                            '"' -> out.append('"')
                            '\\' -> out.append('\\')
                            '/' -> out.append('/')
                            'b' -> out.append('\b')
                            'f' -> out.append('\u000C')
                            'n' -> out.append('\n')
                            'r' -> out.append('\r')
                            't' -> out.append('\t')
                            'u' -> {
                                if (pos + 4 > text.length) fail("short unicode escape")
                                val hex = text.substring(pos, pos + 4)
                                val code = hex.toIntOrNull(16) ?: fail("invalid unicode escape")
                                pos += 4
                                out.append(code.toChar())
                            }
                            else -> fail("invalid escape '\\$esc'")
                        }
                    }
                    ch.code < 0x20 -> fail("unescaped control character in string")
                    else -> out.append(ch)
                }
            }
        }

        private fun parseNumber(): JsonValue.Num {
            val start = pos
            if (text[pos] == '-') pos++
            if (atEnd()) fail("invalid number")
            if (text[pos] == '0') {
                pos++
            } else if (text[pos] in '1'..'9') {
                while (pos < text.length && text[pos] in '0'..'9') pos++
            } else {
                fail("invalid number")
            }
            if (pos < text.length && text[pos] == '.') {
                pos++
                if (atEnd() || text[pos] !in '0'..'9') fail("invalid fractional number")
                while (pos < text.length && text[pos] in '0'..'9') pos++
            }
            if (pos < text.length && (text[pos] == 'e' || text[pos] == 'E')) {
                pos++
                if (pos < text.length && (text[pos] == '+' || text[pos] == '-')) pos++
                if (atEnd() || text[pos] !in '0'..'9') fail("invalid exponent")
                while (pos < text.length && text[pos] in '0'..'9') pos++
            }
            val raw = text.substring(start, pos)
            val value = raw.toDoubleOrNull() ?: fail("invalid number")
            if (!value.isFinite()) fail("number out of range")
            return JsonValue.Num(value, raw)
        }
    }
}

fun parseJsonObject(text: String): JsonValue.Obj = Json.parse(text).obj("json")
