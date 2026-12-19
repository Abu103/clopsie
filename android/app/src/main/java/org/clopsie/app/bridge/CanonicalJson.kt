package org.clopsie.app.bridge

import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue

object CanonicalJson {
    fun canonical(value: JsonValue): String = when (value) {
        is JsonValue.Null -> "null"
        is JsonValue.Bool -> if (value.value) "true" else "false"
        is JsonValue.Num -> Json.stringify(value)
        is JsonValue.Str -> Json.stringify(value)
        is JsonValue.Arr -> value.items.joinToString(",", "[", "]") { canonical(it) }
        is JsonValue.Obj -> value.fields.keys.sorted().joinToString(",", "{", "}") { key ->
            Json.stringify(JsonValue.Str(key)) + ":" + canonical(value.fields.getValue(key))
        }
    }

    fun sha256(value: JsonValue): String = sha256Hex(canonical(value))
}
