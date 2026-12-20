package org.clopsie.app.bridge

import android.content.Context
import android.os.Process
import android.util.Log
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.clopsie.app.bridge.commands.AppOpEntry
import org.clopsie.app.bridge.commands.AppOpsParser
import org.clopsie.app.bridge.commands.CommandBuilders
import org.clopsie.app.bridge.commands.NetPolicyParser
import org.clopsie.app.bridge.commands.PackageDetails
import org.clopsie.app.bridge.commands.PackageDetailsParser
import org.clopsie.app.bridge.commands.PackageListParser
import org.clopsie.app.bridge.commands.PackageUid
import org.clopsie.app.bridge.store.AuditStore
import org.clopsie.app.bridge.store.BackupMeta
import org.clopsie.app.bridge.store.BackupStore
import org.clopsie.app.bridge.store.JournalStore
import org.clopsie.app.bridge.store.LogReportStore
import org.clopsie.app.bridge.store.PowerSettings
import org.clopsie.app.bridge.store.ReportMeta
import org.clopsie.app.privilege.PrivilegeManager
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.asLong
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonInt
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optArray
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.clopsie.app.core.strings

enum class BridgeState { STOPPED, STARTING, ACTIVE, STOPPING, KILLED }

data class BridgeSessionUi(
    val state: BridgeState = BridgeState.STOPPED,
    val backendLabel: String = "",
    val uid: Int = -1,
    val transport: String = "",
    val sessionId: String = "",
    val capabilities: BridgeCapabilities? = null,
    val error: String? = null,
    val rejectedConnections: Int = 0,
    val usedKillSwitch: Boolean = false,
)

data class PlannedOpRequest(val op: String, val params: JsonValue.Obj)

data class PlanItemView(
    val op: String,
    val target: JsonValue.Obj,
    val before: JsonValue.Obj,
    val after: JsonValue.Obj,
    val summary: String,
    val consentTier: String,
    val requiresTypedConfirm: String?,
)

data class PlanView(
    val planId: String,
    val digest: String,
    val expiresAtMs: Long,
    val summary: String,
    val typedConfirm: String?,
    val items: List<PlanItemView>,
)

data class ApplyItemView(
    val op: String,
    val target: JsonValue.Obj,
    val ok: Boolean,
    val before: JsonValue?,
    val after: JsonValue?,
    val errorCode: String?,
    val message: String?,
    val journalId: String?,
    val journalExtra: JsonValue?,
)

data class ApplyView(val status: String, val items: List<ApplyItemView>)

data class NetPolicySnapshot(
    val restrictBackground: Boolean?,
    val whitelist: Set<Int>,
    val blacklist: Set<Int>,
)

data class JournalRestorePrep(
    val plan: PlanView?,
    val conflict: Boolean,
    val live: JsonValue?,
    val message: String?,
    val alreadyRestored: Boolean = false,
)

