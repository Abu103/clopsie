package org.clopsie.app.link

import org.clopsie.app.core.Json
import org.clopsie.app.core.arr
import org.clopsie.app.core.obj
import org.clopsie.app.core.requireString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class LinkConformanceTest {
    @Test
    fun validSharedControlMessagesDecodeAndRoundTrip() {
        val fixture = ConformanceFixtures.loadObject("control-messages.json")
        val valid = fixture.fields["valid"]!!.arr("valid").items
        for (entry in valid) {
            val item = entry.obj("valid item")
            val name = item.requireString("name")
            val messageValue = item.fields["message"]!!
            val decoded = LinkMessageCodec.decode(Json.stringify(messageValue))
            val encoded = LinkMessageCodec.encode(decoded)
            assertEquals("round-trip failed for $name", messageValue, Json.parse(encoded))
        }
    }

    @Test
    fun invalidSharedControlMessagesAreRejected() {
        val fixture = ConformanceFixtures.loadObject("control-messages.json")
        val invalid = fixture.fields["invalid"]!!.arr("invalid").items
        for (entry in invalid) {
            val item = entry.obj("invalid item")
            val name = item.requireString("name")
            val json = Json.stringify(item.fields["message"]!!)
            assertThrows("expected rejection for $name", LinkProtocolException::class.java) {
                LinkMessageCodec.decode(json)
            }
        }
    }
}
