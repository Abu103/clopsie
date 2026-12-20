package org.clopsie.app.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.clopsie.app.bridge.commands.AppOpsCatalog
import org.clopsie.app.bridge.commands.AppOpsParser
import org.clopsie.app.bridge.commands.BackupIncludeList
import org.clopsie.app.bridge.commands.CommandBuilders
import org.clopsie.app.bridge.commands.ContextParser
import org.clopsie.app.bridge.commands.DynamicGuards
import org.clopsie.app.bridge.commands.InputScript
import org.clopsie.app.bridge.commands.InputStep
import org.clopsie.app.bridge.commands.NetPolicyParser
import org.clopsie.app.bridge.commands.PackageDetailsParser
import org.clopsie.app.bridge.commands.PackageListParser
import org.clopsie.app.bridge.commands.PackageSafety
import org.clopsie.app.bridge.commands.PermissionCatalog
import org.clopsie.app.bridge.commands.PidofParser
import org.clopsie.app.bridge.commands.SafetyDecision
import org.clopsie.app.bridge.commands.WmSizeParser
import org.clopsie.app.privilege.RecordingCommandPolicy

class CommandBuildersTest {
    @Test
    fun packageValidationRejectsInjectionAndLeadingDashes() {
        CommandBuilders.requirePackage("com.example.app")
        CommandBuilders.requirePackage("a.b_1.c")
        for (bad in listOf("", "-pkg", "com..app", "com.example.app;rm", "com example", "com.example/app", "1com.app", "com.app\n")) {
            assertThrows(IllegalArgumentException::class.java) { CommandBuilders.requirePackage(bad) }
        }
    }