class BridgeManager(
    context: Context,
    private val privilege: PrivilegeManager,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stateLock = Any()
    private val startCancelled = AtomicBoolean(false)
    private val receivedKillAudit = AtomicBoolean(false)

    val powerSettings = PowerSettings(appContext)
    val auditStore = AuditStore(appContext)
    val journalStore = JournalStore(appContext)
    val backupStore = BackupStore(appContext)
    val reportStore = LogReportStore(appContext)

    private val _state = MutableStateFlow(BridgeSessionUi())
    val state: StateFlow<BridgeSessionUi> = _state.asStateFlow()

    @Volatile
    private var launchResult: BridgeLaunchResult? = null

    @Volatile
    private var client: BridgeClient? = null

    private val callbacks = object : BridgeClientCallbacks {
        override fun onIntent(journal: JournalEntry, audit: AuditDraft): Boolean {
            if (!journalStore.beginPending(journal)) return false
            val entry = auditStore.append(audit)
            if (entry == null) {
                journalStore.markFailed(journal.id, "AUDIT_FAILED")
                return false
            }
            journalStore.updateAuditIntentSeq(journal.id, entry.seq)
            if (audit.op == "kill_switch") receivedKillAudit.set(true)
            return true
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
            // One retry for a transient write failure; the journal must not
            // claim a result the audit chain does not contain.
            val entry = auditStore.append(audit) ?: auditStore.append(audit)
            if (journalState == "applied") {
                journalStore.markApplied(journalId, after, entry?.seq, journalExtra)
            } else {
                journalStore.markFailed(journalId, journalError ?: "Operation failed.", entry?.seq)
            }
            if (entry == null) {
                Log.e("ClopsieBridge", "Result audit could not be written for journal $journalId")
                journalStore.markAuditGap(journalId, "Result audit was not written (storage error).")
            }
        }

        override fun onAudit(draft: AuditDraft): Boolean {
            if (draft.op == "kill_switch") receivedKillAudit.set(true)
            return auditStore.append(draft) != null
        }

        override fun onClosed(unexpected: Boolean) {
            scope.launch { handleConnectionClosed() }
        }
    }

    init {
        scope.launch {
            journalStore.reload()
            auditStore.reload()
            backupStore.reload()
            reportStore.reload()
            journalStore.markPendingUnknown()
        }
    }

    // ------------------------------------------------------------------
    // Session lifecycle
    // ------------------------------------------------------------------

    fun startWithRoot() = start(BridgeLaunchMode.ROOT)

    fun startWithShizuku() = start(BridgeLaunchMode.SHIZUKU)

    private fun start(mode: BridgeLaunchMode) {
        synchronized(stateLock) {
            val current = _state.value.state
            if (current == BridgeState.STARTING || current == BridgeState.ACTIVE || current == BridgeState.STOPPING) return
            startCancelled.set(false)
            receivedKillAudit.set(false)
            _state.value = BridgeSessionUi(state = BridgeState.STARTING)
        }
        scope.launch {
            try {
                if (powerSettings.currentAckVersion() < PowerSettings.CURRENT_ACK_VERSION) {
                    throw BridgeException(
                        "ACK_REQUIRED",
                        "Open Power tools and accept the power-user warning before starting the bridge.",
                    )
                }
                val result = BridgeLauncher.launch(
                    context = appContext,
                    privilege = privilege,
                    mode = mode,
                    callbacks = callbacks,
                    cancelled = { startCancelled.get() },
                )
                if (startCancelled.get() || _state.value.state != BridgeState.STARTING) {
                    try {
                        result.client.shutdown("cancelled")
                    } catch (_: Exception) {
                        // ignore
                    }
                    result.close()
                    _state.value = BridgeSessionUi(
                        state = BridgeState.KILLED,
                        usedKillSwitch = true,
                    )
                    BridgeService.stop(appContext)
                    return@launch
                }
                synchronized(stateLock) {
                    launchResult = result
                    client = result.client
                    _state.value = BridgeSessionUi(
                        state = BridgeState.ACTIVE,
                        backendLabel = result.ready.backend,
                        uid = result.ready.uid,
                        transport = result.ready.transport,
                        sessionId = result.ready.sessionId,
                        capabilities = result.ready.capabilities,
                        rejectedConnections = result.ready.rejectedConnections,
                    )
                }
                val label = readyLabel(result.ready.backend, result.ready.uid)
                BridgeService.start(appContext, label)
                journalStore.markPendingUnknown()
            } catch (error: BridgeException) {
                Log.e("ClopsieBridge", "bridge start failed ${error.code}: ${error.message}")
                synchronized(stateLock) {
                    launchResult = null
                    client = null
                    _state.value = if (error.code == "CANCELLED") {
                        BridgeSessionUi(state = BridgeState.KILLED, usedKillSwitch = true)
                    } else {
                        BridgeSessionUi(state = BridgeState.STOPPED, error = error.message ?: error.code)
                    }
                }
                BridgeService.stop(appContext)
            } catch (error: Exception) {
                Log.e("ClopsieBridge", "bridge start failed", error)
                synchronized(stateLock) {
                    launchResult = null
                    client = null
                    _state.value = BridgeSessionUi(
                        state = BridgeState.STOPPED,
                        error = error.message ?: error.javaClass.simpleName,
                    )
                }
                BridgeService.stop(appContext)
            }
        }
    }

    fun stop() {
        val current = _state.value
        if (current.state == BridgeState.STOPPED || current.state == BridgeState.KILLED || current.state == BridgeState.STOPPING) {
            return
        }
        val wasStarting = current.state == BridgeState.STARTING
        if (wasStarting) startCancelled.set(true)
        _state.value = current.copy(state = BridgeState.STOPPING, error = null)
        val activeClient = client
        val snapshot = current
        scope.launch {
            journalStore.markPendingUnknown()
            if (activeClient != null) {
                activeClient.shutdown("kill_switch")
                val deadline = System.currentTimeMillis() + 3000L
                while (System.currentTimeMillis() < deadline) {
                    val alive = launchResult?.processAlive() == true
                    if (!alive || activeClient.isClosed()) break
                    try {
                        Thread.sleep(50)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
                try {
                    activeClient.close(expected = true)
                } catch (_: Exception) {
                    // ignore
                }
            }
            try {
                launchResult?.close()
            } catch (_: Exception) {
                // ignore
            }
            launchResult = null
            client = null
            if (!receivedKillAudit.get()) {
                auditStore.append(
                    AuditDraft(
                        session = snapshot.sessionId.ifBlank { "s-local" },
                        actor = AuditActor("org.clopsie.app", Process.myUid(), Process.myPid()),
                        backend = snapshot.backendLabel.ifBlank { "none" },
                        brokerUid = snapshot.uid,
                        op = "kill_switch",
                        phase = "killed",
                        result = "client_closed",
                        message = "Broker unresponsive or closed; app closed the connection.",
                        consent = AuditConsent("kill", true),
                        extra = buildJson { put("reason", "kill_switch") },
                    ),
                )
            }
            _state.value = BridgeSessionUi(
                state = BridgeState.KILLED,
                usedKillSwitch = true,
                sessionId = "",
                backendLabel = "",
                uid = -1,
            )
            BridgeService.stop(appContext)
        }
    }

    fun onServiceDestroyed() {
        if (_state.value.state == BridgeState.ACTIVE) stop()
    }

    private fun handleConnectionClosed() {
        val current = _state.value
        if (current.state != BridgeState.ACTIVE) return
        // Any entry the broker was executing is now unconfirmed.
        journalStore.markPendingUnknown()
        _state.value = current.copy(
            state = BridgeState.STOPPED,
            backendLabel = "",
            uid = -1,
            transport = "",
            error = "Bridge closed unexpectedly. Pending actions were cancelled.",
        )
        try {
            launchResult?.close()
        } catch (_: Exception) {
            // ignore
        }
        launchResult = null
        client = null
        BridgeService.stop(appContext)
        auditStore.append(
            AuditDraft(
                session = current.sessionId.ifBlank { "s-local" },
                actor = AuditActor("org.clopsie.app", Process.myUid(), Process.myPid()),
                backend = current.backendLabel.ifBlank { "none" },
                brokerUid = current.uid,
                op = "bridge.stop",
                phase = "result",
                result = "closed",
                message = "Broker connection closed unexpectedly.",
                consent = AuditConsent("read", true),
            ),
        )
    }

    private fun readyLabel(backend: String, uid: Int): String = when (backend) {
        "root" -> "Root (UID 0)"
        "shell" -> "Shell (UID 2000)"
        else -> "UID $uid"
    }

    private fun requireClient(): BridgeClient {
        val current = _state.value
        if (current.state != BridgeState.ACTIVE) {
            throw BridgeException("NO_BRIDGE", "The privileged bridge is not active. Start it in Power tools first.")
        }
        return client ?: throw BridgeException("NO_BRIDGE", "The privileged bridge is not connected.")
    }

    // ------------------------------------------------------------------
    // Audit helpers
    // ------------------------------------------------------------------

    fun appendAudit(
        op: String,
        result: String = "ok",
        errorCode: String? = null,
        message: String? = null,
        target: JsonValue? = null,
        before: JsonValue? = null,
        after: JsonValue? = null,
        planId: String? = null,
        journalId: String? = null,
        extra: JsonValue? = null,
        consentTier: String = "read",
        phase: String = "result",
    ) {
        val current = _state.value
        auditStore.append(
            AuditDraft(
                session = current.sessionId.ifBlank { "s-local" },
                actor = AuditActor("org.clopsie.app", Process.myUid(), Process.myPid()),
                backend = current.backendLabel.ifBlank { "none" },
                brokerUid = current.uid,
                op = op,
                phase = phase,
                planId = planId,
                journalId = journalId,
                target = target,
                before = before,
                after = after,
                consent = AuditConsent(consentTier, true),
                result = result,
                errorCode = errorCode,
                message = message,
                extra = extra,
            ),
        )
    }

    private fun auditRead(op: String, params: JsonValue.Obj, result: String, errorCode: String?, message: String?) {
        val pkg = params.optString("package")
        val target = if (pkg != null) buildJson { put("package", pkg) } else null
        appendAudit(
            op = op,
            result = result,
            errorCode = errorCode,
            message = message,
            target = target,
            consentTier = "read",
        )
    }

    fun exportAudit(): File? {
        val file = auditStore.export()
        appendAudit(
            op = "audit.export",
            result = if (file != null) "ok" else "error",
            errorCode = if (file == null) "EXPORT_FAILED" else null,
            extra = file?.let { buildJson { put("fileName", it.name) } },
        )
        return file
    }

    fun clearAudit(): Boolean {
        val ok = auditStore.clear()
        appendAudit(
            op = "audit.clear",
            result = if (ok) "ok" else "error",
            errorCode = if (ok) null else "CLEAR_FAILED",
        )
        return ok
    }

    // ------------------------------------------------------------------
    // Reads
    // ------------------------------------------------------------------

    suspend fun read(
        op: String,
        params: JsonValue.Obj = JsonValue.Obj(emptyMap()),
        timeoutMs: Long = 30_000,
    ): JsonValue.Obj =
        withContext(Dispatchers.IO) {
            val c = requireClient()
            try {
                val data = c.read(op, params, timeoutMs)
                auditRead(op, params, "ok", null, null)
                data
            } catch (error: BridgeException) {
                auditRead(op, params, "error", error.code, error.message)
                throw error
            }
        }

    private suspend fun readStream(
        op: String,
        params: JsonValue.Obj,
        timeoutMs: Long = 90_000,
    ): Pair<JsonValue.Obj, ByteArray> = withContext(Dispatchers.IO) {
        val c = requireClient()
        try {
            val result = c.readStream(op, params, timeoutMs)
            auditRead(op, params, "ok", null, null)
            result
        } catch (error: BridgeException) {
            auditRead(op, params, "error", error.code, error.message)
            throw error
        }
    }

    suspend fun listPackages(filter: String = "all"): List<PackageUid> {
        val data = read(
            "packages.list",
            buildJson { put("filter", filter) },
        )
        return PackageListParser.parse(data.optString("text") ?: "").sortedBy { it.packageName }
    }

    suspend fun loadDetails(packageName: String): PackageDetails {
        val data = read("packages.details", buildJson { put("package", packageName) })
        return PackageDetailsParser.parse(packageName, data.optString("text") ?: "")
    }

    suspend fun loadPermissions(packageName: String): PackageDetails {
        val data = read("permissions.get", buildJson { put("package", packageName) })
        return PackageDetailsParser.parse(packageName, data.optString("text") ?: "")
    }

    suspend fun loadAppOps(packageName: String): Map<String, AppOpEntry> {
        val data = read("appops.get", buildJson { put("package", packageName) })
        return AppOpsParser.parse(data.optString("text") ?: "")
    }

    suspend fun loadNetPolicy(): NetPolicySnapshot {
        val data = read("netpolicy.get")
        return NetPolicySnapshot(
            restrictBackground = NetPolicyParser.parseGlobalRestrictBackground(data.optString("global") ?: ""),
            whitelist = NetPolicyParser.parseUidList(data.optString("whitelist") ?: ""),
            blacklist = NetPolicyParser.parseUidList(data.optString("blacklist") ?: ""),
        )
    }

    suspend fun loadPids(packageName: String): List<Int> {
        val data = read("logs.pids", buildJson { put("package", packageName) })
        return data.optArray("pids")?.items?.mapNotNull { (it as? JsonValue.Num)?.asLong()?.toInt() } ?: emptyList()
    }

    suspend fun dropboxIndex(): String {
        val data = read("logs.dropboxIndex", timeoutMs = 30_000)
        return data.optString("text") ?: ""
    }

    suspend fun collectDropbox(tag: String, filterPackage: String?): ReportMeta? {
        val params = buildJson { put("tag", tag) }
        val (data, stream) = readStream("logs.dropboxPrint", params, 90_000)
        val truncated = data.optBoolean("truncated") == true
        var text = String(stream, Charsets.UTF_8)
        if (!filterPackage.isNullOrBlank()) {
            val needle = filterPackage.trim()
            val lines = text.lines()
            val matching = lines.filter { it.contains(needle) }
            text = if (matching.isEmpty()) "" else matching.joinToString("\n")
        }
        if (text.isBlank()) return null
        return reportStore.save(
            source = "dropbox",
            label = "Dropbox $tag" + (filterPackage?.let { " ($it)" } ?: ""),
            filter = filterPackage,
            rawText = text,
            truncatedInput = truncated,
            backendUid = _state.value.uid,
        )
    }

    suspend fun collectLogcat(
        lines: Int,
        buffers: List<String>,
        filterPackage: String?,
    ): ReportMeta? {
        val pids = if (!filterPackage.isNullOrBlank()) {
            try {
                loadPids(filterPackage)
            } catch (_: Exception) {
                emptyList()
            }
        } else {
            emptyList()
        }
        val params = buildJson {
            put("lines", lines)
            put("buffers", jsonArr(buffers.map { jsonString(it) }))
            filterPackage?.let { put("package", it) }
        }
        val (data, stream) = readStream("logs.logcat", params, 90_000)
        val truncated = data.optBoolean("truncated") == true
        var text = String(stream, Charsets.UTF_8)
        if (!filterPackage.isNullOrBlank() && pids.isEmpty()) {
            val needle = filterPackage.trim()
            text = text.lines().filter { it.contains(needle) }.joinToString("\n")
        }
        if (text.isBlank()) return null
        return reportStore.save(
            source = "logcat",
            label = "Logcat" + (filterPackage?.let { " ($it)" } ?: ""),
            filter = filterPackage,
            rawText = text,
            truncatedInput = truncated,
            backendUid = _state.value.uid,
        )
    }

    // ------------------------------------------------------------------
    // Plan and apply
    // ------------------------------------------------------------------

    suspend fun plan(ops: List<PlannedOpRequest>): PlanView = withContext(Dispatchers.IO) {
        val c = requireClient()
        val opsJson = jsonArr(ops.map { request ->
            buildJson {
                put("op", request.op)
                put("params", request.params)
            }
        })
        try {
            val data = c.plan(opsJson)
            val view = parsePlan(data)
            appendAudit(
                op = ops.firstOrNull()?.op ?: "plan",
                phase = "plan",
                result = "ok",
                planId = view.planId,
                consentTier = planConsentTier(view),
                extra = buildJson { put("itemCount", view.items.size) },
            )
            view
        } catch (error: BridgeException) {
            appendAudit(
                op = ops.firstOrNull()?.op ?: "plan",
                phase = "plan",
                result = "error",
                errorCode = error.code,
                message = error.message,
                consentTier = "reversible",
            )
            throw error
        }
    }

    private fun planConsentTier(plan: PlanView): String =
        plan.items.firstOrNull()?.consentTier ?: "reversible"

    suspend fun apply(
        plan: PlanView,
        confirmText: String?,
        archiveFile: File? = null,
    ): ApplyView = withContext(Dispatchers.IO) {
        val c = requireClient()
        val firstOp = plan.items.firstOrNull()?.op
        when (firstOp) {
            "backup.create" -> applyBackup(c, plan, confirmText)
            "restore.apply" -> {
                val file = archiveFile
                    ?: throw BridgeException("MISSING_ARCHIVE", "Choose a backup archive to restore.")
                val transferId = BridgeAuth.newTransferId()
                val data = c.apply(plan.planId, plan.digest, confirmText, transferId, file)
                parseApply(data)
            }
            else -> {
                val data = c.apply(plan.planId, plan.digest, confirmText, null, null)
                parseApply(data)
            }
        }
    }

    private fun applyBackup(c: BridgeClient, plan: PlanView, confirmText: String?): ApplyView {
        val first = plan.items.firstOrNull() ?: throw BridgeException("BAD_PLAN", "Backup plan is empty.")
        val pkg = first.target.optString("package")
            ?: throw BridgeException("BAD_PLAN", "Backup target package is missing.")
        val backupId = backupStore.newBackupId()
        val transferId = BridgeAuth.newTransferId()
        val part = backupStore.partFile(backupId)
        val out = FileOutputStream(part)
        val digest = MessageDigest.getInstance("SHA-256")
        val lock = Any()
        var offset = 0L
        var streamError: String? = null
        var committed = false
        var brokerApplied = false
        var journalId: String? = null
        try {
            c.registerSink(transferId) { chunkOffset, data ->
                synchronized(lock) {
                    if (streamError == null) {
                        if (chunkOffset != offset) {
                            streamError = "BAD_STREAM_OFFSET"
                        } else {
                            try {
                                out.write(data)
                                digest.update(data)
                                offset += data.size
                            } catch (error: Exception) {
                                streamError = "WRITE_FAILED"
                            }
                        }
                    }
                }
            }
            val data = c.apply(plan.planId, plan.digest, confirmText, transferId, null)
            val view = parseApply(data)
            val item = view.items.firstOrNull()
            journalId = item?.journalId
            brokerApplied = view.status == "ok" && item != null && item.ok
            if (!brokerApplied || item == null) {
                return view
            }
            try {
                out.flush()
                out.fd.sync()
            } catch (_: Exception) {
                // ignore sync failure on providers that do not support it
            }
            try {
                out.close()
            } catch (_: Exception) {
                // ignore
            }
            val failure = synchronized(lock) { streamError }
            if (failure != null) throw BridgeException(failure, "Backup stream failed while writing.")
            val extraObj = (item.journalExtra as? JsonValue.Obj)
            val expected = parseBackupArchiveExpectation(extraObj)
            val actualSha = sha256Hex(digest.digest())
            if (offset != expected.size || !actualSha.equals(expected.sha256, ignoreCase = true)) {
                throw BridgeException(
                    "BACKUP_VERIFY_FAILED",
                    "Backup archive did not match the broker checksum. Nothing was saved.",
                )
            }
            val meta = BackupMeta(
                id = backupId,
                packageName = pkg,
                versionCode = expected.versionCode,
                appId = expected.appId,
                userId = 0,
                createdAtMs = System.currentTimeMillis(),
                archiveSize = offset,
                sha256 = actualSha,
                estimatedBytes = expected.estimatedBytes,
                rootContext = expected.rootContext,
                backendUid = _state.value.uid,
                fileName = "$backupId.tar.gz",
            )
            if (backupStore.commit(meta, part) == null) {
                throw BridgeException("BACKUP_SAVE_FAILED", "Could not save the backup archive.")
            }
            committed = true
            return view
        } catch (error: Exception) {
            if (!committed) {
                try {
                    out.close()
                } catch (_: Exception) {
                    // ignore
                }
                // The broker already recorded the backup as applied, but the
                // archive was never saved: leave no applied entry with no archive.
                if (brokerApplied) {
                    journalId?.let { journalStore.markFailed(it, "Backup archive was not saved.") }
                }
            }
            throw if (error is BridgeException) error else BridgeException(
                "BACKUP_FAILED",
                error.message ?: error.javaClass.simpleName,
            )
        } finally {
            c.unregisterSink(transferId)
            if (!committed) {
                try {
                    out.close()
                } catch (_: Exception) {
                    // ignore
                }
                backupStore.discardPart(part)
            }
        }
    }

    // ------------------------------------------------------------------
    // Restore lists
    // ------------------------------------------------------------------

    fun buildRestoreOp(entry: JournalEntry): PlannedOpRequest? {
        val before = entry.before as? JsonValue.Obj ?: return null
        val target = entry.target as? JsonValue.Obj
        return when (entry.op) {
            "package.setEnabled" -> {
                val pkg = target?.optString("package") ?: return null
                val enabled = before.optLong("enabled")?.toInt() ?: return null
                val state = RestoreStateMapping.enabledState(enabled)
                PlannedOpRequest(
                    "package.setEnabled",
                    buildJson {
                        put("package", pkg)
                        put("state", state)
                    },
                )
            }
            "permission.set" -> {
                val pkg = target?.optString("package") ?: return null
                val permission = target.optString("permission") ?: return null
                val granted = before.fields["granted"] as? JsonValue.Bool ?: return null
                val flagsArr = before.fields["flags"] as? JsonValue.Arr
                val flags = flagsArr?.items?.mapNotNull { (it as? JsonValue.Str)?.value }?.toSet() ?: emptySet()
                PlannedOpRequest(
                    "permission.set",
                    buildJson {
                        put("package", pkg)
                        put("permission", permission)
                        put("grant", granted.value)
                        put("userSet", "USER_SET" in flags)
                        put("userFixed", "USER_FIXED" in flags)
                    },
                )
            }
            "appops.set" -> {
                val pkg = target?.optString("package") ?: return null
                val opName = target.optString("appOp") ?: return null
                val mode = before.optString("mode") ?: return null
                PlannedOpRequest(
                    "appops.set",
                    buildJson {
                        put("package", pkg)
                        put("op", opName)
                        put("mode", mode)
                    },
                )
            }
            "netpolicy.setGlobal" -> {
                val restrict = before.fields["restrictBackground"] as? JsonValue.Bool ?: return null
                PlannedOpRequest(
                    "netpolicy.setGlobal",
                    buildJson { put("restrictBackground", restrict.value) },
                )
            }
            "netpolicy.setUid" -> {
                val pkg = target?.optString("package") ?: return null
                val whitelist = before.fields["whitelist"] as? JsonValue.Bool
                val blacklist = before.fields["blacklist"] as? JsonValue.Bool
                val access = when {
                    whitelist?.value == true -> "whitelist"
                    blacklist?.value == true -> "blacklist"
                    else -> "default"
                }
                PlannedOpRequest(
                    "netpolicy.setUid",
                    buildJson {
                        put("package", pkg)
                        put("access", access)
                    },
                )
            }
            else -> null
        }
    }

    suspend fun prepareJournalRestore(entry: JournalEntry, force: Boolean = false): JournalRestorePrep =
        withContext(Dispatchers.IO) {
            val request = buildRestoreOp(entry)
                ?: return@withContext JournalRestorePrep(null, false, null, "This journal entry cannot be restored.")
            val live = try {
                liveBeforeForOp(request)
            } catch (error: BridgeException) {
                return@withContext JournalRestorePrep(null, false, null, error.message)
            }
            val after = entry.after as? JsonValue.Obj
            val matches = after != null && statesMatch(request.op, after, live)
            if (!matches && !force && after != null) {
                journalStore.markConflict(entry.id, "Current state changed outside Clopsie.")
                return@withContext JournalRestorePrep(
                    plan = null,
                    conflict = true,
                    live = live,
                    message = "Current state differs from what Clopsie applied. Review before restoring anyway.",
                )
            }
            try {
                val plan = plan(listOf(request))
                return@withContext JournalRestorePrep(plan, false, live, null)
            } catch (error: BridgeException) {
                if (error.code == "ALREADY_IN_STATE") {
                    journalStore.markRestored(entry.id)
                    return@withContext JournalRestorePrep(
                        plan = null,
                        conflict = false,
                        live = live,
                        message = "Already restored to the saved state.",
                        alreadyRestored = true,
                    )
                }
                return@withContext JournalRestorePrep(null, false, live, error.message)
            }
        }

    private suspend fun liveBeforeForOp(request: PlannedOpRequest): JsonValue.Obj {
        return when (request.op) {
            "package.setEnabled" -> {
                val pkg = request.params.optString("package") ?: throw BridgeException("BAD_PARAM", "Missing package.")
                val details = loadDetails(pkg)
                buildJson {
                    put("enabled", details.enabled ?: -1)
                    put("disabled", details.isDisabled)
                }
            }
            "permission.set" -> {
                val pkg = request.params.optString("package") ?: throw BridgeException("BAD_PARAM", "Missing package.")
                val permission = request.params.optString("permission") ?: throw BridgeException("BAD_PARAM", "Missing permission.")
                val state = loadPermissions(pkg).runtimePermissions[permission]
                    ?: throw BridgeException("NOT_RUNTIME_PERMISSION", "Permission is not present.")
                buildJson {
                    put("granted", state.granted)
                    put("flags", jsonArr(state.flags.sorted().map { jsonString(it) }))
                }
            }
            "appops.set" -> {
                val pkg = request.params.optString("package") ?: throw BridgeException("BAD_PARAM", "Missing package.")
                val opName = request.params.optString("op") ?: throw BridgeException("BAD_PARAM", "Missing op.")
                val entry = loadAppOps(pkg).values.firstOrNull { it.token == opName || it.token.substringAfterLast(':').equals(opName, ignoreCase = true) }
                    ?: throw BridgeException("UNSUPPORTED_OP", "App-op is not reported.")
                buildJson {
                    put("token", entry.token)
                    put("mode", entry.mode)
                    put("uidScoped", false)
                }
            }
            "netpolicy.setGlobal" -> {
                val snapshot = loadNetPolicy()
                buildJson {
                    put("restrictBackground", snapshot.restrictBackground ?: false)
                }
            }
            "netpolicy.setUid" -> {
                val pkg = request.params.optString("package") ?: throw BridgeException("BAD_PARAM", "Missing package.")
                val snapshot = loadNetPolicy()
                val packages = listPackages("all")
                val uid = packages.firstOrNull { it.packageName == pkg }?.uid
                    ?: throw BridgeException("UID_NOT_FOUND", "Could not resolve package UID.")
                buildJson {
                    put("uid", uid)
                    put("whitelist", uid in snapshot.whitelist)
                    put("blacklist", uid in snapshot.blacklist)
                }
            }
            else -> throw BridgeException("BAD_PARAM", "Unsupported restore operation.")
        }
    }

    private fun statesMatch(op: String, after: JsonValue.Obj, live: JsonValue.Obj): Boolean {
        val keys = when (op) {
            "package.setEnabled" -> listOf("enabled", "disabled")
            "permission.set" -> listOf("granted", "flags")
            "appops.set" -> listOf("token", "mode")
            "netpolicy.setGlobal" -> listOf("restrictBackground")
            "netpolicy.setUid" -> listOf("uid", "whitelist", "blacklist")
            else -> emptyList()
        }
        if (keys.isEmpty()) return false
        for (key in keys) {
            val expected = after.fields[key] ?: continue
            val actual = live.fields[key] ?: return false
            if (expected != actual) return false
        }
        return true
    }

    fun markJournalRestored(id: String) {
        journalStore.markRestored(id)
    }

    // ------------------------------------------------------------------
    // Parsing helpers
    // ------------------------------------------------------------------

    companion object {
        fun parsePlan(data: JsonValue.Obj): PlanView {
            val itemsArr = data.optArray("items") ?: JsonValue.Arr(emptyList())
            val items = itemsArr.items.map { raw ->
                val obj = raw.obj("planItem")
                PlanItemView(
                    op = obj.optString("op") ?: "",
                    target = obj.optObject("target") ?: JsonValue.Obj(emptyMap()),
                    before = obj.optObject("before") ?: JsonValue.Obj(emptyMap()),
                    after = obj.optObject("after") ?: JsonValue.Obj(emptyMap()),
                    summary = obj.optString("summary") ?: "",
                    consentTier = obj.optString("consentTier") ?: "reversible",
                    requiresTypedConfirm = obj.optString("requiresTypedConfirm"),
                )
            }
            return PlanView(
                planId = data.optString("planId") ?: "",
                digest = data.optString("digest") ?: "",
                expiresAtMs = data.optLong("expiresAtMs") ?: 0L,
                summary = data.optString("summary") ?: "",
                typedConfirm = data.optString("typedConfirm"),
                items = items,
            )
        }

        fun parseApply(data: JsonValue.Obj): ApplyView {
            val itemsArr = data.optArray("items") ?: JsonValue.Arr(emptyList())
            val items = itemsArr.items.map { raw ->
                val obj = raw.obj("applyItem")
                ApplyItemView(
                    op = obj.optString("op") ?: "",
                    target = obj.optObject("target") ?: JsonValue.Obj(emptyMap()),
                    ok = obj.optBoolean("ok") == true,
                    before = obj.fields["before"],
                    after = obj.fields["after"],
                    errorCode = obj.optString("errorCode"),
                    message = obj.optString("message"),
                    journalId = obj.optString("journalId"),
                    journalExtra = obj.fields["journalExtra"],
                )
            }
            return ApplyView(
                status = data.optString("status") ?: "failed",
                items = items,
            )
        }
    }

    private fun JsonValue.Obj.optArrayOrNull(key: String): JsonValue.Arr? = optArray(key)
}

internal data class BackupArchiveExpectation(
    val size: Long,
    val sha256: String,
    val versionCode: Long,
    val appId: Int,
    val estimatedBytes: Long,
    val rootContext: String,
)

/**
 * Reads the broker-reported archive facts from a backup journal entry. A
 * missing size or checksum is a verification failure, never a silent pass:
 * without them the received archive cannot be proven to be the one the broker
 * produced.
 */
internal fun parseBackupArchiveExpectation(extra: JsonValue.Obj?): BackupArchiveExpectation {
    val obj = extra ?: throw BridgeException(
        "BACKUP_VERIFY_FAILED",
        "The broker did not report the backup size. Nothing was saved.",
    )
    val size = obj.optLong("size")
        ?: throw BridgeException(
            "BACKUP_VERIFY_FAILED",
            "The broker did not report the backup size. Nothing was saved.",
        )
    val sha = obj.optString("sha256")
    if (sha.isNullOrEmpty()) {
        throw BridgeException(
            "BACKUP_VERIFY_FAILED",
            "The broker did not report the backup checksum. Nothing was saved.",
        )
    }
    return BackupArchiveExpectation(
        size = size,
        sha256 = sha,
        versionCode = obj.optLong("versionCode") ?: 0L,
        appId = obj.optLong("appId")?.toInt() ?: 0,
        estimatedBytes = obj.optLong("estimatedBytes") ?: 0L,
        rootContext = obj.optString("rootContext") ?: "",
    )
}
