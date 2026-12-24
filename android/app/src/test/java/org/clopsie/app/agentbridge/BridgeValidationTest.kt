package org.clopsie.app.agentbridge

import org.clopsie.app.core.JsonObjectBuilder
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonInt
import org.clopsie.app.core.jsonString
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

    private fun assertValid(message: JsonValue.Obj, capabilities: Set<String> = baseCapabilities) {
        BridgeValidation.validate(message, capabilities)
    }

    private fun assertInvalid(message: JsonValue.Obj, capabilities: Set<String> = baseCapabilities) {
        assertThrows(BridgeProtocolException::class.java) { BridgeValidation.validate(message, capabilities) }
    }

    private fun nodeJson(block: JsonObjectBuilder.() -> Unit = {}): JsonValue.Obj = buildJson {
        put("ref", "n1")
        put("role", "window")
        put("bounds", jsonArr(listOf(jsonInt(0), jsonInt(0), jsonInt(10), jsonInt(10))))
        block()
    }

    private fun snapshotJson(
        node: JsonValue.Obj = nodeJson(),
        packageName: String = "com.example.app",
        width: Int = 1080,
        height: Int = 2400,
    ): JsonValue.Obj = buildJson {
        put("type", "snapshot")
        put("seq", 1)
        put("timestamp", 1_760_000_000_000L)
        put("package", packageName)
        put("screen", buildJson {
            put("width", width)
            put("height", height)
        })
        put("nodes", jsonArr(listOf(node)))
    }

    @Test
    fun nodeLabelAndTextCapsMatchThePcValidator() {
        assertValid(snapshotJson(nodeJson { put("label", "l".repeat(BridgeProtocol.MAX_LABEL_CHARS)) }))
        assertInvalid(snapshotJson(nodeJson { put("label", "l".repeat(BridgeProtocol.MAX_LABEL_CHARS + 1)) }))
        assertValid(snapshotJson(nodeJson { put("text", "t".repeat(BridgeProtocol.MAX_TEXT_CHARS)) }))
        assertInvalid(snapshotJson(nodeJson { put("text", "t".repeat(BridgeProtocol.MAX_TEXT_CHARS + 1)) }))
    }

    @Test
    fun nodeFlagCapsMatchThePcValidator() {
        assertValid(snapshotJson(nodeJson { put("flags", jsonArr(List(BridgeProtocol.MAX_FLAGS) { jsonString("f") })) }))
        assertInvalid(
            snapshotJson(nodeJson { put("flags", jsonArr(List(BridgeProtocol.MAX_FLAGS + 1) { jsonString("f") })) }),
        )
        assertValid(
            snapshotJson(nodeJson { put("flags", jsonArr(listOf(jsonString("f".repeat(BridgeProtocol.MAX_FLAG_CHARS))))) }),
        )
        assertInvalid(
            snapshotJson(
                nodeJson { put("flags", jsonArr(listOf(jsonString("f".repeat(BridgeProtocol.MAX_FLAG_CHARS + 1))))) },
            ),
        )
        assertInvalid(snapshotJson(nodeJson { put("flags", jsonArr(listOf(jsonString("")))) }))
    }

    @Test
    fun eventDetailCapsMatchThePcValidator() {
        fun event(detail: JsonValue): JsonValue.Obj = buildJson {
            put("type", "event")
            put("seq", 1)
            put("timestamp", 1)
            put("event", "content")
            put("package", "com.example.app")
            put("detail", detail)
        }
        // JSON.stringify wraps the string in two quotes, exactly as the PC measures it.
        assertValid(event(jsonString("x".repeat(BridgeProtocol.MAX_EVENT_DETAIL_BYTES - 2))))
        assertInvalid(event(jsonString("x".repeat(BridgeProtocol.MAX_EVENT_DETAIL_BYTES - 1))))

        var nested: JsonValue = jsonString("leaf")
        repeat(8) { nested = jsonArr(listOf(nested)) }
        assertValid(event(nested))
        assertInvalid(event(jsonArr(listOf(nested))))

        assertValid(event(jsonArr((1..1000).map { jsonInt(it) })))
        assertInvalid(event(jsonArr((1..1001).map { jsonInt(it) })))

        assertValid(event(buildJson { repeat(256) { put("k$it", it) } }))
        assertInvalid(event(buildJson { repeat(257) { put("k$it", it) } }))
        assertValid(event(buildJson { put("k".repeat(128), 1) }))
        assertInvalid(event(buildJson { put("k".repeat(129), 1) }))
    }

    @Test
    fun screenshotSizeCapMatchesThePcValidator() {
        fun jpeg(bytes: Int): String {
            val data = ByteArray(bytes)
            data[0] = 0xFF.toByte()
            data[1] = 0xD8.toByte()
            data[2] = 0xFF.toByte()
            return java.util.Base64.getEncoder().encodeToString(data)
        }
        fun screenshot(data: String): JsonValue.Obj = buildJson {
            put("type", "screenshot")
            put("seq", 1)
            put("timestamp", 1)
            put("format", "jpeg")
            put("width", 10)
            put("height", 10)
            put("data", data)
        }
        assertValid(screenshot(jpeg(BridgeProtocol.MAX_SCREENSHOT_BYTES)))
        assertInvalid(screenshot(jpeg(BridgeProtocol.MAX_SCREENSHOT_BYTES + 1)))
        // Exactly the base64 char limit but two bytes over the byte limit: only the
        // decoded-size check can reject this one.
        assertInvalid(screenshot(jpeg(BridgeProtocol.MAX_SCREENSHOT_BYTES + 2)))
        assertInvalid(screenshot(""))
        assertInvalid(screenshot(jpeg(16) + "A"))
        assertInvalid(screenshot("!!!!"))
        assertInvalid(screenshot(java.util.Base64.getEncoder().encodeToString(ByteArray(16))))
    }

    @Test
    fun refAndIdPatternsMatchThePcValidator() {
        assertValid(snapshotJson(nodeJson { put("ref", "n" + "a".repeat(BridgeProtocol.MAX_REF_CHARS - 1)) }))
        assertInvalid(snapshotJson(nodeJson { put("ref", "n" + "a".repeat(BridgeProtocol.MAX_REF_CHARS)) }))
        assertInvalid(snapshotJson(nodeJson { put("ref", "bad ref") }))
        assertInvalid(snapshotJson(nodeJson { put("ref", "bad/ref") }))
        assertInvalid(snapshotJson(nodeJson { put("parent", "bad ref") }))
        assertValid(buildJson {
            put("type", "capture")
            put("id", "a".repeat(BridgeProtocol.MAX_ID_CHARS))
        })
        assertInvalid(buildJson {
            put("type", "capture")
            put("id", "a".repeat(BridgeProtocol.MAX_ID_CHARS + 1))
        })
        assertInvalid(buildJson {
            put("type", "capture")
            put("id", "bad id")
        })
    }

    @Test
    fun screenDimensionCapMatchesThePcValidator() {
        assertValid(snapshotJson(width = 1, height = BridgeProtocol.MAX_SCREEN_DIMENSION))
        assertInvalid(snapshotJson(width = 0))
        assertInvalid(snapshotJson(height = BridgeProtocol.MAX_SCREEN_DIMENSION + 1))
        assertInvalid(
            bridgeJson(
                """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10.5,"height":10},"nodes":[]}""",
            ),
        )
    }

    @Test
    fun stringCapsMatchThePcValidator() {
        assertValid(snapshotJson(packageName = "p".repeat(BridgeProtocol.MAX_PACKAGE_CHARS)))
        assertInvalid(snapshotJson(packageName = "p".repeat(BridgeProtocol.MAX_PACKAGE_CHARS + 1)))

        val nodeCaps = baseCapabilities + "node-package"
        assertValid(
            snapshotJson(nodeJson { put("package", "p".repeat(BridgeProtocol.MAX_PACKAGE_CHARS)) }),
            nodeCaps,
        )
        assertInvalid(
            snapshotJson(nodeJson { put("package", "p".repeat(BridgeProtocol.MAX_PACKAGE_CHARS + 1)) }),
            nodeCaps,
        )
        assertInvalid(snapshotJson(nodeJson { put("package", "") }), nodeCaps)

        assertValid(snapshotJson(nodeJson { put("role", "r".repeat(BridgeProtocol.MAX_ROLE_CHARS)) }))
        assertInvalid(snapshotJson(nodeJson { put("role", "r".repeat(BridgeProtocol.MAX_ROLE_CHARS + 1)) }))

        fun event(name: String): JsonValue.Obj = buildJson {
            put("type", "event")
            put("seq", 1)
            put("timestamp", 1)
            put("event", name)
            put("package", "p")
        }
        assertValid(event("e".repeat(BridgeProtocol.MAX_EVENT_NAME_CHARS)))
        assertInvalid(event("e".repeat(BridgeProtocol.MAX_EVENT_NAME_CHARS + 1)))

        assertValid(buildJson {
            put("type", "ping")
            put("nonce", "n".repeat(BridgeProtocol.MAX_NONCE_CHARS))
        })
        assertInvalid(buildJson {
            put("type", "ping")
            put("nonce", "n".repeat(BridgeProtocol.MAX_NONCE_CHARS + 1))
        })

        assertValid(buildJson {
            put("type", "error")
            put("code", "c".repeat(BridgeProtocol.MAX_ERROR_CODE_CHARS))
            put("message", "m".repeat(BridgeProtocol.MAX_ERROR_MESSAGE_CHARS))
        })
        assertInvalid(buildJson {
            put("type", "error")
            put("code", "c".repeat(BridgeProtocol.MAX_ERROR_CODE_CHARS + 1))
            put("message", "m")
        })
        assertInvalid(buildJson {
            put("type", "error")
            put("code", "c")
            put("message", "m".repeat(BridgeProtocol.MAX_ERROR_MESSAGE_CHARS + 1))
        })

        fun hello(capabilities: List<String>): JsonValue.Obj = buildJson {
            put("type", "hello")
            put("protocol", 1)
            put("device", buildJson {
                put("id", "d")
                put("name", "n")
                put("platform", "android")
                put("version", "1")
            })
            put("capabilities", jsonArr(capabilities.map { jsonString(it) }))
        }
        assertValid(hello(List(64) { "cap" }))
        assertInvalid(hello(List(65) { "cap" }))
        assertValid(hello(listOf("c".repeat(128))))
        assertInvalid(hello(listOf("c".repeat(129))))
        assertInvalid(hello(listOf("")))
    }

    @Test
    fun boundsAndNumericCapsMatchThePcValidator() {
        fun bounds(left: Int, top: Int, right: Int, bottom: Int): JsonValue.Obj = snapshotJson(
            nodeJson {
                put("bounds", jsonArr(listOf(jsonInt(left), jsonInt(top), jsonInt(right), jsonInt(bottom))))
            },
        )
        assertValid(
            bounds(
                -BridgeProtocol.MAX_BOUNDS_VALUE,
                -BridgeProtocol.MAX_BOUNDS_VALUE,
                BridgeProtocol.MAX_BOUNDS_VALUE,
                BridgeProtocol.MAX_BOUNDS_VALUE,
            ),
        )
        assertInvalid(bounds(-BridgeProtocol.MAX_BOUNDS_VALUE - 1, 0, 10, 10))
        assertInvalid(bounds(0, 0, BridgeProtocol.MAX_BOUNDS_VALUE + 1, 10))
        assertInvalid(bounds(10, 0, 0, 10))

        assertValid(
            bridgeJson("""{"type":"action","id":"a1","action":"tap","x":${BridgeProtocol.MAX_ACTION_COORDINATE},"y":0}"""),
        )
        assertInvalid(
            bridgeJson(
                """{"type":"action","id":"a1","action":"tap","x":${BridgeProtocol.MAX_ACTION_COORDINATE + 1},"y":0}""",
            ),
        )
        assertValid(
            bridgeJson(
                """{"type":"action","id":"a1","action":"longPress","ref":"n1","durationMs":${BridgeProtocol.MAX_DURATION_MS}}""",
            ),
        )
        assertInvalid(
            bridgeJson(
                """{"type":"action","id":"a1","action":"longPress","ref":"n1","durationMs":${BridgeProtocol.MAX_DURATION_MS + 1}}""",
            ),
        )
        assertValid(buildJson {
            put("type", "action")
            put("id", "a1")
            put("action", "type")
            put("text", "x".repeat(BridgeProtocol.MAX_ACTION_TEXT_BYTES))
        })
        assertInvalid(buildJson {
            put("type", "action")
            put("id", "a1")
            put("action", "type")
            put("text", "x".repeat(BridgeProtocol.MAX_ACTION_TEXT_BYTES + 1))
        })

        assertInvalid(bridgeJson("""{"type":"event","seq":9007199254740992,"timestamp":1,"event":"e","package":"p"}"""))
        assertInvalid(
            bridgeJson("""{"type":"action.result","id":"a1","ok":false,"elapsedMs":9007199254740992}"""),
            setOf("action-error-code"),
        )
    }

    @Test
    fun fractionalTimestampAndBoundsAreDeliberatelyRejected() {
        // The PC validator accepts any finite non-negative timestamp and any finite
        // bounds coordinate. The Android validator is deliberately stricter: these are
        // phone-to-PC fields that the phone always emits as whole milliseconds/pixels,
        // and the Long/Int wire models cannot hold a fraction without silent loss.
        // This test pins that strictness; see BridgeValidation.timestampField.
        assertInvalid(bridgeJson("""{"type":"event","seq":1,"timestamp":1.5,"event":"focus","package":"p"}"""))
        assertInvalid(
            bridgeJson(
                """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10,"height":10},"nodes":[{"ref":"n1","role":"window","bounds":[0.5,0,10,10]}]}""",
            ),
        )
        // Integral values written as floats still parse, matching the PC's number handling.
        assertValid(bridgeJson("""{"type":"event","seq":1,"timestamp":1.0,"event":"focus","package":"p"}"""))
        assertValid(
            bridgeJson(
                """{"type":"snapshot","seq":1,"timestamp":1,"package":"p","screen":{"width":10,"height":10},"nodes":[{"ref":"n1","role":"window","bounds":[0,0,10.0,10]}]}""",
            ),
        )
    }

    private val v12Capabilities = setOf("launch-app", "open-url", "notification-shade", "ime-action")

    @Test
    fun v12ActionsRoundTripWithStrictFieldsAndCapabilityGates() {
        val launchJson = """{"type":"action","id":"a4","action":"launchApp","package":"com.android.settings"}"""
        assertEquals(bridgeJson(launchJson), roundTrip(launchJson, v12Capabilities))
        val openJson = """{"type":"action","id":"a5","action":"openUrl","url":"https://example.com/path?q=1"}"""
        assertEquals(bridgeJson(openJson), roundTrip(openJson, v12Capabilities))
        val shadeJson = """{"type":"action","id":"a6","action":"notificationShade","mode":"open"}"""
        assertEquals(bridgeJson(shadeJson), roundTrip(shadeJson, v12Capabilities))
        val imeJson = """{"type":"action","id":"a8","action":"imeAction"}"""
        assertEquals(bridgeJson(imeJson), roundTrip(imeJson, v12Capabilities))

        val canonical = BridgeValidation.validate(
            bridgeJson("""{"type":"action","id":"a9","action":"openUrl","url":"HTTP://example.com:8080/x"}"""),
            v12Capabilities,
        ) as ActionMessage
        assertEquals("http://example.com:8080/x", canonical.url)

        val gated = listOf(
            "launch-app" to launchJson,
            "open-url" to openJson,
            "notification-shade" to shadeJson,
            "ime-action" to imeJson,
        )
        for ((capability, json) in gated) {
            val without = v12Capabilities - capability
            assertThrows("$json without $capability", BridgeProtocolException::class.java) {
                BridgeValidation.validate(bridgeJson(json), without)
            }
        }
    }

    @Test
    fun v12ActionFieldsAreAllowlistedPerAction() {
        val invalid = listOf(
            // launchApp accepts package only.
            """{"type":"action","id":"a1","action":"launchApp"}""",
            """{"type":"action","id":"a1","action":"launchApp","package":"settings"}""",
            """{"type":"action","id":"a1","action":"launchApp","package":"com.${"a".repeat(252)}"}""",
            """{"type":"action","id":"a1","action":"launchApp","package":"com.example.app","ref":"n1"}""",
            """{"type":"action","id":"a1","action":"launchApp","package":"com.example.app","x":1,"y":2}""",
            """{"type":"action","id":"a1","action":"launchApp","package":"com.example.app","text":"x"}""",
            """{"type":"action","id":"a1","action":"launchApp","package":"com.example.app","durationMs":100}""",
            """{"type":"action","id":"a1","action":"launchApp","package":42}""",
            // openUrl accepts url only and enforces the shared URL policy.
            """{"type":"action","id":"a2","action":"openUrl"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"javascript:alert(1)"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"ftp://example.com/x"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"http://user:pass@example.com/x"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"https://example.com/a b"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"https://example.com/a\\b"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"https://\u4f8b\u3048.jp/x"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"https://example.com/${"a".repeat(2048)}"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"https://example.com/x","package":"com.example.app"}""",
            """{"type":"action","id":"a2","action":"openUrl","url":"https://example.com/x","ref":"n1"}""",
            // notificationShade accepts mode open|dismiss only.
            """{"type":"action","id":"a3","action":"notificationShade"}""",
            """{"type":"action","id":"a3","action":"notificationShade","mode":"close"}""",
            """{"type":"action","id":"a3","action":"notificationShade","mode":"OPEN"}""",
            """{"type":"action","id":"a3","action":"notificationShade","mode":"open","ref":"n1"}""",
            """{"type":"action","id":"a3","action":"notificationShade","mode":"open","url":"https://example.com"}""",
            // imeAction has no fields.
            """{"type":"action","id":"a4","action":"imeAction","ref":"n1"}""",
            """{"type":"action","id":"a4","action":"imeAction","x":1,"y":2}""",
            """{"type":"action","id":"a4","action":"imeAction","text":"x"}""",
            """{"type":"action","id":"a4","action":"imeAction","durationMs":100}""",
            """{"type":"action","id":"a4","action":"imeAction","package":"com.example.app"}""",
            """{"type":"action","id":"a4","action":"imeAction","mode":"open"}""",
        )
        for (text in invalid) {
            assertThrows(text, BridgeProtocolException::class.java) {
                BridgeValidation.validate(bridgeJson(text), v12Capabilities)
            }
        }
    }

    @Test
    fun v12PackageAndUrlBoundsMatchThePolicy() {
        val maxPackage = "com." + "a".repeat(251)
        val maxPackageMessage = """{"type":"action","id":"a1","action":"launchApp","package":"$maxPackage"}"""
        assertEquals(
            maxPackage,
            (BridgeValidation.validate(bridgeJson(maxPackageMessage), v12Capabilities) as ActionMessage).packageName,
        )
        val overPackage = """{"type":"action","id":"a1","action":"launchApp","package":"com.${"a".repeat(252)}"}"""
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(overPackage), v12Capabilities)
        }

        val maxUrl = "https://example.com/" + "a".repeat(2028)
        val maxUrlMessage = """{"type":"action","id":"a2","action":"openUrl","url":"$maxUrl"}"""
        assertEquals(
            maxUrl,
            (BridgeValidation.validate(bridgeJson(maxUrlMessage), v12Capabilities) as ActionMessage).url,
        )
        val overUrl = """{"type":"action","id":"a2","action":"openUrl","url":"https://example.com/${"a".repeat(2029)}"}"""
        assertThrows(BridgeProtocolException::class.java) {
            BridgeValidation.validate(bridgeJson(overUrl), v12Capabilities)
        }
    }

    @Test
    fun v12ActionErrorCodesAreClosedAndNormalized() {
        val newCodes = listOf(
            "app_not_found", "not_launchable", "invalid_url", "no_handler", "no_ime_target", "unsupported",
        )
        val capabilities = setOf("action-error-code")
        for (code in newCodes) {
            assertTrue("missing v1.2 code $code", code in BridgeProtocol.ACTION_ERROR_CODES)
            assertEquals(code, BridgeProtocol.normalizeActionErrorCode(code))
            val json = """{"type":"action.result","id":"a1","ok":false,"error":"failed","code":"$code","elapsedMs":5}"""
            val decoded = BridgeValidation.validate(bridgeJson(json), capabilities) as ActionResultMessage
            assertEquals(code, decoded.code)
            assertEquals(5L, decoded.elapsedMs)
            assertEquals(bridgeJson(json), BridgeMessageEncoder.encode(decoded, capabilities))
        }
        assertEquals("failed", BridgeProtocol.normalizeActionErrorCode("some_future_code"))
        val unknown = BridgeValidation.validate(
            bridgeJson("""{"type":"action.result","id":"a1","ok":false,"code":"some_future_code"}"""),
            capabilities,
        ) as ActionResultMessage
        assertEquals("failed", unknown.code)

        val bare = BridgeMessageEncoder.encode(
            ActionResultMessage("a1", false, "failed", "app_not_found", 5L),
            emptySet(),
        )
        assertFalse(bare.fields.containsKey("code"))
    }
}