    @Test
    fun argvBuildersUseAbsolutePathsAndClosedArgv() {
        assertEquals(
            listOf("/system/bin/pm", "disable-user", "--user", "0", "com.example.app"),
            CommandBuilders.pmDisableUser("com.example.app"),
        )
        assertEquals(
            listOf("/system/bin/pm", "enable", "--user", "0", "com.example.app"),
            CommandBuilders.pmEnable("com.example.app"),
        )
        assertEquals(
            listOf("/system/bin/pm", "default-state", "--user", "0", "com.example.app"),
            CommandBuilders.pmDefaultState("com.example.app"),
        )
        assertEquals(
            listOf("/system/bin/pm", "grant", "--user", "0", "com.example.app", "android.permission.CAMERA"),
            CommandBuilders.pmGrant("com.example.app", "android.permission.CAMERA"),
        )
        assertEquals(
            listOf("/system/bin/appops", "set", "--user", "0", "--uid", "com.example.app", "CAMERA", "ignore"),
            CommandBuilders.appOpsSet("com.example.app", "CAMERA", "ignore", uidScoped = true),
        )
        assertEquals(
            listOf("/system/bin/appops", "set", "--user", "0", "com.example.app", "CAMERA", "deny"),
            CommandBuilders.appOpsSet("com.example.app", "CAMERA", "deny", uidScoped = false),
        )
        assertEquals(
            listOf("/system/bin/cmd", "netpolicy", "set", "restrict-background", "true"),
            CommandBuilders.netPolicySetGlobal(true),
        )
        assertEquals(
            listOf("/system/bin/cmd", "netpolicy", "add", "restrict-background-whitelist", "10234"),
            CommandBuilders.netPolicySetUid("restrict-background-whitelist", 10234, add = true),
        )
        assertEquals(
            listOf("/system/bin/input", "tap", "100", "200"),
            CommandBuilders.inputTap(100, 200),
        )
        assertEquals(
            listOf("/system/bin/input", "text", "hello%sworld"),
            CommandBuilders.inputText("hello world"),
        )
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.inputText("bad%text") }
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.inputText("héllo") }
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.inputText("line\nbreak") }
        assertEquals(
            listOf("/system/bin/input", "keyevent", "4"),
            CommandBuilders.inputKey(4),
        )
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.inputKey(26) } // POWER not allowed
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.inputKey(999) }
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.dropboxPrint("evil_tag") }
        assertEquals(
            listOf("/system/bin/dumpsys", "dropbox", "--print", "data_app_crash"),
            CommandBuilders.dropboxPrint("data_app_crash"),
        )
        assertEquals(
            listOf("/system/bin/logcat", "-d", "-b", "crash", "-b", "main", "-b", "system", "-t", "100", "--pid=123"),
            CommandBuilders.logcat(100, listOf("crash", "main", "system"), 123),
        )
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.logcat(0, listOf("main"), null) }
        assertThrows(IllegalArgumentException::class.java) { CommandBuilders.logcat(10, listOf("evil"), null) }
    }

    @Test
    fun tarBuildersValidateRootsAndTempPaths() {
        assertEquals(
            listOf(
                "/system/bin/tar", "--selinux", "--numeric-owner", "--no-recursion", "-czf", "-",
                "-C", "/data/user/0", "--null", "-T", "/data/local/tmp/clopsie-test/list",
            ),
            CommandBuilders.tarCreateGzip("/data/user/0", "/data/local/tmp/clopsie-test/list"),
        )
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilders.tarCreateGzip("/data/user/0/../10", "/data/local/tmp/clopsie-x/list")
        }
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilders.tarCreateGzip("/data/user/0", "/sdcard/evil")
        }
        assertThrows(IllegalArgumentException::class.java) {
            CommandBuilders.tarExtractGzip("/sdcard/a.tar.gz", "/data/local/tmp/clopsie-x")
        }
        val extract = CommandBuilders.tarExtractGzip("/data/local/tmp/clopsie-x/a.tar.gz", "/data/local/tmp/clopsie-x/extract")
        assertTrue(extract.contains("-o"))
        assertFalse(extract.contains("--selinux"))
        assertFalse(extract.contains("--no-same-owner"))
    }

    @Test
    fun packageListParserUsesExactPackageToken() {
        val output = "package:org.clopsie.app.evil uid:10235\npackage:org.clopsie.app uid:10234\npackage:com.example.app uid:10123"
        assertTrue(PackageListParser.exactPackagePresent(output, "org.clopsie.app"))
        assertFalse(PackageListParser.exactPackagePresent(output, "org.clopsie"))
        assertEquals(10234, PackageListParser.uidFor(output, "org.clopsie.app"))
        assertEquals(3, PackageListParser.parse(output).size)
        assertNull(PackageListParser.uidFor(output, "org.clopsie"))
    }

    @Test
    fun dumpsysParserReadsStateAndRuntimePermissions() {
        val fixture = """
            Package [com.example.app] (abc):
              versionCode=42 minSdk=26 targetSdk=36
              appId=10123
              dataDir=/data/user/0/com.example.app
              runtime permissions:
                android.permission.CAMERA: granted=false, flags=[ USER_SET ]
                android.permission.RECORD_AUDIO: granted=true, flags=[ USER_SET | USER_FIXED ]
                android.permission.ACCESS_FINE_LOCATION: granted=true, flags=[ POLICY_FIXED ]
              install permissions:
                android.permission.INTERNET: granted=true, flags=[ SYSTEM_FIXED ]
              User 0: ceDataInode=1 installed=true hidden=false stopped=false enabled=1
        """.trimIndent()
        val parsed = PackageDetailsParser.parse("com.example.app", fixture)
        assertEquals(42L, parsed.versionCode)
        assertEquals(10123, parsed.appId)
        assertEquals("/data/user/0/com.example.app", parsed.dataDir)
        assertEquals(1, parsed.enabled)
        assertFalse(parsed.isDisabled)
        assertEquals(3, parsed.runtimePermissions.size)
        assertTrue(parsed.runtimePermissions.getValue("android.permission.RECORD_AUDIO").isUserFixed)
        assertTrue(parsed.runtimePermissions.getValue("android.permission.ACCESS_FINE_LOCATION").isPolicyFixed)
        assertFalse(parsed.runtimePermissions.containsKey("android.permission.INTERNET"))
        val disabled = PackageDetailsParser.parse("com.example.app", fixture.replace("enabled=1", "enabled=3"))
        assertTrue(disabled.isDisabled)
    }

    @Test
    fun dumpsysParserPrefersTheUserZeroLineEnabledToken() {
        val fixture = """
            Package [com.example.app] (abc):
              appId=10123
              User 0: ceDataInode=1 installed=true hidden=false stopped=false enabled=2
              User 10: ceDataInode=2 installed=true hidden=false stopped=false enabled=0
              Packages:
                Package [com.example.other] (def):
                  User 0: ceDataInode=3 installed=true hidden=false stopped=false enabled=1
        """.trimIndent()
        assertEquals(2, PackageDetailsParser.parse("com.example.app", fixture).enabled)

        val wrapped = """
            Package [com.example.app] (abc):
              User 0: ceDataInode=1 installed=true
                enabled=4
        """.trimIndent()
        assertEquals(4, PackageDetailsParser.parse("com.example.app", wrapped).enabled)
    }

    @Test
    fun appOpsParserMatchesCatalogAndIgnoresUnknown() {
        val output = """
            CAMERA: ignore; time=+1m2s
            RECORD_AUDIO: allow; time=+1m
            android:coarse_location: deny; rejectTime=+5s
            UNKNOWN_OP: default
        """.trimIndent()
        val entries = AppOpsParser.parse(output)
        assertEquals("ignore", AppOpsParser.entryFor(output, "CAMERA")?.mode)
        assertEquals("deny", AppOpsParser.entryFor(output, "COARSE_LOCATION")?.mode)
        assertNotNull(AppOpsCatalog.find("CAMERA"))
        assertNull(AppOpsCatalog.find("UNKNOWN_OP"))
        assertEquals("foreground", AppOpsCatalog.modeForToken("FOREGROUND"))
        assertNull(AppOpsCatalog.modeForToken("bogus"))
    }

    @Test
    fun netPolicyAndOtherParsers() {
        assertFalse(NetPolicyParser.parseGlobalRestrictBackground("Restrict background data: disabled")!!)
        assertTrue(NetPolicyParser.parseGlobalRestrictBackground("Restrict background data: enabled")!!)
        assertNull(NetPolicyParser.parseGlobalRestrictBackground("something else"))
        assertEquals(setOf(10123, 10124), NetPolicyParser.parseUidList("Restrict background whitelist: 10123, 10124"))
        assertEquals(setOf(1000, 10234), PidofParser.parse("1000\n10234"))
        assertEquals(720 to 1600, WmSizeParser.parse("Physical size: 1080x2400\nOverride size: 720x1600"))
        assertEquals(1080 to 2400, WmSizeParser.parse("Physical size: 1080x2400"))
        assertEquals("u:object_r:app_data_file:s0:c1,c2", ContextParser.parse("u:object_r:app_data_file:s0:c1,c2 /data/user/0/com.example.app"))
    }

    @Test
    fun inputScriptValidationEnforcesBoundsAndAllowlists() {
        val ok = listOf(
            InputStep("tap", x1 = 10, y1 = 20),
            InputStep("swipe", x1 = 1, y1 = 2, x2 = 3, y2 = 4, durationMs = 300),
            InputStep("text", text = "hello world 1.2"),
            InputStep("key", keyCode = 4),
            InputStep("wait", waitMs = 5000),
        )
        assertNull(InputScript.validate(ok, 1080, 2400))
        assertNotNull(InputScript.validate(emptyList(), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("tap", x1 = 1080, y1 = 0)), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("tap", x1 = -1, y1 = 0)), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("key", keyCode = 26)), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("wait", waitMs = 5001)), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("text", text = "a".repeat(201))), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("text", text = "100%")), 1080, 2400))
        assertNotNull(InputScript.validate(listOf(InputStep("swipe", x1 = 0, y1 = 0, x2 = 1, y2 = 1, durationMs = 10001)), 1080, 2400))
        val tooMany = List(InputScript.MAX_STEPS + 1) { InputStep("tap", x1 = 0, y1 = 0) }
        assertNotNull(InputScript.validate(tooMany, 1080, 2400))
        val parsed = InputScript.parseSteps(InputScript.toJson(ok))
        assertEquals(ok.size, parsed.size)
        val audit = InputScript.auditTarget(InputStep("text", text = "secret"), 1)
        assertFalse(audit.toString().contains("secret"))
        assertTrue(audit.toString().contains("textLength"))
    }

    @Test
    fun packageSafetyBlocksCoreRootManagersAndDynamicGuards() {
        assertTrue(PackageSafety.check("org.clopsie.app") is SafetyDecision.Blocked)
        assertTrue(PackageSafety.check("com.android.systemui") is SafetyDecision.Blocked)
        assertTrue(PackageSafety.check("com.topjohnwu.magisk") is SafetyDecision.Blocked)
        assertTrue(PackageSafety.check("moe.shizuku.privileged.api") is SafetyDecision.Blocked)
        assertTrue(PackageSafety.check("com.google.android.gms") is SafetyDecision.SoftBlocked)
        assertTrue(PackageSafety.check("com.example.app") is SafetyDecision.Allowed)
        val guards = DynamicGuards(
            launcherPackages = setOf("com.example.launcher"),
            inputMethodPackages = setOf("com.example.ime"),
            defaultImePackage = "com.example.ime",
            dialerPackages = setOf("com.example.dialer"),
            smsPackages = setOf("com.example.sms"),
            deviceAdminPackages = setOf("com.example.admin"),
            accessibilityPackages = setOf("com.example.a11y"),
            alwaysOnVpnPackage = "com.example.vpn",
        )
        for (pkg in listOf(
            "com.example.launcher",
            "com.example.ime",
            "com.example.dialer",
            "com.example.sms",
            "com.example.admin",
            "com.example.a11y",
            "com.example.vpn",
        )) {
            assertTrue(pkg, PackageSafety.check(pkg, guards) is SafetyDecision.Blocked)
        }
        val unverified = guards.copy(unverified = setOf("launcher"))
        val failClosed = PackageSafety.check("com.example.app", unverified)
        assertTrue(failClosed is SafetyDecision.Blocked && failClosed.code == "GUARDS_UNAVAILABLE")
    }

    @Test
    fun backupIncludeListSkipsExcludedTreesAndUnsafeNames() {
        assertTrue(BackupIncludeList.shouldInclude("com.example.app", true, false))
        assertTrue(BackupIncludeList.shouldInclude("com.example.app/files/db", false, true))
        assertFalse(BackupIncludeList.shouldInclude("com.example.app/cache/x", false, true))
        assertFalse(BackupIncludeList.shouldInclude("com.example.app/code_cache/x", false, true))
        assertFalse(BackupIncludeList.shouldInclude("com.example.app/lib/x.so", false, true))
        assertFalse(BackupIncludeList.shouldInclude("com.example.app/../x", false, true))
        assertFalse(BackupIncludeList.shouldInclude("/abs", false, true))
        assertFalse(BackupIncludeList.shouldInclude("com.example.app/bad\nname", false, true))
        val encoded = BackupIncludeList.encodeNullSeparated(listOf("a", "b"))
        assertEquals("a\u0000b\u0000", String(encoded))
    }

    @Test
    fun recordingCommandPolicyOnlyAllowsRecordingCommands() {
        assertTrue(RecordingCommandPolicy.isAllowed("/system/bin/getevent -pl 2>/dev/null"))
        assertTrue(RecordingCommandPolicy.isAllowed("mkdir -p -- '/sdcard/Movies/Clopsie/id 1'"))
        assertTrue(RecordingCommandPolicy.isAllowed("test -s '/sdcard/Movies/Clopsie/id 1/recording-part-1.mp4'"))
        assertTrue(RecordingCommandPolicy.isAllowed("rm -rf -- '/sdcard/Movies/Clopsie/it'\\''s'"))
        assertTrue(
            RecordingCommandPolicy.isAllowed(
                "cp -- '/sdcard/Movies/Clopsie/id 1/recording-part-1.mp4' '/data/user/0/org.clopsie.app/files/a b.mp4'",
            ),
        )
        assertFalse(RecordingCommandPolicy.isAllowed("id"))
        assertFalse(RecordingCommandPolicy.isAllowed("pm disable-user --user 0 com.example.app"))
        assertFalse(RecordingCommandPolicy.isAllowed("rm -rf -- /sdcard/../data"))
        assertFalse(RecordingCommandPolicy.isAllowed("mkdir -p -- /sdcard/x; id"))
        assertFalse(RecordingCommandPolicy.isAllowed("cp -- 'a' 'b' 'c'"))
    }

    @Test
    fun suShimHasNoConfigFileAndUsesAbsoluteSystemBinPaths() {
        val socket = BridgeAuth.newSocketName()
        val command = SuShim.buildSuCommand("/data/app/~~abc/org.clopsie.app-xyz/base.apk", socket)
        assertTrue(command.contains("org.clopsie.app.bridge.broker.BrokerMain"))
        assertTrue(command.contains("/system/bin/pm path org.clopsie.app"))
        assertTrue(command.contains("/system/bin/app_process /system/bin"))
        assertTrue(command.contains("/system/bin/sed"))
        assertTrue(command.contains("/system/bin/head"))
        assertFalse(command.contains("CONFIG_PATH"))
        assertFalse(command.contains("bridge-session-"))
        assertThrows(IllegalArgumentException::class.java) {
            SuShim.buildSuCommand("/sdcard/base.apk", socket)
        }
        assertThrows(IllegalArgumentException::class.java) {
            SuShim.buildSuCommand("/data/app/org.clopsie.app-1/base.apk", "bad-socket")
        }
    }

    @Test
    fun permissionCatalogValidatesNames() {
        assertTrue(PermissionCatalog.isValidName("android.permission.CAMERA"))
        assertFalse(PermissionCatalog.isValidName("com.example.permission.CAMERA"))
        assertFalse(PermissionCatalog.isValidName("android.permission.camera"))
        assertFalse(PermissionCatalog.isValidName("android.permission.CAMERA;id"))
        assertNotNull(PermissionCatalog.info("android.permission.CAMERA").description)
    }
}
