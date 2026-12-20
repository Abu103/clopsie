package org.clopsie.app.bridge

import java.util.Random
import org.clopsie.app.bridge.redact.Redactor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RedactorTest {
    @Test
    fun redactsKeyValueJsonBearerAndKnownKeyShapes() {
        val cases = listOf(
            "password = supersecret" to "supersecret",
            "pwd: hunter2" to "hunter2",
            "{\"token\":\"abc123secret\"}" to "abc123secret",
            "\"api_key\":\"key-value-1\"" to "key-value-1",
            "\\\"refresh_token\\\":\\\"refresh123\\\"" to "refresh123",
            "Authorization: Bearer abcdefghijklmnop" to "abcdefghijklmnop",
            "x-api-key: some-api-key-value" to "some-api-key-value",
            "apikey=myapikeyvalue" to "myapikeyvalue",
            "session_id=sessionvalue123" to "sessionvalue123",
            "cookie=session=abc" to "abc",
            "key sk-1234567890abcdef" to "sk-1234567890abcdef",
            "google AIzaSyA1234567890abcdefghijklmnop" to "AIzaSyA1234567890abcdefghijklmnop",
            "github ghp_1234567890abcdefghij1234567890" to "ghp_1234567890abcdefghij1234567890",
            "slack xoxb-1234567890-abcdef" to "xoxb-1234567890-abcdef",
            "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop" to "eyJhbGciOiJIUzI1NiJ9",
        )
        for ((input, secret) in cases) {
            val result = Redactor.redactLine(input)
            assertFalse("leaked $secret in ${result.text}", result.text.contains(secret))
            assertTrue("expected redaction in ${result.text}", result.text.contains("[redacted"))
        }
    }

    @Test
    fun redactsEmailIpPhoneQueryFragmentUserinfoAndPaths() {
        val email = Redactor.redactLine("contact alice@example.com for help")
        assertFalse(email.text.contains("alice@example.com"))
        assertTrue(email.text.contains("[redacted-email]"))
        assertEquals(1, email.counts["email"])

        val ip4 = Redactor.redactLine("from 192.168.1.25 port 443")
        assertFalse(ip4.text.contains("192.168.1.25"))
        assertTrue(ip4.text.contains("[redacted-ip]"))
        val ip6 = Redactor.redactLine("peer fe80::1 and 2001:db8::dead:beef")
        assertFalse(ip6.text.contains("fe80::1"))
        assertFalse(ip6.text.contains("2001:db8::dead:beef"))
        assertTrue(ip6.text.contains("[redacted-ip]"))

        val number = Redactor.redactLine("call +1 (555) 123-4567 now")
        assertFalse(number.text.contains("555"))
        assertTrue(number.text.contains("[redacted-number]"))

        val url = Redactor.redactLine("open https://user:pass@example.com/path?token=secretvalue&x=1#fragvalue")
        assertFalse(url.text.contains("user:pass"))
        assertFalse(url.text.contains("secretvalue"))
        assertFalse(url.text.contains("fragvalue"))
        assertTrue(url.text.contains("[redacted-query]"))
        assertTrue(url.text.contains("[redacted]"))

        val paths = Redactor.redactLine("saved /storage/emulated/0/DCIM/photo.jpg and /sdcard/Download/secret.txt")
        assertFalse(paths.text.contains("DCIM/photo.jpg"))
        assertFalse(paths.text.contains("Download/secret.txt"))
        assertTrue(paths.text.contains("/storage/emulated/0/[redacted-path]"))
        assertTrue(paths.text.contains("/sdcard/[redacted-path]"))
    }

    @Test
    fun redactsCloudPatNpmHfTelegramAndLongHexShapes() {
        val cases = listOf(
            "aws AKIAIOSFODNN7EXAMPLE" to "AKIAIOSFODNN7EXAMPLE",
            "github github_pat_11AAAfakefakefake_0123456789abcdefghij" to
                "github_pat_11AAAfakefakefake_0123456789abcdefghij",
            "npm npm_0123456789abcdefghijklmnopqrstuvwxyz" to
                "npm_0123456789abcdefghijklmnopqrstuvwxyz",
            "hf hf_0123456789abcdefghijklmnopqrstuvwxyz" to
                "hf_0123456789abcdefghijklmnopqrstuvwxyz",
            "telegram 123456789:AAHfakeTokenForTestsOnly_0123456789" to
                "123456789:AAHfakeTokenForTestsOnly_0123456789",
            "hex 0123456789abcdef0123456789abcdef0123456789abcdef" to
                "0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        for ((input, secret) in cases) {
            val result = Redactor.redactLine(input)
            assertFalse("leaked $secret in ${result.text}", result.text.contains(secret))
            assertTrue("expected redaction in ${result.text}", result.text.contains("[redacted]"))
        }
    }

    @Test
    fun statefulPemBlocksAndNfkcAreHandled() {
        val redactor = Redactor()
        val begin = redactor.redactLine("-----BEGIN PRIVATE KEY-----")
        assertTrue(begin.text.contains("[redacted-pem]"))
        val body = redactor.redactLine("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7")
        assertTrue(body.text.contains("[redacted-pem]"))
        val end = redactor.redactLine("-----END PRIVATE KEY-----")
        assertTrue(end.text.contains("[redacted-pem]"))
        val after = redactor.redactLine("normal line")
        assertEquals("normal line", after.text)

        val fullwidth = Redactor.redactLine("ｐａｓｓｗｏｒｄ＝ｓｅｃｒｅｔｖａｌｕｅ")
        assertFalse(fullwidth.text.contains("ｓｅｃｒｅｔｖａｌｕｅ"))
        assertFalse(fullwidth.text.contains("secretvalue"))
        assertTrue(fullwidth.text.contains("[redacted]"))
    }

    @Test
    fun preservesPackagesPermissionsTimestampsAndErrorCodes() {
        val line = "2026-12-19T18:30:00.123Z op=package.setEnabled pkg=com.example.app permission=android.permission.CAMERA errorCode=STALE_STATE logcat 12-19 18:30:00.123"
        val result = Redactor.redactLine(line)
        assertTrue(result.text.contains("2026-12-19T18:30:00.123Z"))
        assertTrue(result.text.contains("com.example.app"))
        assertTrue(result.text.contains("android.permission.CAMERA"))
        assertTrue(result.text.contains("STALE_STATE"))
        assertTrue(result.text.contains("12-19 18:30:00.123"))
    }

    @Test
    fun longLinesAreTruncatedAndLongBase64RunsRedacted() {
        val base64 = "A".repeat(100)
        val line = "blob " + base64 + " tail"
        val redacted = Redactor.redactLine(line)
        assertFalse(redacted.text.contains(base64))
        assertTrue(redacted.text.contains("[redacted]"))

        val longLine = "x".repeat(Redactor.MAX_LINE_CHARS + 500)
        val truncated = Redactor.redactLine(longLine)
        assertTrue(truncated.truncated)
        assertTrue(truncated.text.length <= Redactor.MAX_LINE_CHARS)
    }

    @Test(timeout = 20000)
    fun eightKibFuzzNeverThrowsAndStaysBounded() {
        val random = Random(42)
        val alphabet = ("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" +
            ".:/@=_-\\\"'{}[]()<>?&#%+* \t\n,;").toCharArray()
        val seeds = listOf(
            "password=",
            "Authorization: Bearer ",
            "https://user:pass@example.com/?a=b#c",
            "-----BEGIN PRIVATE KEY-----",
            "alice@example.com",
            "192.168.1.1",
            "fe80::1",
            "+1 (555) 123-4567",
            "sk-",
            "eyJ",
            "A".repeat(64),
        )
        repeat(40) { iteration ->
            val length = 1 + random.nextInt(8192)
            val builder = StringBuilder(length + 64)
            while (builder.length < length) {
                if (random.nextInt(5) == 0) {
                    builder.append(seeds[random.nextInt(seeds.size)])
                } else {
                    builder.append(alphabet[random.nextInt(alphabet.size)])
                }
            }
            val input = builder.toString().take(8192)
            val result = Redactor().redactLine(input)
            assertTrue("line ${iteration} too long: ${result.text.length}", result.text.length <= Redactor.MAX_LINE_CHARS)
        }
    }

    @Test
    fun auditRedactionKeepsProtectedFields() {
        val value = org.clopsie.app.core.buildJson {
            put("package", "com.example.app")
            put("error", "token=secretvalue contact a@b.com")
        }
        val redacted = AuditRedaction.redactJson(value) as org.clopsie.app.core.JsonValue.Obj
        assertEquals("com.example.app", (redacted.fields["package"] as org.clopsie.app.core.JsonValue.Str).value)
        val error = (redacted.fields["error"] as org.clopsie.app.core.JsonValue.Str).value
        assertFalse(error.contains("secretvalue"))
        assertFalse(error.contains("a@b.com"))
    }
}
