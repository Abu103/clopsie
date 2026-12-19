package org.clopsie.app.privilege

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PrivilegeTest {
    // ------------------------------------------------------------------
    // Shell quoting and screenrecord command building
    // ------------------------------------------------------------------

    @Test
    fun shellQuotingWrapsWordsAndEscapesSingleQuotes() {
        assertEquals("''", ShellQuoting.quote(""))
        assertEquals("'screenrecord'", ShellQuoting.quote("screenrecord"))
        assertEquals("'/sdcard/Movies/Clopsie/a b.mp4'", ShellQuoting.quote("/sdcard/Movies/Clopsie/a b.mp4"))
        assertEquals("'it'\\''s'", ShellQuoting.quote("it's"))
        assertEquals("'a'\\''b'\\''c'", ShellQuoting.quote("a'b'c"))
        assertEquals(
            "'su' '-c' 'id -u; echo hi'",
            ShellQuoting.join(listOf("su", "-c", "id -u; echo hi")),
        )
    }

    @Test
    fun screenrecordArgsUseProfileSizeBitRateAndTimeLimitZero() {
        val spec = ScreenrecordCommands.Spec(
            width = 576,
            height = 1280,
            bitRateBps = 5_000_000,
            outputPath = "/sdcard/Movies/Clopsie/clopsie-1/recording-part-1.mp4",
        )
        assertEquals(
            listOf(
                "screenrecord",
                "--size", "576x1280",
                "--bit-rate", "5000000",
                "--time-limit", "180",
                "/sdcard/Movies/Clopsie/clopsie-1/recording-part-1.mp4",
            ),
            ScreenrecordCommands.buildArgs(spec),
        )
    }

    @Test
    fun screenrecordArgsRejectInvalidValues() {
        val base = ScreenrecordCommands.Spec(576, 1280, 5_000_000, "/tmp/a.mp4")
        assertThrows(IllegalArgumentException::class.java) { ScreenrecordCommands.buildArgs(base.copy(width = 0)) }
        assertThrows(IllegalArgumentException::class.java) { ScreenrecordCommands.buildArgs(base.copy(height = -2)) }
        assertThrows(IllegalArgumentException::class.java) { ScreenrecordCommands.buildArgs(base.copy(bitRateBps = 0)) }
        assertThrows(IllegalArgumentException::class.java) { ScreenrecordCommands.buildArgs(base.copy(outputPath = " ")) }
    }

    @Test
    fun screenrecordShellQuotesEveryWord() {
        val spec = ScreenrecordCommands.Spec(
            width = 1920,
            height = 1080,
            bitRateBps = 10_000_000,
            outputPath = "/storage/emulated/0/Android/data/org.clopsie.app/files/it's here.mp4",
        )
        assertEquals(
            "'screenrecord' '--size' '1920x1080' '--bit-rate' '10000000' '--time-limit' '180' " +
                "'/storage/emulated/0/Android/data/org.clopsie.app/files/it'\\''s here.mp4'",
            ScreenrecordCommands.buildShell(spec),
        )
    }

    @Test
    fun privilegedShellHelpersQuotePathsAndStopCommandsHaveFallback() {
        assertEquals(
            listOf("pkill -INT screenrecord", "killall -INT screenrecord"),
            ScreenrecordCommands.stopCommands,
        )
        assertEquals(
            "mkdir -p -- '/sdcard/Movies/Clopsie/id 1'",
            ScreenrecordCommands.buildMkdirShell("/sdcard/Movies/Clopsie/id 1"),
        )
        assertEquals(
            "cp -- '/sdcard/Movies/Clopsie/id 1/recording-part-1.mp4' '/data/user/0/org.clopsie.app/files/a b.mp4'",
            ScreenrecordCommands.buildCopyShell(
                "/sdcard/Movies/Clopsie/id 1/recording-part-1.mp4",
                "/data/user/0/org.clopsie.app/files/a b.mp4",
            ),
        )
        assertEquals(
            "rm -rf -- '/sdcard/Movies/Clopsie/it'\\''s'",
            ScreenrecordCommands.buildRemoveShell("/sdcard/Movies/Clopsie/it's"),
        )
    }

    // ------------------------------------------------------------------
    // Shizuku status mapping
    // ------------------------------------------------------------------

    @Test
    fun shizukuStatusMappingCoversAllStates() {
        assertEquals(
            ShizukuStatus.NOT_DETECTED,
            ShizukuStatusMapping.map(
                binderAlive = false,
                permissionGranted = false,
                binderSeenBefore = false,
            ),
        )
        assertEquals(
            ShizukuStatus.NOT_RUNNING,
            ShizukuStatusMapping.map(
                binderAlive = false,
                permissionGranted = false,
                binderSeenBefore = true,
            ),
        )
        assertEquals(
            ShizukuStatus.PERMISSION_NEEDED,
            ShizukuStatusMapping.map(
                binderAlive = true,
                permissionGranted = false,
            ),
        )
        assertEquals(
            ShizukuStatus.READY,
            ShizukuStatusMapping.map(
                binderAlive = true,
                permissionGranted = true,
            ),
        )
        // Pre-v11 servers are unsupported and never become READY.
        assertEquals(
            ShizukuStatus.NOT_RUNNING,
            ShizukuStatusMapping.map(
                binderAlive = true,
                permissionGranted = true,
                isPreV11 = true,
            ),
        )
        assertTrue(ShizukuStatus.READY.isReady)
        assertFalse(ShizukuStatus.PERMISSION_NEEDED.isReady)
        assertFalse(ShizukuStatus.NOT_RUNNING.isReady)
        assertFalse(ShizukuStatus.NOT_DETECTED.isReady)
    }

    // ------------------------------------------------------------------
    // Root detection and id parsing
    // ------------------------------------------------------------------

    @Test
    fun rootCandidatePathsPutWellKnownLocationsBeforePathEntries() {
        val candidates = RootDetection.candidatePaths("/data/local/tmp:/system/bin:/data/local/tmp/")
        assertEquals(RootDetection.wellKnownSuPaths.take(3), candidates.take(3))
        assertTrue(candidates.contains("/data/local/tmp/su"))
        assertEquals(1, candidates.count { it == "/system/bin/su" })
        assertEquals(1, candidates.count { it == "/data/local/tmp/su" })
        assertEquals(RootDetection.wellKnownSuPaths, RootDetection.candidatePaths(null))
        assertEquals(RootDetection.wellKnownSuPaths, RootDetection.candidatePaths(""))
        assertEquals("/custom/su", RootDetection.candidatePaths("/custom/").last())
    }

    @Test
    fun rootDetectionFindsFirstExistingSu() {
        assertEquals(
            "/system/xbin/su",
            RootDetection.findSu(listOf("/system/bin/su", "/system/xbin/su")) { it == "/system/xbin/su" },
        )
        assertNull(RootDetection.findSu(listOf("/system/bin/su")) { false })
    }

    @Test
    fun rootDetectionParsesUidFromIdOutput() {
        assertEquals(0, RootDetection.parseUid("uid=0(root) gid=0(root) groups=0(root)"))
        assertEquals(0, RootDetection.parseUid("uid=0(root) gid=0(root) context=u:r:su:s0"))
        assertEquals(2000, RootDetection.parseUid("uid=2000(shell) gid=2000(shell) groups=2000(shell)"))
        assertEquals(10123, RootDetection.parseUid("uid=10123(u0_a123) gid=10123(u0_a123)"))
        assertEquals(0, RootDetection.parseUid("  uid=0(root)"))
        assertNull(RootDetection.parseUid(null))
        assertNull(RootDetection.parseUid(""))
        assertNull(RootDetection.parseUid("no uid here"))
        assertNull(RootDetection.parseUid("uid=abc(shell)"))
        assertNull(RootDetection.parseUid("suid=0"))
        assertNull(RootDetection.parseUid("euid=0"))
    }

    @Test
    fun rootIdOutputMustReportUidZero() {
        assertTrue(RootDetection.isRootIdOutput("uid=0(root) gid=0(root) groups=0(root)"))
        assertFalse(RootDetection.isRootIdOutput("uid=2000(shell) gid=2000(shell)"))
        assertFalse(RootDetection.isRootIdOutput("uid=10(root2)"))
        assertFalse(RootDetection.isRootIdOutput(""))
        assertFalse(RootDetection.isRootIdOutput(null))
    }

    @Test
    fun rootStatusRequiresReadyKindAndSuPath() {
        val ready = RootStatus(RootStatusKind.READY, "/system/bin/su", "uid=0(root)")
        assertTrue(ready.isReady)
        assertFalse(ready.copy(suPath = null).isReady)
        assertFalse(ready.copy(kind = RootStatusKind.NOT_ROOT).isReady)
        assertFalse(RootStatus().isReady)
    }

    // ------------------------------------------------------------------
    // Backend preference and resolution
    // ------------------------------------------------------------------

    @Test
    fun backendPreferenceIdsRoundTripAndDefaultToAuto() {
        for (preference in RecordingBackendPreference.entries) {
            assertEquals(preference, RecordingBackendPreference.fromId(preference.id))
        }
        assertEquals(RecordingBackendPreference.AUTO, RecordingBackendPreference.fromId(null))
        assertEquals(RecordingBackendPreference.AUTO, RecordingBackendPreference.fromId("unknown"))
        assertTrue(RecordingBackendPreference.SHIZUKU.isPrivileged)
        assertTrue(RecordingBackendPreference.ROOT.isPrivileged)
        assertFalse(RecordingBackendPreference.AUTO.isPrivileged)
        assertFalse(RecordingBackendPreference.MEDIA_PROJECTION.isPrivileged)
    }

    @Test
    fun effectiveBackendIdsRoundTripAndDefaultToMediaProjection() {
        for (backend in EffectiveBackend.entries) {
            assertEquals(backend, EffectiveBackend.fromId(backend.id))
        }
        assertEquals(EffectiveBackend.MEDIA_PROJECTION, EffectiveBackend.fromId(null))
        assertTrue(EffectiveBackend.SHIZUKU.isPrivileged)
        assertTrue(EffectiveBackend.ROOT.isPrivileged)
        assertFalse(EffectiveBackend.MEDIA_PROJECTION.isPrivileged)
    }

    @Test
    fun autoBackendPrefersShizukuThenRootThenMediaProjection() {
        val rootReady = RootStatus(RootStatusKind.READY, "/system/bin/su", "uid=0(root)")
        assertEquals(
            EffectiveBackend.SHIZUKU,
            BackendResolver.resolve(
                RecordingBackendPreference.AUTO,
                ShizukuStatus.READY,
                rootReady,
            ),
        )
        assertEquals(
            EffectiveBackend.ROOT,
            BackendResolver.resolve(
                RecordingBackendPreference.AUTO,
                ShizukuStatus.PERMISSION_NEEDED,
                rootReady,
            ),
        )
        assertEquals(
            EffectiveBackend.MEDIA_PROJECTION,
            BackendResolver.resolve(
                RecordingBackendPreference.AUTO,
                ShizukuStatus.NOT_DETECTED,
                RootStatus(),
            ),
        )
        assertEquals(
            EffectiveBackend.MEDIA_PROJECTION,
            BackendResolver.resolve(
                RecordingBackendPreference.MEDIA_PROJECTION,
                ShizukuStatus.READY,
                rootReady,
            ),
        )
    }

    @Test
    fun explicitPrivilegedBackendNeverFallsBackToMediaProjection() {
        val rootReady = RootStatus(RootStatusKind.READY, "/system/bin/su", "uid=0(root)")
        assertEquals(
            EffectiveBackend.SHIZUKU,
            BackendResolver.resolve(
                RecordingBackendPreference.SHIZUKU,
                ShizukuStatus.READY,
                RootStatus(),
            ),
        )
        assertNull(
            BackendResolver.resolve(
                RecordingBackendPreference.SHIZUKU,
                ShizukuStatus.PERMISSION_NEEDED,
                rootReady,
            ),
        )
        assertEquals(
            EffectiveBackend.ROOT,
            BackendResolver.resolve(
                RecordingBackendPreference.ROOT,
                ShizukuStatus.NOT_DETECTED,
                rootReady,
            ),
        )
        assertNull(
            BackendResolver.resolve(
                RecordingBackendPreference.ROOT,
                ShizukuStatus.READY,
                RootStatus(RootStatusKind.NOT_FOUND, null, "no su"),
            ),
        )
    }

    // ------------------------------------------------------------------
    // Segment chaining
    // ------------------------------------------------------------------

    @Test
    fun segmentChainingNeedsSixtySecondsAndNoStopRequest() {
        assertFalse(SegmentDecisions.shouldChain(0L, stopRequested = false))
        assertFalse(SegmentDecisions.shouldChain(59_999L, stopRequested = false))
        assertTrue(SegmentDecisions.shouldChain(60_000L, stopRequested = false))
        assertTrue(SegmentDecisions.shouldChain(180_000L, stopRequested = false))
        assertFalse(SegmentDecisions.shouldChain(60_000L, stopRequested = true))
        assertFalse(SegmentDecisions.shouldChain(180_000L, stopRequested = true))
        assertEquals(60_000L, ScreenrecordCommands.SEGMENT_MIN_MS)
    }

    @Test
    fun remoteSegmentsAreKeptUntilEveryCopyIsVerified() {
        val ledger = RemoteSegmentLedger()
        // Nothing was produced: removing an empty remote directory is safe.
        assertTrue(ledger.canRemoveRemote())
        assertEquals(0, ledger.unverifiedSegments())

        ledger.onSegmentProduced()
        assertFalse(ledger.canRemoveRemote())
        assertEquals(1, ledger.unverifiedSegments())

        ledger.onCopyVerified()
        assertTrue(ledger.canRemoveRemote())

        // Two segments, one failed copy: the remote originals must stay.
        ledger.onSegmentProduced()
        ledger.onSegmentProduced()
        ledger.onCopyVerified()
        assertFalse(ledger.canRemoveRemote())
        assertEquals(1, ledger.unverifiedSegments())

        ledger.onCopyVerified()
        assertTrue(ledger.canRemoveRemote())

        ledger.reset()
        assertTrue(ledger.canRemoveRemote())
        assertEquals(0, ledger.unverifiedSegments())
    }

    @Test
    fun segmentFileNamesAndBundleMemberNames() {
        assertEquals("recording-part-1.mp4", SegmentDecisions.segmentFileName(1))
        assertEquals("recording-part-2.mp4", SegmentDecisions.segmentFileName(2))
        assertEquals("recording-part-12.mp4", SegmentDecisions.segmentFileName(12))
        assertThrows(IllegalArgumentException::class.java) { SegmentDecisions.segmentFileName(0) }
        assertEquals("recording.mp4", SegmentDecisions.bundleMemberName(1))
        assertEquals("recording-part-2.mp4", SegmentDecisions.bundleMemberName(2))
        assertEquals("recording-part-3.mp4", SegmentDecisions.bundleMemberName(3))
    }
}
