package org.clopsie.app.agentbridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM tests for the v1.2 launch policy (design section 3 and 5, contract
 * v1.2 additions): package and URL allowlists plus URL summary redaction.
 */
class BridgeLaunchPolicyTest {

    @Test
    fun packageNamesFollowTheContractPatternAndBound() {
        val valid = listOf(
            "com.android.settings",
            "org.clopsie.app",
            "a.b",
            "A1.b_2",
            "com." + "a".repeat(251),
        )
        for (value in valid) {
            assertTrue("expected valid package: $value", BridgeLaunchPolicy.isValidPackageName(value))
        }
        val invalid = listOf(
            "",
            "settings",
            ".com.example",
            "com..example",
            "com.1example",
            "com.example.",
            "com.example-app",
            "com." + "a".repeat(252),
            "com.example\napp",
            "com.example app",
            "com.\u00e4pp",
        )
        for (value in invalid) {
            assertFalse("expected invalid package: $value", BridgeLaunchPolicy.isValidPackageName(value))
        }
    }

    @Test
    fun urlsAreLimitedToAbsoluteHttpHttpsWithAValidHost() {
        val maxUrl = "https://example.com/" + "a".repeat(2028)
        val valid = mapOf(
            "https://example.com/a?b=1#c" to "https://example.com/a?b=1#c",
            "HTTP://example.com:8080/x" to "http://example.com:8080/x",
            "https://127.0.0.1:9/x" to "https://127.0.0.1:9/x",
            "https://[::1]:8443/x" to "https://[::1]:8443/x",
            "https://example.com" to "https://example.com",
            "https://example.com/path;param?q=1#f" to "https://example.com/path;param?q=1#f",
            maxUrl to maxUrl,
        )
        for ((input, expected) in valid) {
            assertEquals("canonical form of $input", expected, BridgeLaunchPolicy.validateUrl(input))
            assertTrue("isValidUrl($input)", BridgeLaunchPolicy.isValidUrl(input))
        }

        val invalid = listOf(
            "",
            "example.com",
            "/relative",
            "//example.com",
            "ftp://example.com",
            "javascript:alert(1)",
            "file:///sdcard/x",
            "content://x/y",
            "data:text/html,x",
            "intent://x#Intent;end",
            "tel:+100",
            "sms:+100",
            "mailto:a@b.c",
            "http://user:pass@example.com",
            "http://@example.com",
            "https://user@example.com",
            "https://exa mple.com",
            "https://example.com/a\nb",
            "https://example.com/a\u0000b",
            "https://example.com/a\u007fb",
            "https://example.com/a\u0085b",
            "https://example.com/a\u00a0b",
            "https://example.com\\@evil.example",
            "https://example.com/" + "a".repeat(2029),
            "https://example.com:65536/x",
            "https://example.com:abc/x",
            "https://:8080/x",
            "https://",
            "https:///x",
            "https://example..com/x",
            "https://\u4f8b\u3048.jp/x",
            "https://example.com/%zz",
        )
        for (value in invalid) {
            assertNull("expected invalid URL: $value", BridgeLaunchPolicy.validateUrl(value))
            assertFalse("isValidUrl($value)", BridgeLaunchPolicy.isValidUrl(value))
        }
    }

    @Test
    fun urlSummaryRedactionKeepsOnlyTheOrigin() {
        assertEquals(
            "https://example.com:8443",
            BridgeLaunchPolicy.redactUrlToOrigin("https://example.com:8443/secret?token=abc#frag"),
        )
        assertEquals(
            "http://example.com",
            BridgeLaunchPolicy.redactUrlToOrigin("http://example.com:80/a?b#c"),
        )
        assertEquals(
            "https://example.com",
            BridgeLaunchPolicy.redactUrlToOrigin("https://example.com:443/a"),
        )
        assertEquals(
            "http://example.com:8080",
            BridgeLaunchPolicy.redactUrlToOrigin("HTTP://Example.COM:8080/secret"),
        )
        assertEquals(
            "https://[::1]:8443",
            BridgeLaunchPolicy.redactUrlToOrigin("https://[::1]:8443/x?y=1"),
        )
        assertEquals(
            "https://example.com",
            BridgeLaunchPolicy.redactUrlToOrigin("https://user:pass@example.com/secret?token=1"),
        )
        assertEquals("(invalid URL)", BridgeLaunchPolicy.redactUrlToOrigin("not a url"))
        assertEquals("(invalid URL)", BridgeLaunchPolicy.redactUrlToOrigin("javascript:alert(1)"))
        assertEquals("(invalid URL)", BridgeLaunchPolicy.redactUrlToOrigin(""))
    }

    @Test
    fun shadeModesAreOpenOrDismiss() {
        assertTrue(BridgeLaunchPolicy.isValidShadeMode("open"))
        assertTrue(BridgeLaunchPolicy.isValidShadeMode("dismiss"))
        assertFalse(BridgeLaunchPolicy.isValidShadeMode("close"))
        assertFalse(BridgeLaunchPolicy.isValidShadeMode(""))
        assertFalse(BridgeLaunchPolicy.isValidShadeMode("OPEN"))
    }

    @Test
    fun v12CapabilitiesGateImeActionOnApi30() {
        assertEquals(
            setOf("launch-app", "open-url", "notification-shade"),
            BridgeProtocol.v12CapabilitiesForApi(29),
        )
        assertEquals(
            setOf("launch-app", "open-url", "notification-shade", "ime-action"),
            BridgeProtocol.v12CapabilitiesForApi(30),
        )
        assertEquals(
            setOf("launch-app", "open-url", "notification-shade", "ime-action"),
            BridgeProtocol.v12CapabilitiesForApi(31),
        )
    }
}
