package org.clopsie.app.bridge

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.util.Collections
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import org.clopsie.app.bridge.broker.BridgeTransport
import org.clopsie.app.bridge.broker.BrokerServer
import org.clopsie.app.bridge.broker.BrokerState
import org.clopsie.app.bridge.broker.CaptureMode
import org.clopsie.app.bridge.broker.CommandExecutor
import org.clopsie.app.bridge.broker.ExecResult
import org.clopsie.app.bridge.broker.OperationRegistry
import org.clopsie.app.bridge.commands.AppOpsCatalog
import org.clopsie.app.bridge.commands.CommandBuilders
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optArray
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class BrokerServerTest {
    private class PipeTransport(
        override val input: InputStream,
        override val output: OutputStream,
        override val peerUid: Int?,
        override val peerPid: Int?,
    ) : BridgeTransport {
        override val transportName: String = "socket"
        private val closed = AtomicBoolean(false)
        override fun close() {
            if (closed.compareAndSet(false, true)) {
                try {
                    input.close()
                } catch (_: Exception) {
                    // ignore
                }
                try {
                    output.close()
                } catch (_: Exception) {
                    // ignore
                }
            }
        }
    }

    private class FakeExecutor(private val state: BrokerState) : CommandExecutor {
        val executed: MutableList<List<String>> = Collections.synchronizedList(ArrayList())
        val enabled = java.util.concurrent.ConcurrentHashMap<String, Int>()
        val granted = java.util.concurrent.ConcurrentHashMap<String, Boolean>()
        val permFlags = java.util.concurrent.ConcurrentHashMap<String, MutableSet<String>>()
        val appOps = java.util.concurrent.ConcurrentHashMap<String, String>()

        @Volatile
        var restrictBackground = false
        val whitelist = java.util.Collections.synchronizedSet(LinkedHashSet<Int>())
        val blacklist = java.util.Collections.synchronizedSet(LinkedHashSet<Int>())

        @Volatile
        var blockToken: String? = null

        @Volatile
        var blockStarted: CountDownLatch? = null

        @Volatile
        var failToken: String? = null

        @Volatile
        var failTimes: Int = 1

        @Volatile
        var onExecute: ((List<String>) -> Unit)? = null

        private val installed = listOf(
            "com.example.app",
            "com.example.other",
            "com.google.android.gms",
            "com.android.systemui",
            "org.clopsie.app",
        )

        init {
            appOps["com.example.app|CAMERA"] = "ignore"
            appOps["com.example.app|RECORD_AUDIO"] = "allow"
            permFlags["com.example.app|CAMERA"] = LinkedHashSet(listOf("USER_SET"))
        }

        override fun execute(
            argv: List<String>,
            timeoutMs: Long,
            outputCapBytes: Int,
            captureMode: CaptureMode,
            streamStdout: ((ByteArray) -> Unit)?,
        ): ExecResult {
            executed.add(argv)
            if (state.killed.get()) return ExecResult(null, killed = true)
            val joined = argv.joinToString(" ")
            onExecute?.invoke(argv)
            val fail = failToken
            if (fail != null && failTimes > 0 && joined.contains(fail, ignoreCase = true)) {
                failTimes--
                return ExecResult(1, ByteArray(0), "injected failure", false, false, false)
            }
            val token = blockToken
            if (token != null && joined.contains(token, ignoreCase = true)) {
                blockStarted?.countDown()
                while (!state.killed.get()) {
                    try {
                        Thread.sleep(10)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
                return ExecResult(null, killed = true)
            }
            val bin = argv.firstOrNull()?.substringAfterLast('/') ?: ""
            return when (bin) {
                "pm" -> pm(argv)
                "dumpsys" -> dumpsys(argv)
                "appops" -> appOps(argv)
                "cmd" -> cmd(argv)
                "wm" -> ok("Physical size: 1080x2400\n")
                "pidof" -> ExecResult(1, ByteArray(0), "", false, false, false)
                "am" -> ok("")
                "input" -> ok("")
                "settings" -> settings(argv)
                "ime" -> ok("com.example.ime\ncom.example.otherime\n")
                "dpm" -> ok("admin=com.example.admin/.Admin\n")
                else -> ExecResult(1, ByteArray(0), "", false, false, false)
            }
        }

        private fun settings(argv: List<String>): ExecResult {
            if (argv.getOrNull(1) != "get" || argv.getOrNull(2) != "secure") return failure()
            return when (argv.getOrNull(3)) {
                "default_input_method" -> ok("com.example.ime/.ImeService\n")
                "enabled_accessibility_services" -> ok("")
                "always_on_vpn_app" -> ok("")
                "sms_default_application" -> ok("")
                "dialer_default_application" -> ok("")
                else -> ok("")
            }
        }

        private fun failure(): ExecResult = ExecResult(1, ByteArray(0), "", false, false, false)

        private fun ok(text: String): ExecResult = ExecResult(0, text.toByteArray(Charsets.UTF_8))

        private fun pm(argv: List<String>): ExecResult {
            val sub = argv.getOrNull(1) ?: return ok("available commands include default-state\n")
            return when (sub) {
                "list" -> {
                    val last = argv.last()
                    val specific = if (!last.startsWith("-") && last != "0" && last != "packages") last else null
                    val lines = if (specific != null) {
                        if (specific in installed) listOf("package:$specific uid:10123") else emptyList()
                    } else {
                        installed.mapIndexed { index, pkg -> "package:$pkg uid:${10123 + index}" }
                    }
                    ok(lines.joinToString("\n"))
                }
                "disable-user" -> {
                    enabled[argv.last()] = 3
                    ok("Package ${argv.last()} new state: disabled-user")
                }
                "disable" -> {
                    enabled[argv.last()] = 2
                    ok("Package ${argv.last()} new state: disabled")
                }
                "disable-until-used" -> {
                    enabled[argv.last()] = 4
                    ok("Package ${argv.last()} new state: disabled-until-used")
                }
                "enable" -> {
                    enabled[argv.last()] = 1
                    ok("Package ${argv.last()} new state: enabled")
                }
                "default-state" -> {
                    enabled[argv.last()] = 0
                    ok("Package ${argv.last()} new state: default")
                }
                "grant" -> {
                    val pkg = argv[4]
                    val perm = argv[5]
                    granted["$pkg|${perm.substringAfterLast('.')}"] = true
                    ok("")
                }
                "revoke" -> {
                    val pkg = argv[4]
                    val perm = argv[5]
                    granted["$pkg|${perm.substringAfterLast('.')}"] = false
                    ok("")
                }
                "set-permission-flags", "clear-permission-flags" -> {
                    val pkg = argv[4]
                    val perm = argv[5]
                    val key = "$pkg|${perm.substringAfterLast('.')}"
                    val set = permFlags.getOrPut(key) { LinkedHashSet() }
                    for (flag in argv.drop(6)) {
                        if (sub == "set-permission-flags") set.add(flag.uppercase().replace('-', '_'))
                        else set.remove(flag.uppercase().replace('-', '_'))
                    }
                    ok("")
                }
                else -> ExecResult(1, ByteArray(0), "", false, false, false)
            }
        }

        private fun dumpsys(argv: List<String>): ExecResult {
            if (argv.getOrNull(1) != "package") return ExecResult(1, ByteArray(0), "", false, false, false)
            val pkg = argv[2]
            if (pkg !in installed) return ExecResult(0, ByteArray(0))
            val state = enabled[pkg] ?: 1
            val camGranted = granted["$pkg|CAMERA"] ?: false
            val camFlags = permFlags["$pkg|CAMERA"]?.joinToString(" | ") ?: "USER_SET"
            val audioGranted = granted["$pkg|RECORD_AUDIO"] ?: true
            val text = buildString {
                append("Package [$pkg] (abc):\n")
                append("  versionCode=42 minSdk=26 targetSdk=36\n")
                append("  appId=10123\n")
                append("  dataDir=/data/user/0/$pkg\n")
                append("  runtime permissions:\n")
                append("    android.permission.CAMERA: granted=$camGranted, flags=[ $camFlags ]\n")
                append("    android.permission.RECORD_AUDIO: granted=$audioGranted, flags=[ USER_SET ]\n")
                append("  User 0: installed=true enabled=$state\n")
            }
            return ok(text)
        }

        private fun appOps(argv: List<String>): ExecResult {
            return when (argv.getOrNull(1)) {
                "get" -> {
                    val pkg = argv.last()
                    val camera = appOps["$pkg|CAMERA"] ?: "ignore"
                    val audio = appOps["$pkg|RECORD_AUDIO"] ?: "allow"
                    ok("CAMERA: $camera; time=+1m2s\nRECORD_AUDIO: $audio; time=+1m\n")
                }
                "set" -> {
                    val mode = argv.last()
                    val op = argv[argv.size - 2]
                    val pkg = argv[argv.size - 3]
                    appOps["$pkg|${AppOpsCatalog.normalize(op)}"] = mode.lowercase()
                    ok("")
                }
                else -> ExecResult(1, ByteArray(0), "", false, false, false)
            }
        }

        private fun cmd(argv: List<String>): ExecResult {
            when (argv.getOrNull(1)) {
                "package" -> return ok("priority=0\n  com.example.launcher/.MainActivity\n")
                "role" -> {
                    val holders = when (argv.getOrNull(3)) {
                        "android.app.role.SMS" -> "com.example.sms\n"
                        "android.app.role.DIALER" -> "com.example.dialer\n"
                        else -> ""
                    }
                    return ok(holders)
                }
            }
            if (argv.getOrNull(1) != "netpolicy") return failure()
            return when (argv.getOrNull(2)) {
                "get" -> ok(if (restrictBackground) "Restrict background data: enabled\n" else "Restrict background data: disabled\n")
                "list" -> {
                    val list = if (argv.getOrNull(3)?.contains("whitelist") == true) whitelist else blacklist
                    ok("Restrict background list: " + list.joinToString(",") + "\n")
                }
                "set" -> {
                    restrictBackground = argv.last() == "true"
                    ok("")
                }
                "add" -> {
                    val uid = argv.last().toInt()
                    if (argv.getOrNull(3)?.contains("whitelist") == true) whitelist.add(uid) else blacklist.add(uid)
                    ok("")
                }
                "remove" -> {
                    val uid = argv.last().toInt()
                    if (argv.getOrNull(3)?.contains("whitelist") == true) whitelist.remove(uid) else blacklist.remove(uid)
                    ok("")
                }
                else -> ExecResult(1, ByteArray(0), "", false, false, false)
            }
        }

        override fun sleep(ms: Long): Boolean {
            var remaining = ms
            while (remaining > 0 && !state.killed.get()) {
                try {
                    Thread.sleep(minOf(remaining, 20L))
                } catch (_: InterruptedException) {
                    return false
                }
                remaining -= 20
            }
            return !state.killed.get()
        }

        override fun isKilled(): Boolean = state.killed.get()
        override fun trackedProcessIds(): Set<Int> = emptySet()
        override fun signalOwnedProcess(pid: Int, hard: Boolean): Boolean = false
        override fun killTrackedChildren(hard: Boolean) = state.killTrackedChildren(hard)
    }

    private class Harness(
        peerUid: Int = 10123,
        performHandshake: Boolean = true,
    ) {
        var clockNow: Long = 100_000L
        var handshakeError: Exception? = null
        val state = BrokerState(
            sessionId = "s-test",
            allowUid = 10123,
            capabilities = BridgeCapabilities(
                rootUid = false,
                capEff = 0,
                mountNamespaceShared = true,
                tarSelinux = true,
                stagingProbeOk = false,
                defaultStateSupported = true,
                backupRestoreAvailable = false,
                backupBlockReason = "root required",
            ),
            backendUid = 2000,
            backendGid = 2000,
            backendLabel = "shell",
        )
        val executor = FakeExecutor(state)
        val registry = OperationRegistry(state, executor, clock = { clockNow })
        val intents = CopyOnWriteArrayList<Pair<JournalEntry, AuditDraft>>()
        val audits = CopyOnWriteArrayList<AuditDraft>()
        val results = CopyOnWriteArrayList<String>()
        val closed = CountDownLatch(1)
        @Volatile
        var intentOk: Boolean = true
        @Volatile
        var auditOk: Boolean = true
        lateinit var client: BridgeClient
        lateinit var ready: ReadyInfo
        private lateinit var serverThread: Thread
        private lateinit var clientOut: PipedOutputStream
        private lateinit var serverOut: PipedOutputStream

        init {
            val serverIn = PipedInputStream(1_048_576)
            val clientOutLocal = PipedOutputStream(serverIn)
            clientOut = clientOutLocal
            val serverOutLocal = PipedOutputStream()
            serverOut = serverOutLocal
            val clientIn = PipedInputStream(serverOutLocal, 1_048_576)
            val transport = PipeTransport(serverIn, serverOut, peerUid, 4321)
            val launch = LaunchPayload(
                protocol = 1,
                socketName = BridgeAuth.newSocketName(),
                secret = ByteArray(32) { (it + 1).toByte() },
                allowUid = 10123,
                userId = 0,
                expiresAtMs = Long.MAX_VALUE,
            )
            val server = BrokerServer(
                transport = transport,
                launch = launch,
                state = state,
                registry = registry,
                clock = { clockNow },
                log = { },
            )
            serverThread = thread(name = "test-broker-server", isDaemon = true) { server.run() }
            val callbacks = object : BridgeClientCallbacks {
                override fun onIntent(journal: JournalEntry, audit: AuditDraft): Boolean {
                    intents.add(journal to audit)
                    audits.add(audit)
                    return intentOk
                }

                override fun onResult(
                    planId: String,
                    journalId: String,
                    journalState: String,
                    after: JsonValue?,
                    journalExtra: JsonValue?,
                    journalError: String?,
                    audit: AuditDraft,
                ) {
                    results.add(journalId + ":" + journalState)
                    audits.add(audit)
                }

                override fun onAudit(draft: AuditDraft): Boolean {
                    audits.add(draft)
                    return auditOk
                }

                override fun onClosed(unexpected: Boolean) {
                    closed.countDown()
                }
            }
            client = BridgeClient(clientIn, clientOut, callbacks)
            if (performHandshake) {
                ready = client.handshake(launch.secret)
                client.startReader()
            } else {
                try {
                    ready = client.handshake(launch.secret)
                } catch (error: Exception) {
                    handshakeError = error
                }
            }
        }

        fun plan(ops: List<PlannedOpRequest>): JsonValue.Obj {
            val opsJson = org.clopsie.app.core.jsonArr(ops.map {
                buildJson {
                    put("op", it.op)
                    put("params", it.params)
                }
            })
            return client.plan(opsJson)
        }

        fun apply(planData: JsonValue.Obj, confirmText: String? = null, digestOverride: String? = null): JsonValue.Obj =
            client.apply(
                planId = planData.optString("planId") ?: "",
                digest = digestOverride ?: planData.optString("digest") ?: "",
                confirmText = confirmText,
                transferId = null,
                uploadFile = null,
                timeoutMs = 20_000,
            )

        fun sendBinaryToBroker(transferId: String, offset: Long, data: ByteArray) {
            BridgeFraming.writeBinaryChunk(clientOut, transferId, offset, data)
            clientOut.flush()
        }

        fun sendBinaryToClient(transferId: String, offset: Long, data: ByteArray) {
            BridgeFraming.writeBinaryChunk(serverOut, transferId, offset, data)
            serverOut.flush()
        }

        fun close() {
            try {
                client.close(expected = true)
            } catch (_: Exception) {
                // ignore
            }
            try {
                clientOut.close()
            } catch (_: Exception) {
                // ignore
            }
            serverThread.join(3000)
        }
    }

    private fun disableOp(pkg: String) = PlannedOpRequest(
        "package.setEnabled",
        buildJson {
            put("package", pkg)
            put("state", "disabled")
        },
    )

    @Test
    fun handshakeCompletesAndRejectsNonAllowlistedPeer() {
        val harness = Harness()
        try {
            assertEquals(1, harness.ready.protocol)
            assertEquals("s-test", harness.ready.sessionId)
            assertEquals(2000, harness.ready.uid)
            assertEquals("shell", harness.ready.backend)
            assertEquals(4321, harness.ready.peerPid)
            assertNotNull(harness.ready.capabilities)
        } finally {
            harness.close()
        }
        val rejected = Harness(peerUid = 99999, performHandshake = false)
        try {
            assertNotNull(rejected.handshakeError)
            assertTrue(rejected.handshakeError is BridgeException)
        } finally {
            rejected.close()
        }
        assertFalse(rejected.state.isActive())
    }

    @Test
    fun planApplyWritesJournalIntentAndResultAndChangesState() {
        val harness = Harness()
        try {
            val planData = harness.plan(listOf(disableOp("com.example.app")))
            val planId = planData.optString("planId")!!
            assertTrue(planId.startsWith("p-"))
            val items = planData.optArray("items")!!.items
            assertEquals(1, items.size)
            val item = items.first().obj("planItem")
            assertEquals("package.setEnabled", item.optString("op"))
            assertEquals(1L, item.optObject("before")?.optLong("enabled"))
            assertEquals(3L, item.optObject("after")?.optLong("enabled"))
            assertEquals(1, harness.state.plans.size)
            assertTrue(harness.intents.isEmpty())

            val applied = harness.apply(planData)
            assertEquals("ok", applied.optString("status"))
            val applyItem = applied.optArray("items")!!.items.first().obj("applyItem")
            assertTrue(applyItem.optBoolean("ok") == true)
            assertEquals(3, harness.executor.enabled["com.example.app"])
            assertEquals(1, harness.intents.size)
            assertEquals(JournalState.PENDING, harness.intents.first().first.state)
            assertEquals("intent", harness.intents.first().second.phase)
            assertEquals(1, harness.results.size)
            assertTrue(harness.results.first().endsWith(":applied"))
            assertTrue(harness.audits.any { it.phase == "intent" })
            assertTrue(harness.audits.any { it.phase == "result" && it.result == "ok" })
            assertTrue(harness.executor.executed.any { it.contains("disable-user") })
        } finally {
            harness.close()
        }
    }

    @Test
    fun applyRejectsStaleStateDigestMismatchExpiredAndReusedPlans() {
        val harness = Harness()
        try {
            val plan = harness.plan(listOf(disableOp("com.example.app")))
            harness.executor.enabled["com.example.app"] = 2
            val stale = assertThrows(BridgeException::class.java) { harness.apply(plan) }
            assertEquals("STALE_STATE", stale.code)
            assertFalse(harness.executor.executed.any { it.contains("disable-user") })
            assertTrue(harness.audits.any { it.op == "stale_plan" })

            val plan2 = harness.plan(listOf(disableOp("com.example.other")))
            val mismatch = assertThrows(BridgeException::class.java) {
                harness.apply(plan2, digestOverride = "0".repeat(64))
            }
            assertEquals("DIGEST_MISMATCH", mismatch.code)
            val gone = assertThrows(BridgeException::class.java) { harness.apply(plan2) }
            assertEquals("PLAN_UNKNOWN", gone.code)

            val plan3 = harness.plan(listOf(disableOp("com.example.other")))
            harness.clockNow += 120_001L
            val expired = assertThrows(BridgeException::class.java) { harness.apply(plan3) }
            assertEquals("PLAN_EXPIRED", expired.code)

            val plan4 = harness.plan(listOf(disableOp("com.example.other")))
            assertEquals("ok", harness.apply(plan4).optString("status"))
            val reused = assertThrows(BridgeException::class.java) { harness.apply(plan4) }
            assertEquals("PLAN_USED", reused.code)
        } finally {
            harness.close()
        }
    }

    @Test
    fun softBlockedPackageRequiresTypedConfirmationAndHardBlockIsRefused() {
        val harness = Harness()
        try {
            val blocked = assertThrows(BridgeException::class.java) {
                harness.plan(listOf(disableOp("com.android.systemui")))
            }
            assertEquals("BLOCKED_CORE", blocked.code)
            val self = assertThrows(BridgeException::class.java) {
                harness.plan(listOf(disableOp("org.clopsie.app")))
            }
            assertEquals("BLOCKED_CORE", self.code)

            val softPlan = harness.plan(listOf(disableOp("com.google.android.gms")))
            assertEquals("com.google.android.gms", softPlan.optString("typedConfirm"))
            val missing = assertThrows(BridgeException::class.java) { harness.apply(softPlan, confirmText = null) }
            assertEquals("TYPED_CONFIRM_REQUIRED", missing.code)
            val wrong = assertThrows(BridgeException::class.java) { harness.apply(softPlan, confirmText = "nope") }
            assertEquals("TYPED_CONFIRM_REQUIRED", wrong.code)
            assertEquals("ok", harness.apply(softPlan, confirmText = "com.google.android.gms").optString("status"))
            assertEquals(3, harness.executor.enabled["com.google.android.gms"])
        } finally {
            harness.close()
        }
    }

    @Test
    fun intentAckFailureAbortsExecutionBeforeAnyMutation() {
        val harness = Harness()
        try {
            harness.intentOk = false
            val plan = harness.plan(listOf(disableOp("com.example.app")))
            val result = harness.apply(plan)
            assertEquals("failed", result.optString("status"))
            val item = result.optArray("items")!!.items.first().obj("applyItem")
            assertEquals("AUDIT_FAILED", item.optString("errorCode"))
            assertFalse(harness.executor.executed.any { it.contains("disable-user") })
            assertTrue(harness.executor.enabled["com.example.app"] != 3)
        } finally {
            harness.close()
        }
    }

    @Test
    fun permissionAppOpsAndNetPolicyMutationsWorkThroughBroker() {
        val harness = Harness()
        try {
            val permPlan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "permission.set",
                        buildJson {
                            put("package", "com.example.app")
                            put("permission", "android.permission.CAMERA")
                            put("grant", true)
                        },
                    ),
                ),
            )
            assertEquals("ok", harness.apply(permPlan).optString("status"))
            assertEquals(true, harness.executor.granted["com.example.app|CAMERA"])

            val appOpPlan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "appops.set",
                        buildJson {
                            put("package", "com.example.app")
                            put("op", "CAMERA")
                            put("mode", "deny")
                        },
                    ),
                ),
            )
            assertEquals("ok", harness.apply(appOpPlan).optString("status"))
            assertEquals("deny", harness.executor.appOps["com.example.app|CAMERA"])

            val netPlan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "netpolicy.setGlobal",
                        buildJson { put("restrictBackground", true) },
                    ),
                ),
            )
            assertEquals("ok", harness.apply(netPlan).optString("status"))
            assertTrue(harness.executor.restrictBackground)

            val uidPlan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "netpolicy.setUid",
                        buildJson {
                            put("package", "com.example.app")
                            put("access", "whitelist")
                        },
                    ),
                ),
            )
            assertEquals("ok", harness.apply(uidPlan).optString("status"))
            assertTrue(10123 in harness.executor.whitelist)
        } finally {
            harness.close()
        }
    }

    @Test
    fun killSwitchKillsTrackedChildrenImmediatelyAndStopsRemainingOps() {        val harness = Harness()
        val childKilled = CountDownLatch(1)
        val hardKilled = CountDownLatch(1)
        harness.state.trackChild(5555, "screenrecord") { hard ->
            if (hard) hardKilled.countDown() else childKilled.countDown()
        }
        try {
            harness.executor.blockToken = "disable-user"
            val started = CountDownLatch(1)
            harness.executor.blockStarted = started
            val plan = harness.plan(listOf(disableOp("com.example.app"), disableOp("com.example.other")))
            val applyThread = thread(name = "test-apply", isDaemon = true) {
                try {
                    harness.apply(plan)
                } catch (_: Exception) {
                    // expected KILLED
                }
            }
            assertTrue(started.await(3, TimeUnit.SECONDS))
            assertTrue(harness.client.shutdown("kill_switch"))
            assertTrue("SIGTERM should reach tracked child immediately", childKilled.await(2, TimeUnit.SECONDS))
            assertTrue(harness.state.killed.get())
            applyThread.join(4000)
            assertFalse(applyThread.isAlive)
            assertTrue(harness.state.killed.get())
            assertFalse("second op must not run after kill switch", harness.executor.enabled["com.example.other"] == 3)
            assertTrue(harness.closed.await(3, TimeUnit.SECONDS) || harness.state.lifecycle.get() != org.clopsie.app.bridge.broker.BrokerLifecycle.ACTIVE)
            assertTrue(hardKilled.await(3, TimeUnit.SECONDS))
        } finally {
            harness.close()
        }
    }

    @Test
    fun lateBinaryChunkForUnknownTransferDoesNotCloseTheBrokerSession() {
        val harness = Harness()
        try {
            harness.sendBinaryToBroker(BridgeAuth.newTransferId(), 0, byteArrayOf(1, 2, 3))
            val plan = harness.plan(listOf(disableOp("com.example.app")))
            assertTrue(harness.state.isActive())
            assertEquals("ok", harness.apply(plan).optString("status"))
        } finally {
            harness.close()
        }
    }

    @Test
    fun lateBinaryChunkForUnknownTransferDoesNotCloseTheClient() {
        val harness = Harness()
        try {
            harness.sendBinaryToClient(BridgeAuth.newTransferId(), 0, byteArrayOf(9))
            val plan = harness.plan(listOf(disableOp("com.example.app")))
            assertEquals("ok", harness.apply(plan).optString("status"))
        } finally {
            harness.close()
        }
    }

    @Test
    fun failedPermissionFlagsWriteRevertsTheGrant() {
        val harness = Harness()
        try {
            harness.executor.failToken = "set-permission-flags"
            val plan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "permission.set",
                        buildJson {
                            put("package", "com.example.app")
                            put("permission", "android.permission.CAMERA")
                            put("grant", true)
                            put("userSet", true)
                        },
                    ),
                ),
            )
            val result = harness.apply(plan)
            assertEquals("failed", result.optString("status"))
            assertEquals(false, harness.executor.granted["com.example.app|CAMERA"])
        } finally {
            harness.close()
        }
    }

    @Test
    fun failedNetPolicyListWriteRevertsTheFirstList() {
        val harness = Harness()
        try {
            harness.executor.whitelist.add(10123)
            harness.executor.failToken = "add restrict-background-blacklist"
            val plan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "netpolicy.setUid",
                        buildJson {
                            put("package", "com.example.app")
                            put("access", "blacklist")
                        },
                    ),
                ),
            )
            val result = harness.apply(plan)
            assertEquals("failed", result.optString("status"))
            assertTrue(10123 in harness.executor.whitelist)
            assertFalse(10123 in harness.executor.blacklist)
        } finally {
            harness.close()
        }
    }

    @Test
    fun failedSafetyProbeBlocksMutationInsteadOfAllowingIt() {
        val harness = Harness()
        try {
            harness.executor.failToken = "resolve-activity"
            val error = assertThrows(BridgeException::class.java) {
                harness.plan(listOf(disableOp("com.example.app")))
            }
            assertEquals("GUARDS_UNAVAILABLE", error.code)
            assertFalse(harness.executor.executed.any { it.contains("disable-user") })
        } finally {
            harness.close()
        }
    }

    @Test
    fun failedAccessibilityProbeBlocksMutationInsteadOfAllowingIt() {
        val harness = Harness()
        try {
            harness.executor.failToken = "enabled_accessibility_services"
            val error = assertThrows(BridgeException::class.java) {
                harness.plan(listOf(disableOp("com.example.app")))
            }
            assertEquals("GUARDS_UNAVAILABLE", error.code)
            assertFalse(harness.executor.executed.any { it.contains("disable-user") })
        } finally {
            harness.close()
        }
    }

    @Test
    fun failedVpnProbeBlocksMutationInsteadOfAllowingIt() {
        val harness = Harness()
        try {
            harness.executor.failToken = "always_on_vpn_app"
            val error = assertThrows(BridgeException::class.java) {
                harness.plan(listOf(disableOp("com.example.app")))
            }
            assertEquals("GUARDS_UNAVAILABLE", error.code)
            assertFalse(harness.executor.executed.any { it.contains("disable-user") })
        } finally {
            harness.close()
        }
    }

    @Test
    fun inputScriptAbortsAtTheWallTimeLimit() {
        val harness = Harness()
        try {
            harness.executor.onExecute = { argv ->
                if (argv.firstOrNull()?.endsWith("/input") == true) harness.clockNow += 61_000L
            }
            val steps = (1..5).map { i ->
                buildJson {
                    put("type", "tap")
                    put("x1", i * 10)
                    put("y1", i * 10)
                }
            }
            val plan = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "input.exec",
                        buildJson { put("steps", org.clopsie.app.core.jsonArr(steps)) },
                    ),
                ),
            )
            val result = harness.apply(plan, confirmText = "RUN")
            assertEquals("failed", result.optString("status"))
            val item = result.optArray("items")!!.items.first().obj("applyItem")
            assertEquals("TIMEOUT", item.optString("errorCode"))
            val taps = harness.executor.executed.count {
                it.firstOrNull()?.endsWith("/input") == true && it.getOrNull(1) == "tap"
            }
            assertEquals(2, taps)
        } finally {
            harness.close()
        }
    }

    @Test
    fun exactDisabledStatesCanBePlannedAndApplied() {
        val harness = Harness()
        try {
            harness.executor.enabled["com.example.app"] = 1
            val exact = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "package.setEnabled",
                        buildJson {
                            put("package", "com.example.app")
                            put("state", "disabled_exact")
                        },
                    ),
                ),
            )
            assertEquals("ok", harness.apply(exact).optString("status"))
            assertEquals(2, harness.executor.enabled["com.example.app"])

            harness.executor.enabled["com.example.app"] = 1
            val untilUsed = harness.plan(
                listOf(
                    PlannedOpRequest(
                        "package.setEnabled",
                        buildJson {
                            put("package", "com.example.app")
                            put("state", "disabled_until_used")
                        },
                    ),
                ),
            )
            assertEquals("ok", harness.apply(untilUsed).optString("status"))
            assertEquals(4, harness.executor.enabled["com.example.app"])
        } finally {
            harness.close()
        }
    }
}
