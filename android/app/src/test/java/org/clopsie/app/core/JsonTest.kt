package org.clopsie.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JsonTest {
    @Test
    fun parsesAndStringifiesRoundTrip() {
        val source = "{\"name\":\"Clopsie\",\"array\":[1,2.5,true,false,null],\"nested\":{\"quote\":\"a\\\"b\\\\c\\n\",\"unicode\":\"\\u263a\"}}"
        val parsed = Json.parse(source).obj()
        assertEquals("Clopsie", parsed.requireString("name"))
        val array = parsed.requireArray("array")
        assertEquals(5, array.items.size)
        assertEquals(1L, (array.items[0] as JsonValue.Num).asLong())
        assertEquals(2.5, (array.items[1] as JsonValue.Num).value, 0.0001)
        assertEquals(true, (array.items[2] as JsonValue.Bool).value)
        assertEquals(false, (array.items[3] as JsonValue.Bool).value)
        assertTrue(array.items[4] is JsonValue.Null)
        val nested = parsed.requireObject("nested")
        assertEquals("a\"b\\c\n", nested.requireString("quote"))
        assertEquals("\u263a", nested.requireString("unicode"))

        val encoded = Json.stringify(parsed)
        assertEquals(parsed, Json.parse(encoded))
        val pretty = Json.stringify(parsed, pretty = true)
        assertTrue(pretty.contains("\n"))
        assertEquals(parsed, Json.parse(pretty))
    }

    @Test
    fun preservesLargeIntegers() {
        val document = buildJson { put("big", Long.MAX_VALUE) }
        val encoded = Json.stringify(document)
        assertEquals("{\"big\":9223372036854775807}", encoded)
        assertEquals(Long.MAX_VALUE, Json.parse(encoded).obj().requireLong("big"))
    }

    @Test
    fun handlesEmptyContainersAndAccessors() {
        val parsed = Json.parse("{\"empty\":{},\"list\":[]}").obj()
        assertTrue(parsed.requireObject("empty").fields.isEmpty())
        assertTrue(parsed.requireArray("list").items.isEmpty())
        assertNull(parsed.optString("missing"))
        assertNull(parsed.optLong("missing"))
        assertNull(parsed.optObject("missing"))
        assertEquals(emptyList<String>(), parsed.requireArray("list").strings())
    }

    @Test
    fun escapesControlCharactersWhenWriting() {
        val encoded = Json.stringify(jsonString("line1\nline2\t\u0001\"\\"))
        assertTrue(encoded.contains("\\n"))
        assertTrue(encoded.contains("\\t"))
        assertTrue(encoded.contains("\\u0001"))
        assertEquals("line1\nline2\t\u0001\"\\", (Json.parse(encoded) as JsonValue.Str).value)
    }

    @Test(expected = JsonException::class)
    fun rejectsTrailingData() {
        Json.parse("{\"a\":1} extra")
    }

    @Test(expected = JsonException::class)
    fun rejectsUnterminatedString() {
        Json.parse("{\"a\":\"oops}")
    }

    @Test(expected = JsonException::class)
    fun rejectsUnknownEscape() {
        Json.parse("\"\\q\"")
    }

    @Test(expected = JsonException::class)
    fun rejectsNonIntegerForLong() {
        val parsed = Json.parse("{\"n\":1.5}").obj()
        parsed.requireLong("n")
    }

    @Test(expected = JsonException::class)
    fun rejectsWrongTypeAccessor() {
        val parsed = Json.parse("{\"n\":\"text\"}").obj()
        parsed.requireLong("n")
    }

    @Test
    fun jsonObjectBuilderSupportsAllPrimitiveTypes() {
        val obj = buildJson {
            put("s", "text")
            put("l", 42L)
            put("i", 7)
            put("b", true)
            putNull("n")
            put("arr", jsonArr(listOf(jsonString("x"))))
        }
        val round = Json.parse(Json.stringify(obj)).obj()
        assertEquals("text", round.requireString("s"))
        assertEquals(42L, round.requireLong("l"))
        assertEquals(7L, round.requireLong("i"))
        assertEquals(true, round.requireBoolean("b"))
        assertTrue(round.fields["n"] is JsonValue.Null)
        assertEquals(listOf("x"), round.requireArray("arr").strings())
        assertFalse(Json.stringify(JsonValue.Arr(emptyList())).contains("\n"))
    }
}
