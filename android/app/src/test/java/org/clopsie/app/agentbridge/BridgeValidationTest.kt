package org.clopsie.app.agentbridge

import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeValidationTest {
    private val baseCapabilities = BridgeProtocol.BASE_CAPABILITIES.toSet()
    private val tinyJpeg = "/9j/4AAQSkZJRgABAQAAAQABAAD/2Q=="

    private fun roundTrip(text: String, capabilities: Set<String> = baseCapabilities): JsonValue.Obj {
        val message = BridgeValidation.validate(bridgeJson(text), capabilities)
        return BridgeMessageEncoder.encode(message, capabilities)
    }

    @Test
    fun contractFixturesRoundTrip() {
        // Values copied from packages/agent-bridge/test/fixtures/agent-bridge-v1.json.
        val fixtures = listOf(
            "helloPc" to """{"type":"hello","protocol":1,"device":{"id":"22222222-2222-4222-8222-222222222222","name":"Test PC","platform":"windows","version":"0.1.0"},"capabilities":["snapshot","diff","events","screenshot","actions"]}""",
            "helloPhone" to """{"type":"hello","protocol":1,"device":{"id":"11111111-1111-4111-8111-111111111111","name":"Mock Pixel","platform":"android","version":"0.1.0"},"capabilities":["snapshot","diff","events","screenshot","actions"]}""",
            "subscribe" to """{"type":"subscribe","includeScreenshots":false,"maxFps":5,"maxEvents":500}""",
            "snapshot" to """{"type":"snapshot","seq":1,"timestamp":1760000000000,"package":"com.clopsie.mock","screen":{"width":1080,"height":2400},"nodes":[{"ref":"n1","role":"window","label":"Home","flags":["enabled"],"bounds":[0,0,1080,2400]},{"ref":"n2","role":"button","label":"Save","flags":["clickable","enabled"],"bounds":[48,1900,672,2010],"parent":"n1","text":"Save"}]}""",
            "diffSnapshot" to """{"type":"snapshot","seq":2,"timestamp":1760000000100,"package":"com.clopsie.mock","screen":{"width":1080,"height":2400},"nodes":[{"ref":"n3","role":"edit","label":"Search","flags":["clickable","editable","enabled"],"bounds":[48,120,1032,220],"parent":"n1"}],"diff":{"baseSeq":1,"removed":[]}}""",
            "event" to """{"type":"event","seq":3,"timestamp":1760000000200,"event":"content","package":"com.clopsie.mock","detail":{"ref":"n3","changed":"text"}}""",
            "screenshot" to """{"type":"screenshot","seq":4,"timestamp":1760000000300,"format":"jpeg","width":1080,"height":2400,"data":"$tinyJpeg"}""",
            "capture" to """{"type":"capture","id":"capture-1"}""",
            "actionTap" to """{"type":"action","id":"action-1","action":"tap","ref":"n2"}""",
            "actionLongPress" to """{"type":"action","id":"action-2","action":"longPress","ref":"n2","durationMs":500}""",
            "actionSwipe" to """{"type":"action","id":"action-3","action":"swipe","x":[100,900],"y":[1000,200],"durationMs":300}""",
            "actionType" to """{"type":"action","id":"action-4","action":"type","text":"hello","ref":"n3"}""",
            "actionBack" to """{"type":"action","id":"action-5","action":"back"}""",
            "actionResult" to """{"type":"action.result","id":"action-1","ok":true}""",
            "actionResultError" to """{"type":"action.result","id":"action-2","ok":false,"error":"permission denied"}""",
            "ping" to """{"type":"ping","nonce":"nonce-1"}""",
            "pong" to """{"type":"pong","nonce":"nonce-1"}""",
            "error" to """{"type":"error","code":"unavailable","message":"screen locked"}""",
        )
        for ((name, text) in fixtures) {
            assertEquals(name, bridgeJson(text), roundTrip(text))
        }
    }

    @Test
    fun helloRequiresProtocolVersionOneAndABoundedDevice() {
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                bridgeJson(
                    """{"type":"hello","protocol":2,"device":{"id":"d","name":"n","platform":"android","version":"1"},"capabilities":[]}""",
                ),
            )
        }
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                bridgeJson(
                    """{"type":"hello","protocol":1,"device":{"id":"d","name":"n","platform":"beos","version":"1"},"capabilities":[]}""",
                ),
            )
        }
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                bridgeJson(
                    """{"type":"hello","protocol":1,"device":{"id":"d","name":"n","platform":"android","version":"1"},"capabilities":[],"extra":1}""",
                ),
            )
        }
    }

    @Test
    fun subscribeRangesAreBounded() {
        val valid = BridgeValidation.validate(
            buildJson {
                put("type", "subscribe")
                put("includeScreenshots", false)
                put("maxFps", BridgeProtocol.MAX_FPS_LIMIT)
                put("maxEvents", BridgeProtocol.MAX_EVENTS_LIMIT)
            },
        ) as SubscribeMessage
        assertEquals(BridgeProtocol.MAX_FPS_LIMIT, valid.maxFps)
        assertEquals(BridgeProtocol.MAX_EVENTS_LIMIT, valid.maxEvents)

        val invalid = listOf(
            buildJson {
                put("type", "subscribe")
                put("includeScreenshots", false)
                put("maxFps", 0)
                put("maxEvents", 1)
            },
            buildJson {
                put("type", "subscribe")
                put("includeScreenshots", false)
                put("maxFps", BridgeProtocol.MAX_FPS_LIMIT + 1)
                put("maxEvents", 1)
            },
            buildJson {
                put("type", "subscribe")
                put("includeScreenshots", false)
                put("maxFps", 1)
                put("maxEvents", 0)
            },
            buildJson {
                put("type", "subscribe")
                put("includeScreenshots", false)
                put("maxFps", 1)
                put("maxEvents", BridgeProtocol.MAX_EVENTS_LIMIT + 1)
            },
            buildJson {
                put("type", "subscribe")
                put("includeScreenshots", "yes")
                put("maxFps", 1)
                put("maxEvents", 1)
            },
        )
        for (message in invalid) {
            assertThrows(BridgeProtocolException::class.java) { BridgeValidation.validate(message) }
        }
    }

    @Test
    fun unknownKeysAreRejectedPerType() {
        val invalid = listOf(
            """{"type":"ping","nonce":"n","extra":true}""",
            """{"type":"capture","id":"c1","x":1}""",
            """{"type":"action","id":"a1","action":"tap","ref":"n1","text":"x"}""",
            """{"type":"action.result","id":"a1","ok":true,"code":"stale_ref"}""",
            """{"type":"event","seq":1,"timestamp":1,"event":"focus","package":"p","bogus":1}""",
        )
        for (text in invalid) {
            assertThrows(text, BridgeProtocolException::class.java) {
                BridgeValidation.validate(bridgeJson(text))
            }
        }
    }

    @Test
    fun actionVariantsAreValidated() {
        val capabilities = setOf("scroll", "focus")
        val tap = BridgeValidation.validate(
            bridgeJson("""{"type":"action","id":"a1","action":"tap","x":10,"y":20}"""),
        ) as ActionMessage
        assertEquals(10, tap.x)
        assertEquals(20, tap.y)
        assertNull(tap.ref)

        val invalid = listOf(
            """{"type":"action","id":"a1","action":"tap","ref":"n1","x":10,"y":20}""",
            """{"type":"action","id":"a1","action":"tap"}""",
            """{"type":"action","id":"a1","action":"tap","x":10}""",
            """{"type":"action","id":"a1","action":"swipe","x":[1,2],"y":[3]}""",
            """{"type":"action","id":"a1","action":"back","ref":"n1"}""",
        )
        for (text in invalid) {
            assertThrows(text, BridgeProtocolException::class.java) {
                BridgeValidation.validate(bridgeJson(text))
            }
        }

        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                buildJson {
                    put("type", "action")
                    put("id", "a1")
                    put("action", "type")
                    put("text", "x".repeat(BridgeProtocol.MAX_ACTION_TEXT_BYTES + 1))
                },
            )
        }

        val scroll = BridgeValidation.validate(
            bridgeJson("""{"type":"action","id":"a1","action":"scroll","direction":"forward"}"""),
            capabilities,
        ) as ActionMessage
        assertEquals("forward", scroll.direction)

        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                bridgeJson("""{"type":"action","id":"a1","action":"scroll","direction":"diagonal"}"""),
                capabilities,
            )
        }
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson("""{"type":"action","id":"a1","action":"scroll"}"""), capabilities)
        }
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                bridgeJson("""{"type":"action","id":"a1","action":"scroll","direction":"forward","ref":"n1","x":1,"y":2}"""),
                capabilities,
            )
        }
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson("""{"type":"action","id":"a1","action":"focus"}"""), capabilities)
        }
        val focus = BridgeValidation.validate(
            bridgeJson("""{"type":"action","id":"a1","action":"focus","ref":"n1"}"""),
            capabilities,
        ) as ActionMessage
        assertEquals("n1", focus.ref)
    }

    @Test
    fun nodeTreesMustBeAcyclicAndComplete() {
        val duplicate = """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10,"height":10},"nodes":[{"ref":"n1","role":"window","bounds":[0,0,10,10]},{"ref":"n1","role":"button","bounds":[0,0,1,1]}]}"""
        val missingParent = """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10,"height":10},"nodes":[{"ref":"n1","role":"window","bounds":[0,0,10,10],"parent":"n9"}]}"""
        val cycle = """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10,"height":10},"nodes":[{"ref":"n1","role":"window","bounds":[0,0,10,10],"parent":"n2"},{"ref":"n2","role":"button","bounds":[0,0,1,1],"parent":"n1"}]}"""
        val badBounds = """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10,"height":10},"nodes":[{"ref":"n1","role":"window","bounds":[10,0,0,10]}]}"""
        for (text in listOf(duplicate, missingParent, cycle, badBounds)) {
            assertThrows(text, BridgeProtocolException::class.java) {
                BridgeValidation.validate(bridgeJson(text))
            }
        }
    }

    @Test
    fun screenshotDataMustBeBoundedJpegBase64() {
        val invalid = listOf(
            """{"type":"screenshot","seq":1,"timestamp":1,"format":"jpeg","width":10,"height":10,"data":"!!!!"}""",
            """{"type":"screenshot","seq":1,"timestamp":1,"format":"png","width":10,"height":10,"data":"$tinyJpeg"}""",
            """{"type":"screenshot","seq":1,"timestamp":1,"format":"jpeg","width":10,"height":10,"data":"aGVsbG8="}""",
        )
        for (text in invalid) {
            assertThrows(text, BridgeProtocolException::class.java) {
                BridgeValidation.validate(bridgeJson(text))
            }
        }
    }

    @Test
    fun v11SnapshotFieldsAreGatedByPcCapabilities() {
        val json = """{"type":"snapshot","seq":10,"timestamp":1760000000400,"package":"com.example.app","screen":{"width":720,"height":1600},"truncated":true,"nodes":[{"ref":"n2","role":"button","flags":[],"bounds":[48,1900,672,2010],"package":"com.example.app"}]}"""
        val capabilities = setOf("snapshot-truncated", "node-package")
        val decoded = BridgeValidation.validate(bridgeJson(json), capabilities) as SnapshotMessage
        assertTrue(decoded.truncated)
        assertEquals("com.example.app", decoded.nodes.single().packageName)
        assertEquals(bridgeJson(json), BridgeMessageEncoder.encode(decoded, capabilities))

        val bare = BridgeMessageEncoder.encode(decoded, emptySet())
        assertFalse(bare.fields.containsKey("truncated"))
        val bareNode = (bare.fields["nodes"] as JsonValue.Arr).items.single() as JsonValue.Obj
        assertFalse(bareNode.fields.containsKey("package"))

        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(json), emptySet())
        }
    }

    @Test
    fun v11ScreenshotCaptureIdIsGatedByPcCapabilities() {
        val json = """{"type":"screenshot","seq":9,"timestamp":1760000000300,"format":"jpeg","width":720,"height":1600,"data":"$tinyJpeg","captureId":"capture-1"}"""
        val capabilities = setOf("capture-id")
        val decoded = BridgeValidation.validate(bridgeJson(json), capabilities) as ScreenshotMessage
        assertEquals("capture-1", decoded.captureId)
        assertEquals(bridgeJson(json), BridgeMessageEncoder.encode(decoded, capabilities))
        val bare = BridgeMessageEncoder.encode(decoded, emptySet())
        assertFalse(bare.fields.containsKey("captureId"))
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(json), emptySet())
        }
    }

    @Test
    fun v11ActionErrorCodeFieldsAreGatedAndNormalized() {
        val json = """{"type":"action.result","id":"a1","ok":false,"error":"ref n12 is stale","code":"stale_ref","elapsedMs":12}"""
        val capabilities = setOf("action-error-code")
        val decoded = BridgeValidation.validate(bridgeJson(json), capabilities) as ActionResultMessage
        assertEquals("stale_ref", decoded.code)
        assertEquals(12L, decoded.elapsedMs)
        assertEquals(bridgeJson(json), BridgeMessageEncoder.encode(decoded, capabilities))

        val bare = BridgeMessageEncoder.encode(decoded, emptySet())
        assertFalse(bare.fields.containsKey("code"))
        assertFalse(bare.fields.containsKey("elapsedMs"))

        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(json), emptySet())
        }
        val unknown = BridgeValidation.validate(
            bridgeJson("""{"type":"action.result","id":"a1","ok":false,"code":"some_future_code"}"""),
            capabilities,
        ) as ActionResultMessage
        assertEquals("failed", unknown.code)
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(
                bridgeJson("""{"type":"action.result","id":"a1","ok":false,"elapsedMs":-1}"""),
                capabilities,
            )
        }
    }

    @Test
    fun v11ScrollAndFocusActionsAreGatedByPhoneCapabilities() {
        val scroll = """{"type":"action","id":"a1","action":"scroll","ref":"n12","direction":"forward"}"""
        assertEquals(bridgeJson(scroll), roundTrip(scroll, setOf("scroll")))
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(scroll), emptySet())
        }

        val focus = """{"type":"action","id":"a3","action":"focus","ref":"n9"}"""
        assertEquals(bridgeJson(focus), roundTrip(focus, setOf("focus")))
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(focus), emptySet())
        }
    }
}
