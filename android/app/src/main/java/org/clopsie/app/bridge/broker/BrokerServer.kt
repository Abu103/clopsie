package org.clopsie.app.bridge.broker

import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import org.clopsie.app.bridge.AuditActor
import org.clopsie.app.bridge.AuditConsent
import org.clopsie.app.bridge.AuditDraft
import org.clopsie.app.bridge.BridgeAuth
import org.clopsie.app.bridge.BridgeFraming
import org.clopsie.app.bridge.BridgeProtocolException
import org.clopsie.app.bridge.CanonicalJson
import org.clopsie.app.bridge.JournalEntry
import org.clopsie.app.bridge.JournalState
import org.clopsie.app.bridge.LaunchPayload
import org.clopsie.app.bridge.commands.OperationException
import org.clopsie.app.core.JsonException
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.asLong
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString

class BrokerServer(
    private val transport: BridgeTransport,
    private val launch: LaunchPayload,
    private val state: BrokerState,
    private val registry: OperationRegistry,
    private val clock: () -> Long = { System.currentTimeMillis() },
    private val log: (String) -> Unit = { System.err.println(it) },
) {
    private val writeLock = Any()
    private val transportOpen = AtomicBoolean(true)
    private val pendingAcks = ConcurrentHashMap<String, CompletableFuture<JsonValue.Obj>>()
    private val incomingTransfers = ConcurrentHashMap<String, IncomingTransfer>()
    private val requestPool = Executors.newFixedThreadPool(3) { runnable ->
        Thread(runnable, "clopsie-broker-worker").apply { isDaemon = true }
    }
    private val planIdRegex = Regex("^[A-Za-z0-9_-]{1,80}$")

    fun run() {
        try {
            if (transport.peerUid != null && transport.peerUid != launch.allowUid) {
                throw BridgeProtocolException("peer UID is not allowlisted")
            }
            handshake()
        } catch (error: Exception) {
            log("clopsie-broker: handshake rejected: ${error.message ?: error.javaClass.simpleName}")
            closeTransport()
            state.markKilled()
            state.shutdownDone.countDown()
            requestPool.shutdownNow()
            return
        }
        state.actorPid = transport.peerPid ?: 0
        var shutdownReason = "disconnect"
        try {
            while (true) {
                val frame = try {
                    BridgeFraming.readFrame(transport.input, BridgeFraming.MAX_JSON_FRAME, BridgeFraming.MAX_BINARY_FRAME)
                } catch (error: Exception) {
                    if (state.shutdownStarted.get()) {
                        break
                    }
                    log("clopsie-broker: connection error: ${error.message ?: error.javaClass.simpleName}")
                    beginShutdown("protocol_error", canAudit = false)
                    break
                } ?: break
                if (frame.kind == BridgeFraming.KIND_BINARY) {
                    val chunk = try {
                        BridgeFraming.decodeBinaryChunk(frame)
                    } catch (error: BridgeProtocolException) {
                        log("clopsie-broker: bad binary frame")
                        beginShutdown("protocol_error", canAudit = false)
                        break
                    }
                    val receiver = incomingTransfers[chunk.transferId]
                    if (receiver == null) {
                        // Late chunk for a transfer that already ended (timeout,
                        // cancel, cleanup). The operation's own error reports the
                        // failure; keep the session for the next request.
                        log("clopsie-broker: dropping binary chunk for unknown transfer")
                        continue
                    }
                    receiver.onChunk(chunk.offset, chunk.data)
                    continue
                }
                val obj = try {
                    BridgeFraming.decodeJsonObject(frame.payload)
                } catch (error: BridgeProtocolException) {
                    log("clopsie-broker: invalid JSON frame")
                    beginShutdown("protocol_error", canAudit = false)
                    break
                }
                val type = obj.optString("type")
                if (type == null) {
                    log("clopsie-broker: frame without type")
                    beginShutdown("protocol_error", canAudit = false)
                    break
                }
                when (type) {
                    "intent.ack", "audit.ack" -> {
                        val id = obj.optString("id")
                        if (id != null) pendingAcks.remove(id)?.complete(obj)
                    }
                    "shutdown" -> {
                        val reason = obj.optString("reason") ?: "kill_switch"
                        beginShutdown(reason, canAudit = true)
                    }
                    "request" -> {
                        if (!state.isActive()) {
                            answerKilled(obj)
                            continue
                        }
                        val id = obj.optString("id")
                        if (id == null || !isValidId(id)) {
                            protocolError()
                            break
                        }
                        val op = obj.optString("op")
                        if (op == null) {
                            sendError(id, "BAD_REQUEST", "Missing op.")
                            continue
                        }
                        val params = obj.optObject("params")
                        if (params == null) {
                            sendError(id, "BAD_PARAM", "Missing params object.")
                            continue
                        }
                        val transferId = obj.optString("transferId")
                        requestPool.execute {
                            handleRead(id, op, params, transferId)
                        }
                    }
                    "plan" -> {
                        if (!state.isActive()) {
                            answerKilled(obj)
                            continue
                        }
                        val id = obj.optString("id")
                        if (id == null || !isValidId(id)) {
                            protocolError()
                            break
                        }
                        val ops = obj.fields["ops"] as? JsonValue.Arr
                        if (ops == null) {
                            sendError(id, "BAD_REQUEST", "Missing ops array.")
                            continue
                        }
                        requestPool.execute { handlePlan(id, ops) }
                    }
                    "apply" -> {
                        if (!state.isActive()) {
                            answerKilled(obj)
                            continue
                        }
                        val id = obj.optString("id")
                        if (id == null || !isValidId(id)) {
                            protocolError()
                            break
                        }
                        val planId = obj.optString("planId")
                        val digest = obj.optString("digest")
                        val confirmText = obj.optString("confirmText")
                        val transferId = obj.optString("transferId")
                        if (planId == null || digest == null) {
                            sendError(id, "BAD_REQUEST", "Missing planId or digest.")
                            continue
                        }
                        val plan = state.plans[planId]
                        if (plan != null && plan.ops.any { it.op == "restore.apply" }) {
                            if (transferId == null || !BridgeFraming.isValidTransferId(transferId)) {
                                sendError(id, "BAD_REQUEST", "Restore requires a valid transferId.")
                                continue
                            }
                            val restoreOp = plan.ops.first { it.op == "restore.apply" }
                            val archiveSize = (restoreOp.params.fields["archiveSize"] as? JsonValue.Num)?.asLong() ?: -1L
                            val archiveSha = (restoreOp.params.fields["archiveSha256"] as? JsonValue.Str)?.value ?: ""
                            if (archiveSize <= 0 || incomingTransfers[transferId] == null) {
                                val stagingDir = File("/data/local/tmp/clopsie-restore-${shortId()}")
                                val archiveFile = File(stagingDir, "archive.tar.gz")
                                val transfer = try {
                                    IncomingTransfer(
                                        transferId = transferId,
                                        stagingDir = stagingDir,
                                        archiveFile = archiveFile,
                                        expectedSize = archiveSize,
                                        expectedSha256 = archiveSha,
                                    )
                                } catch (error: Exception) {
                                    sendError(
                                        id,
                                        "STAGING_FAILED",
                                        error.message ?: "Could not create the restore staging area.",
                                    )
                                    continue
                                }
                                incomingTransfers[transferId] = transfer
                            }
                        }
                        requestPool.execute {
                            handleApply(id, planId, digest, confirmText, transferId)
                        }
                    }
                    else -> {
                        log("clopsie-broker: unknown frame type")
                        protocolError()
                        break
                    }
                }
            }
        } finally {
            if (!state.shutdownStarted.get()) {
                beginShutdown(shutdownReason, canAudit = false)
            }
        }
        try {
            state.shutdownDone.await(5, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
            // ignore
        }
        requestPool.shutdownNow()
        closeTransport()
    }

    private fun protocolError() {
        beginShutdown("protocol_error", canAudit = false)
    }

    private fun handshake() {
        val sessionId = state.sessionId
        val nonceB = BridgeAuth.newNonce()
        writeJson(
            buildJson {
                put("type", "hello")
                put("protocol", BridgeAuth.PROTOCOL_VERSION)
                put("sessionId", sessionId)
                put("nonceB", nonceB)
            },
        )
        try {
            transport.setReadTimeout(2000)
        } catch (_: Exception) {
            // stdio transports have no socket timeout
        }
        val auth = BridgeFraming.readJsonFrame(transport.input, BridgeFraming.MAX_JSON_FRAME)
            ?: throw BridgeProtocolException("missing auth frame")
        if (auth.optString("type") != "auth") throw BridgeProtocolException("expected auth")
        val nonceC = auth.optString("nonceC") ?: throw BridgeProtocolException("missing nonceC")
        val macC = auth.optString("macC") ?: throw BridgeProtocolException("missing macC")
        try {
            val decoded = java.util.Base64.getDecoder().decode(nonceC)
            if (decoded.size != 16) throw BridgeProtocolException("invalid nonceC")
        } catch (error: BridgeProtocolException) {
            throw error
        } catch (_: Exception) {
            throw BridgeProtocolException("invalid nonceC")
        }
        if (!BridgeAuth.verifyClientMac(launch.secret, sessionId, nonceB, nonceC, macC)) {
            throw BridgeProtocolException("client MAC mismatch")
        }
        val macB = BridgeAuth.brokerMac(launch.secret, sessionId, nonceB, nonceC)
        writeJson(
            buildJson {
                put("type", "auth.ok")
                put("macB", macB)
            },
        )
        writeJson(
            buildJson {
                put("type", "ready")
                put("protocol", BridgeAuth.PROTOCOL_VERSION)
                put("sessionId", sessionId)
                put("uid", state.backendUid)
                put("gid", state.backendGid)
                put("backend", state.backendLabel)
                put("transport", transport.transportName)
                put("capabilities", state.capabilities.toJson())
                put("peerPid", transport.peerPid ?: 0)
                put("rejectedConnections", state.rejectedConnections)
            },
        )
        try {
            transport.setReadTimeout(0)
        } catch (_: Exception) {
            // stdio transports have no socket timeout
        }
    }

    private fun handleRead(id: String, op: String, params: JsonValue.Obj, transferId: String?) {
        try {
            if (!state.isActive()) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            val outcome = registry.read(op, params)
            if (outcome.stream != null) {
                if (transferId == null || !BridgeFraming.isValidTransferId(transferId)) {
                    sendError(id, "BAD_REQUEST", "Streaming read requires a valid transferId.")
                    return
                }
                val bytes = outcome.stream
                var offset = 0L
                val chunkSize = 256 * 1024
                var position = 0
                while (position < bytes.size) {
                    if (!state.isActive()) {
                        sendError(id, "KILLED", "Kill switch active.")
                        return
                    }
                    val end = minOf(position + chunkSize, bytes.size)
                    val chunk = bytes.copyOfRange(position, end)
                    writeBinary(transferId, offset, chunk)
                    offset += chunk.size
                    position = end
                }
            }
            sendResponse(id, outcome.data)
        } catch (error: OperationException) {
            sendError(id, error.code, error.message ?: error.code)
        } catch (error: Exception) {
            sendError(id, "EXEC_FAILED", error.message ?: error.javaClass.simpleName)
        }
    }

    private fun handlePlan(id: String, ops: JsonValue.Arr) {
        var locked = false
        try {
            if (!state.isActive()) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            locked = state.mutationLock.tryLock(10, TimeUnit.SECONDS)
            if (!locked) {
                sendError(id, "BUSY", "Another privileged operation is still running.")
                return
            }
            if (!state.isActive()) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            val batch = registry.buildPlan(ops)
            val beforeList = jsonArr(batch.ops.map { it.before })
            val digestInput = buildJson {
                put("sessionId", state.sessionId)
                put("ops", jsonArr(batch.ops.map { item ->
                    buildJson {
                        put("op", item.op)
                        put("params", item.params)
                    }
                }))
                put("before", beforeList)
            }
            val digest = CanonicalJson.sha256(digestInput)
            val planId = "p-" + BridgeAuth.hex(BridgeAuth.randomBytes(16))
            val expiresAt = clock() + PLAN_TTL_MS
            prunePlans()
            val stored = StoredPlan(
                planId = planId,
                digest = digest,
                expiresAtMs = expiresAt,
                ops = batch.ops,
                beforeList = org.clopsie.app.core.JsonValue.Obj(
                    batch.ops.mapIndexed { index, item -> index.toString() to item.before }.toMap(LinkedHashMap()),
                ),
                summary = batch.summary,
                typedConfirm = batch.typedConfirm,
                createdAtMs = clock(),
            )
            state.plans[planId] = stored
            val itemsJson = jsonArr(batch.ops.map { item ->
                buildJson {
                    put("op", item.op)
                    put("target", item.target)
                    put("before", item.before)
                    put("after", item.after)
                    put("summary", item.summary)
                    put("consentTier", item.consentTier)
                    item.requiresTypedConfirm?.let { put("requiresTypedConfirm", it) }
                }
            })
            sendResponse(
                id,
                buildJson {
                    put("planId", planId)
                    put("digest", digest)
                    put("expiresAtMs", expiresAt)
                    put("summary", batch.summary)
                    batch.typedConfirm?.let { put("typedConfirm", it) }
                    put("items", itemsJson)
                },
            )
        } catch (error: OperationException) {
            sendError(id, error.code, error.message ?: error.code)
        } catch (error: Exception) {
            sendError(id, "PLAN_FAILED", error.message ?: error.javaClass.simpleName)
        } finally {
            if (locked) state.mutationLock.unlock()
        }
    }

    private fun prunePlans() {
        val now = clock()
        val iterator = state.plans.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (entry.value.expiresAtMs < now || entry.value.used.get()) {
                iterator.remove()
            }
        }
        if (state.plans.size >= MAX_PLANS) {
            val oldest = state.plans.values.sortedBy { it.createdAtMs }.take(state.plans.size - MAX_PLANS + 1)
            for (plan in oldest) state.plans.remove(plan.planId)
        }
    }

    private fun handleApply(
        id: String,
        planId: String,
        digest: String,
        confirmText: String?,
        transferId: String?,
    ) {
        val plan = state.plans[planId]
        val incoming = if (transferId != null) incomingTransfers[transferId] else null
        var locked = false
        try {
            if (!state.isActive()) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            if (plan == null) {
                sendError(id, "PLAN_UNKNOWN", "Plan does not exist. Create a new plan.")
                return
            }
            if (!state.isActive()) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            if (!BridgeAuth.constantTimeEquals(plan.digest, digest)) {
                state.plans.remove(planId)
                sendStaleAudit(plan, "Digest mismatch.")
                sendError(id, "DIGEST_MISMATCH", "Plan digest does not match.")
                return
            }
            if (plan.expiresAtMs < clock()) {
                state.plans.remove(planId)
                sendError(id, "PLAN_EXPIRED", "Plan expired. Create a new plan.")
                return
            }
            if (plan.typedConfirm != null && confirmText != plan.typedConfirm) {
                sendError(id, "TYPED_CONFIRM_REQUIRED", "Type the exact confirmation text to continue.")
                return
            }
            val needsOutboundStream = plan.ops.any { it.op == "backup.create" }
            val needsInboundStream = plan.ops.any { it.op == "restore.apply" }
            if (needsOutboundStream && (transferId == null || !BridgeFraming.isValidTransferId(transferId))) {
                sendError(id, "BAD_REQUEST", "Backup requires a valid transferId.")
                return
            }
            if (needsInboundStream && (transferId == null || incoming == null)) {
                sendError(id, "MISSING_ARCHIVE", "Restore archive stream was not announced.")
                return
            }
            try {
                locked = state.mutationLock.tryLock(10, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                locked = false
            }
            if (!locked) {
                sendError(id, "BUSY", "Another privileged operation is still running.")
                return
            }
            if (!state.isActive()) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            // C17: mark the plan used before any execution starts.
            if (!plan.used.compareAndSet(false, true)) {
                sendError(id, "PLAN_USED", "Plan was already used.")
                return
            }
            // TOCTOU re-check of every stored before-state under the mutation lock.
            for (item in plan.ops) {
                if (!state.isActive()) {
                    sendError(id, "KILLED", "Kill switch active.")
                    return
                }
                val live = try {
                    registry.readLiveBefore(item)
                } catch (error: OperationException) {
                    state.plans.remove(planId)
                    sendStaleAudit(plan, "Live state unreadable: ${error.code}")
                    sendError(id, "STALE_STATE", "Live state changed since the plan was created. Create a new plan.")
                    return
                } catch (error: Exception) {
                    state.plans.remove(planId)
                    sendStaleAudit(plan, "Live state unreadable.")
                    sendError(id, "STALE_STATE", "Live state changed since the plan was created. Create a new plan.")
                    return
                }
                val storedComparable = registry.comparableBefore(item.op, item.before)
                val liveComparable = registry.comparableBefore(item.op, live)
                if (storedComparable != liveComparable) {
                    state.plans.remove(planId)
                    sendStaleAudit(plan, "Before-state mismatch for ${item.op}.")
                    sendError(id, "STALE_STATE", "State changed since the plan was created. Review and plan again.")
                    return
                }
            }
            val streamOffset = AtomicLong(0L)
            val streamTransferId = transferId ?: BridgeAuth.newTransferId()
            val transfer = TransferContext(
                transferId = streamTransferId,
                incoming = if (needsInboundStream) incoming else null,
                onStreamChunk = { chunk ->
                    val offset = streamOffset.getAndAdd(chunk.size.toLong())
                    writeBinary(streamTransferId, offset, chunk)
                },
            )
            val itemResults = ArrayList<JsonValue.Obj>()
            var anyOk = false
            var allOk = true
            for (item in plan.ops) {
                if (!state.isActive()) {
                    allOk = false
                    break
                }
                val journalId = "j-" + BridgeAuth.hex(BridgeAuth.randomBytes(8))
                val journalEntry = JournalEntry(
                    id = journalId,
                    createdAtMs = clock(),
                    sessionId = state.sessionId,
                    backend = state.backendLabel,
                    feature = item.journalFeature,
                    op = item.op,
                    target = item.target,
                    before = item.before,
                    after = item.after,
                    state = JournalState.PENDING,
                )
                val intentAudit = AuditDraft(
                    session = state.sessionId,
                    actor = AuditActor("org.clopsie.app", state.allowUid, state.actorPid),
                    backend = state.backendLabel,
                    brokerUid = state.backendUid,
                    op = item.op,
                    phase = "intent",
                    planId = planId,
                    journalId = journalId,
                    target = item.target,
                    before = item.before,
                    after = item.after,
                    consent = AuditConsent(item.consentTier, true),
                    result = "pending",
                )
                val intentOk = sendIntentAndWait(journalEntry, intentAudit)
                if (!intentOk) {
                    val failed = buildJson {
                        put("op", item.op)
                        put("target", item.target)
                        put("ok", false)
                        put("errorCode", "AUDIT_FAILED")
                        put("message", "Journal/audit write was not acknowledged; nothing was executed.")
                        put("before", item.before)
                    }
                    itemResults.add(failed)
                    allOk = false
                    break
                }
                val result = registry.executePlanItem(
                    plan = plan,
                    item = item,
                    planId = planId,
                    journalId = journalId,
                    transfer = transfer,
                    emitAudit = { draft ->
                        if (!sendAuditEvent(draft, 3000)) {
                            throw OperationException("AUDIT_FAILED", "Audit write was not acknowledged.")
                        }
                    },
                )
                if (result.ok) anyOk = true else allOk = false
                val resultAudit = AuditDraft(
                    session = state.sessionId,
                    actor = AuditActor("org.clopsie.app", state.allowUid, state.actorPid),
                    backend = state.backendLabel,
                    brokerUid = state.backendUid,
                    op = item.op,
                    phase = "result",
                    planId = planId,
                    journalId = journalId,
                    target = item.target,
                    before = item.before,
                    after = result.after,
                    consent = AuditConsent(item.consentTier, true),
                    result = if (result.ok) "ok" else "error",
                    errorCode = result.errorCode,
                    message = result.message,
                    durationMs = result.durationMs,
                    extra = result.auditExtra,
                )
                sendResultEvent(
                    planId = planId,
                    journalId = journalId,
                    ok = result.ok,
                    after = result.after,
                    journalExtra = result.journalExtra,
                    errorMessage = if (result.ok) null else "${result.errorCode ?: "FAILED"}: ${result.message ?: "Operation failed"}"
                        .take(400),
                    audit = resultAudit,
                )
                val itemJson = buildJson {
                    put("op", result.op)
                    put("target", result.target)
                    put("ok", result.ok)
                    put("before", result.before)
                    result.after?.let { put("after", it) }
                    result.errorCode?.let { put("errorCode", it) }
                    result.message?.let { put("message", it) }
                    put("durationMs", result.durationMs)
                    put("journalId", journalId)
                    result.journalExtra?.let { put("journalExtra", it) }
                }
                itemResults.add(itemJson)
                if (!result.ok) break
            }
            if (!state.isActive() && !allOk) {
                sendError(id, "KILLED", "Kill switch active.")
                return
            }
            val status = when {
                allOk && itemResults.size == plan.ops.size -> "ok"
                anyOk -> "partial"
                else -> "failed"
            }
            sendResponse(
                id,
                buildJson {
                    put("status", status)
                    put("items", jsonArr(itemResults))
                },
            )
        } catch (error: OperationException) {
            sendError(id, error.code, error.message ?: error.code)
        } catch (error: Exception) {
            sendError(id, "APPLY_FAILED", error.message ?: error.javaClass.simpleName)
        } finally {
            if (locked) state.mutationLock.unlock()
            if (transferId != null && plan != null && plan.ops.any { it.op == "restore.apply" }) {
                val receiver = incomingTransfers.remove(transferId) ?: incoming
                receiver?.stagingDir?.let { dir ->
                    try {
                        if (dir.exists()) dir.deleteRecursively()
                    } catch (_: Exception) {
                        // best effort
                    }
                }
            }
        }
    }

    private fun sendStaleAudit(plan: StoredPlan, reason: String) {
        val draft = AuditDraft(
            session = state.sessionId,
            actor = AuditActor("org.clopsie.app", state.allowUid, state.actorPid),
            backend = state.backendLabel,
            brokerUid = state.backendUid,
            op = "stale_plan",
            phase = "plan",
            planId = plan.planId,
            target = plan.ops.firstOrNull()?.target,
            result = "stale",
            errorCode = "STALE_STATE",
            message = reason,
            extra = buildJson {
                put("ops", jsonArr(plan.ops.map { jsonString(it.op) }))
            },
        )
        sendAuditEvent(draft, 2000)
    }

    private fun beginShutdown(reason: String, canAudit: Boolean) {
        if (!state.shutdownStarted.compareAndSet(false, true)) return
        // C3: lock-free flag first, then kill tracked children immediately.
        state.markKilled()
        val revokedPlans = state.revokePlans()
        state.killTrackedChildren(hard = false)
        thread(name = "clopsie-broker-hardkill", isDaemon = true) {
            try {
                Thread.sleep(2000)
            } catch (_: InterruptedException) {
                // proceed to hard kill
            }
            state.killTrackedChildren(hard = true)
        }
        thread(name = "clopsie-broker-shutdown", isDaemon = true) {
            finishShutdown(reason, canAudit, revokedPlans)
        }
    }

    private fun finishShutdown(reason: String, canAudit: Boolean, revokedPlans: Int) {
        var locked = false
        try {
            locked = try {
                state.mutationLock.tryLock(2, TimeUnit.SECONDS)
            } catch (_: InterruptedException) {
                false
            }
            if (locked && canAudit && transportOpen.get()) {
                val draft = AuditDraft(
                    session = state.sessionId,
                    actor = AuditActor("org.clopsie.app", state.allowUid, state.actorPid),
                    backend = state.backendLabel,
                    brokerUid = state.backendUid,
                    op = "kill_switch",
                    phase = "killed",
                    result = "ok",
                    extra = buildJson {
                        put("reason", reason)
                        put("revokedPlans", revokedPlans)
                        put("killedProcesses", state.trackedChildren().size)
                    },
                )
                sendAuditEvent(draft, 1000)
            }
        } finally {
            if (locked) {
                try {
                    state.mutationLock.unlock()
                } catch (_: Exception) {
                    // ignore
                }
            }
            state.close()
            state.shutdownDone.countDown()
            closeTransport()
        }
    }

    private fun answerKilled(request: JsonValue.Obj) {
        val id = request.optString("id")
        if (id != null && isValidId(id)) sendError(id, "KILLED", "Kill switch active.")
    }

    // ------------------------------------------------------------------
    // Framing helpers
    // ------------------------------------------------------------------

    private fun writeJson(obj: JsonValue.Obj) {
        if (!transportOpen.get()) throw BridgeProtocolException("transport closed")
        try {
            synchronized(writeLock) {
                BridgeFraming.writeJson(transport.output, obj)
            }
        } catch (error: Exception) {
            transportOpen.set(false)
            throw error
        }
    }

    private fun writeBinary(transferId: String, offset: Long, data: ByteArray) {
        if (!transportOpen.get()) throw BridgeProtocolException("transport closed")
        try {
            synchronized(writeLock) {
                BridgeFraming.writeBinaryChunk(transport.output, transferId, offset, data)
            }
        } catch (error: Exception) {
            transportOpen.set(false)
            throw error
        }
    }

    private fun sendResponse(id: String, data: JsonValue.Obj) {
        try {
            writeJson(
                buildJson {
                    put("type", "response")
                    put("id", id)
                    put("ok", true)
                    put("data", data)
                },
            )
        } catch (_: Exception) {
            // connection lost; reader loop handles shutdown
        }
    }

    private fun sendError(id: String, code: String, message: String) {
        try {
            writeJson(
                buildJson {
                    put("type", "response")
                    put("id", id)
                    put("ok", false)
                    put("error", buildJson {
                        put("code", code)
                        put("message", message.take(400))
                    })
                },
            )
        } catch (_: Exception) {
            // connection lost
        }
    }

    private fun sendRequestAndWait(
        prefix: String,
        payloadBuilder: (String) -> JsonValue.Obj,
        timeoutMs: Long,
    ): JsonValue.Obj? {
        if (!transportOpen.get()) return null
        val requestId = "$prefix-" + BridgeAuth.hex(BridgeAuth.randomBytes(8))
        val future = CompletableFuture<JsonValue.Obj>()
        pendingAcks[requestId] = future
        return try {
            writeJson(payloadBuilder(requestId))
            future.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: TimeoutException) {
            null
        } catch (_: Exception) {
            null
        } finally {
            pendingAcks.remove(requestId)
        }
    }

    private fun sendIntentAndWait(journal: JournalEntry, audit: AuditDraft): Boolean {
        val ack = sendRequestAndWait(
            prefix = "i",
            payloadBuilder = { requestId ->
                buildJson {
                    put("type", "intent")
                    put("id", requestId)
                    put("journal", journal.toJson())
                    put("audit", audit.toJson())
                }
            },
            timeoutMs = 5000,
        ) ?: return false
        return (ack.fields["ok"] as? JsonValue.Bool)?.value == true
    }

    private fun sendAuditEvent(draft: AuditDraft, timeoutMs: Long): Boolean {
        val ack = sendRequestAndWait(
            prefix = "a",
            payloadBuilder = { requestId ->
                buildJson {
                    put("type", "audit")
                    put("id", requestId)
                    put("entry", draft.toJson())
                }
            },
            timeoutMs = timeoutMs,
        ) ?: return false
        return (ack.fields["ok"] as? JsonValue.Bool)?.value == true
    }

    private fun sendResultEvent(
        planId: String,
        journalId: String,
        ok: Boolean,
        after: JsonValue?,
        journalExtra: JsonValue?,
        errorMessage: String?,
        audit: AuditDraft,
    ) {
        try {
            writeJson(
                buildJson {
                    put("type", "result")
                    put("planId", planId)
                    put("journalId", journalId)
                    put("journalState", if (ok) "applied" else "failed")
                    after?.let { put("after", it) }
                    journalExtra?.let { put("journalExtra", it) }
                    errorMessage?.let { put("journalError", it) }
                    put("audit", audit.toJson())
                },
            )
        } catch (_: Exception) {
            // connection lost; client reconciles pending journal on restart
        }
    }

    private fun closeTransport() {
        if (transportOpen.compareAndSet(true, false)) {
            try {
                transport.close()
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun isValidId(id: String): Boolean = planIdRegex.matches(id)

    private fun shortId(): String = BridgeAuth.hex(BridgeAuth.randomBytes(8))

    companion object {
        const val PLAN_TTL_MS = 120_000L
        const val MAX_PLANS = 64
    }
}
