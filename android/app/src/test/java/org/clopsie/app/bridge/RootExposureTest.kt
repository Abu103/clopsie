package org.clopsie.app.bridge

import org.clopsie.app.privilege.BootPropertyProbeData
import org.clopsie.app.privilege.FindingStatus
import org.clopsie.app.privilege.ManagerProbeData
import org.clopsie.app.privilege.MountProbeData
import org.clopsie.app.privilege.RootDetectionProbes
import org.clopsie.app.privilege.RootExposureData
import org.clopsie.app.privilege.RootExposureHelper
import org.clopsie.app.privilege.RootPathProbeData
import org.clopsie.app.privilege.SuProbeData
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RootExposureTest {
    @Test
    fun suAndManagerProbesReportDetectedNotDetectedAndBlockedHonestly() {
        val found = RootExposureHelper.buildReport(
            RootExposureData(
                su = SuProbeData(foundPath = "/system/bin/su"),
                managers = ManagerProbeData(checked = true, installed = listOf("com.topjohnwu.magisk")),
                mounts = MountProbeData(readOk = true, evidence = listOf("magisk /system/bin overlay")),
                bootProperties = BootPropertyProbeData(
                    values = mapOf(
                        "ro.boot.verifiedbootstate" to "orange",
                        "ro.boot.flash.locked" to "0",
                        "ro.boot.vbmeta.device_state" to "unlocked",
                        "ro.debuggable" to "1",
                        "ro.secure" to "0",
                        "ro.build.tags" to "test-keys",
                        "ro.build.type" to "userdebug",
                    ),
                ),
                rootPaths = listOf(RootPathProbeData("/data/adb", FindingStatus.DETECTED, "exists")),
            ),
        )
        val su = found.first { it.title == "su binary" }
        assertEquals(FindingStatus.DETECTED, su.status)
        val magisk = found.first { it.title == "Magisk" }
        assertEquals(FindingStatus.DETECTED, magisk.status)
        val kernelSu = found.first { it.title == "KernelSU" }
        assertEquals(FindingStatus.NOT_DETECTED, kernelSu.status)
        assertEquals(FindingStatus.DETECTED, found.first { it.title == "Mount table" }.status)
        assertTrue(found.filter { it.section == RootExposureHelper.SECTION_BOOT }.all { it.status == FindingStatus.DETECTED })
        val text = RootExposureHelper.formatReport(found)
        assertTrue(text.contains("Play Integrity"))
        assertTrue(text.contains("does not hide root"))

        val blocked = RootExposureHelper.buildReport(
            RootExposureData(
                su = SuProbeData(foundPath = null, blockedPath = "/su/bin/su", blockedEvidence = "blocked"),
                managers = ManagerProbeData(checked = false, error = "Package visibility check was blocked."),
                mounts = MountProbeData(readOk = false),
                bootProperties = BootPropertyProbeData(
                    values = emptyMap(),
                    errors = RootExposureHelper.bootProperties.toSet(),
                ),
                rootPaths = listOf(RootPathProbeData("/data/adb", FindingStatus.COULD_NOT_CHECK, "blocked")),
            ),
        )
        assertEquals(FindingStatus.COULD_NOT_CHECK, blocked.first { it.title == "su binary" }.status)
        assertEquals(FindingStatus.COULD_NOT_CHECK, blocked.first { it.title == "Root manager packages" }.status)
        assertEquals(FindingStatus.COULD_NOT_CHECK, blocked.first { it.title == "Mount table" }.status)
        assertTrue(blocked.filter { it.section == RootExposureHelper.SECTION_BOOT }.all { it.status == FindingStatus.COULD_NOT_CHECK })
        assertEquals(FindingStatus.COULD_NOT_CHECK, blocked.first { it.title == "/data/adb" }.status)
    }

    @Test
    fun bootPropertyClassificationIsReportOnlyAndNeverClaimsCleanWhenMissing() {
        assertEquals(FindingStatus.DETECTED, RootExposureHelper.classifyBootProperty("ro.boot.verifiedbootstate", "yellow").first)
        assertEquals(FindingStatus.NOT_DETECTED, RootExposureHelper.classifyBootProperty("ro.boot.verifiedbootstate", "green").first)
        assertEquals(FindingStatus.COULD_NOT_CHECK, RootExposureHelper.classifyBootProperty("ro.boot.verifiedbootstate", null).first)
        assertEquals(FindingStatus.DETECTED, RootExposureHelper.classifyBootProperty("ro.boot.flash.locked", "0").first)
        assertEquals(FindingStatus.NOT_DETECTED, RootExposureHelper.classifyBootProperty("ro.boot.flash.locked", "1").first)
        assertEquals(FindingStatus.DETECTED, RootExposureHelper.classifyBootProperty("ro.boot.vbmeta.device_state", "unlocked").first)
        assertEquals(FindingStatus.NOT_DETECTED, RootExposureHelper.classifyBootProperty("ro.boot.vbmeta.device_state", "locked").first)
        assertEquals(FindingStatus.DETECTED, RootExposureHelper.classifyBootProperty("ro.debuggable", "1").first)
        assertEquals(FindingStatus.NOT_DETECTED, RootExposureHelper.classifyBootProperty("ro.secure", "1").first)
        assertEquals(FindingStatus.DETECTED, RootExposureHelper.classifyBootProperty("ro.build.tags", "test-keys").first)
        assertEquals(FindingStatus.NOT_DETECTED, RootExposureHelper.classifyBootProperty("ro.build.tags", "release-keys").first)
        assertEquals(FindingStatus.DETECTED, RootExposureHelper.classifyBootProperty("ro.build.type", "eng").first)
        assertEquals(FindingStatus.NOT_DETECTED, RootExposureHelper.classifyBootProperty("ro.build.type", "user").first)
        assertEquals(FindingStatus.COULD_NOT_CHECK, RootExposureHelper.classifyBootProperty("ro.build.type", "weird").first)
    }

    @Test
    fun injectedProbesCollectWithoutDeviceAndBlockedPathsAreNotNotDetected() {
        val probes = RootDetectionProbes(context = null)
        val data = probes.collect(
            statPath = { path ->
                when {
                    path == "/system/bin/su" -> RootPathProbeData(path, FindingStatus.DETECTED, "exists")
                    path == "/data/adb" -> RootPathProbeData(path, FindingStatus.COULD_NOT_CHECK, "blocked")
                    else -> RootPathProbeData(path, FindingStatus.NOT_DETECTED, "absent")
                }
            },
            readText = { path ->
                if (path == "/proc/self/mountinfo") "123 1 0:1 / / rw - overlay overlay /system" else null
            },
            packageInstalled = { pkg -> pkg == "me.weishu.kernelsu" },
            runGetprop = { name -> if (name == "ro.build.type") "user" else null },
        )
        assertEquals("/system/bin/su", data.su.foundPath)
        assertTrue(data.managers.checked)
        assertTrue("me.weishu.kernelsu" in data.managers.installed)
        assertTrue(data.mounts.readOk)
        assertFalse(data.mounts.evidence.isEmpty())
        assertTrue("ro.build.type" in data.bootProperties.values)
        assertTrue("ro.boot.flash.locked" in data.bootProperties.errors)
        val report = RootExposureHelper.buildReport(data)
        assertEquals(FindingStatus.COULD_NOT_CHECK, report.first { it.title == "/data/adb" }.status)
    }
}
