package org.clopsie.app.bridge

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.obj
import org.clopsie.app.core.optBoolean
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optObject
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireString

class BridgeException(val code: String, message: String) : Exception(message)

data class ReadyInfo(
    val protocol: Int,
    val sessionId: String,
    val uid: Int,
    val gid: Int,
    val backend: String,
    val transport: String,
    val capabilities: BridgeCapabilities,
    val peerPid: Int,
    val rejectedConnections: Int,
)

interface BridgeClientCallbacks {
    fun onIntent(journal: JournalEntry, audit: AuditDraft): Boolean
    fun onResult(
        planId: String,
        journalId: String,
        journalState: String,
        after: JsonValue?,
        journalExtra: JsonValue?,
        journalError: String?,
        audit: AuditDraft,
    )
    fun onAudit(draft: AuditDraft): Boolean
    fun onClosed(unexpected: Boolean)
}

class BridgeClient(
    private val input: InputStream,
    private val output: OutputStream,
    private val callbacks: BridgeClientCallbacks,
) {
    private val writeLock = Any()
    private val pending = ConcurrentHashMap<String, CompletableFuture<JsonValue.Obj>>()
    private val sinks = ConcurrentHashMap<String, (Long, ByteArray) -> Unit>()
    private val closed = AtomicBoolean(false)
    private val closedCallbackFired = AtomicBoolean(false)
    private val expectedClose = AtomicBoolean(false)
    private var readerThread: Thread? = null

    fun handshake(secret: ByteArray): ReadyInfo {
        val hello = readJsonFrame(BridgeFraming.MAX_JSON_FRAME)
            ?: throw BridgeException("HANDSHAKE_FAILED", "Broker closed during handshake.")
        if (hello.optString("type") != "hello") throw BridgeException("HANDSHAKE_FAILED", "Expected hello.")
        val protocol = hello.optLong("protocol")?.toInt() ?: 0
        if (protocol != BridgeAuth.PROTOCOL_VERSION) {
            throw BridgeException("PROTOCOL_MISMATCH", "Unsupported bridge protocol $protocol.")
        }
        val sessionId = hello.optString("sessionId") ?: throw BridgeException("HANDSHAKE_FAILED", "Missing session id.")
        val nonceB = hello.optString("nonceB") ?: throw BridgeException("HANDSHAKE_FAILED", "Missing broker nonce.")
        val nonceC = BridgeAuth.newNonce()
        val macC = BridgeAuth.clientMac(secret, sessionId, nonceB, nonceC)
        writeJson(
            buildJson {
                put("type", "auth")
                put("nonceC", nonceC)
                put("macC", macC)
            },
        )
        val authOk = readJsonFrame(BridgeFraming.MAX_JSON_FRAME)
            ?: throw BridgeException("HANDSHAKE_FAILED", "Broker closed during authentication.")
        if (authOk.optString("type") != "auth.ok") throw BridgeException("HANDSHAKE_FAILED", "Authentication rejected.")
        val macB = authOk.optString("macB") ?: throw BridgeException("HANDSHAKE_FAILED", "Missing broker MAC.")
        if (!BridgeAuth.verifyBrokerMac(secret, sessionId, nonceB, nonceC, macB)) {
            throw BridgeException("BROKER_AUTH_FAILED", "Broker identity could not be verified.")
        }
        val ready = readJsonFrame(BridgeFraming.MAX_JSON_FRAME)
            ?: throw BridgeException("HANDSHAKE_FAILED", "Broker closed before ready.")
        if (ready.optString("type") != "ready") throw BridgeException("HANDSHAKE_FAILED", "Expected ready.")
        if (ready.optLong("protocol")?.toInt() != BridgeAuth.PROTOCOL_VERSION) {
            throw BridgeException("PROTOCOL_MISMATCH", "Broker ready protocol mismatch.")
        }
        val readySession = ready.optString("sessionId")
        if (readySession != sessionId) throw BridgeException("HANDSHAKE_FAILED", "Session id mismatch.")
        val capsObj = ready.optObject("capabilities") ?: JsonValue.Obj(emptyMap())
        return ReadyInfo(
            protocol = protocol,
            sessionId = sessionId,
            uid = ready.optLong("uid")?.toInt() ?: -1,
            gid = ready.optLong("gid")?.toInt() ?: -1,
            backend = ready.optString("backend") ?: "unknown",
            transport = ready.optString("transport") ?: "socket",
            capabilities = BridgeCapabilities.fromJson(capsObj),
            peerPid = ready.optLong("peerPid")?.toInt() ?: 0,
            rejectedConnections = ready.optLong("rejectedConnections")?.toInt() ?: 0,
        )
    }

    fun startReader() {
        if (readerThread != null) return
        readerThread = thread(name = "clopsie-bridge-client-reader", isDaemon = true) {
            readerLoop()
        }
    }

    fun registerSink(transferId: String, sink: (Long, ByteArray) -> Unit) {
        sinks[transferId] = sink
    }

    fun unregisterSink(transferId: String) {
        sinks.remove(transferId)
    }

    fun read(op: String, params: JsonValue.Obj, timeoutMs: Long = 30_000): JsonValue.Obj {
        return request(
            builder = { id ->
                buildJson {
                    put("type", "request")
                    put("id", id)
                    put("op", op)
                    put("params", params)
                }
            },
            timeoutMs = timeoutMs,
        )
    }

    fun readStream(op: String, params: JsonValue.Obj, timeoutMs: Long = 90_000): Pair<JsonValue.Obj, ByteArray> {
        val transferId = BridgeAuth.newTransferId()
        val out = ByteArrayOutputStream()
        var expectedOffset = 0L
        var streamError: String? = null
        val streamLock = Any()
        registerSink(transferId) { offset, data ->
            synchronized(streamLock) {
                if (streamError == null) {
                    if (offset != expectedOffset) throw BridgeProtocolException("stream offset mismatch")
                    if (out.size().toLong() + data.size > MAX_STREAM_BYTES) {
                        // Keep consuming frames so the operation's own response
                        // can still resolve the request, but never grow past the cap.
                        streamError = "stream exceeded $MAX_STREAM_BYTES bytes"
                    } else {
                        out.write(data)
                        expectedOffset += data.size
                    }
                }
            }
        }
        try {
            val data = request(
                builder = { id ->
                    buildJson {
                        put("type", "request")
                        put("id", id)
                        put("op", op)
                        put("params", params)
                        put("transferId", transferId)
                    }
                },
                timeoutMs = timeoutMs,
            )
            synchronized(streamLock) {
                streamError?.let { throw BridgeException("STREAM_TOO_LARGE", it) }
            }
            return data to out.toByteArray()
        } finally {
            unregisterSink(transferId)
        }
    }

    fun plan(ops: JsonValue.Arr, timeoutMs: Long = 30_000): JsonValue.Obj {
        return request(
            builder = { id ->
                buildJson {
                    put("type", "plan")
                    put("id", id)
                    put("ops", ops)
                }
            },
            timeoutMs = timeoutMs,
        )
    }

    fun apply(
        planId: String,
        digest: String,
        confirmText: String?,
        transferId: String?,
        uploadFile: File?,
        timeoutMs: Long = 600_000,
    ): JsonValue.Obj {
        val id = "q-" + BridgeAuth.hex(BridgeAuth.randomBytes(8))
        val future = CompletableFuture<JsonValue.Obj>()
        pending[id] = future
        try {
            writeJson(
                buildJson {
                    put("type", "apply")
                    put("id", id)
                    put("planId", planId)
                    put("digest", digest)
                    confirmText?.let { put("confirmText", it) }
                    transferId?.let { put("transferId", it) }
                },
            )
            if (uploadFile != null) {
                if (transferId == null) throw BridgeException("BAD_REQUEST", "Upload requires a transfer id.")
                var offset = 0L
                val buffer = ByteArray(256 * 1024)
                try {
                    uploadFile.inputStream().use { stream ->
                        while (true) {
                            if (future.isDone) break
                            val read = stream.read(buffer)
                            if (read < 0) break
                            if (read > 0) {
                                val chunk = buffer.copyOf(read)
                                writeBinary(transferId, offset, chunk)
                                offset += read
                            }
                        }
                    }
                } catch (error: Exception) {
                    val completed = future.getNow(null)
                    if (completed != null) return parseResponse(completed)
                    throw BridgeException("UPLOAD_FAILED", error.message ?: "Archive upload failed.")
                }
            }
            val response = try {
                future.get(timeoutMs, TimeUnit.MILLISECONDS)
            } catch (error: ExecutionException) {
                val cause = error.cause
                if (cause is BridgeException) throw cause
                throw BridgeException("APPLY_FAILED", cause?.message ?: "Apply failed.")
            } catch (_: TimeoutException) {
                throw BridgeException("TIMEOUT", "Timed out waiting for the broker.")
            }
            return parseResponse(response)
        } finally {
            pending.remove(id)
        }
    }

    fun shutdown(reason: String): Boolean {
        return try {
            writeJson(
                buildJson {
                    put("type", "shutdown")
                    put("reason", reason)
                },
            )
            true
        } catch (_: Exception) {
            false
        }
    }

    fun close(expected: Boolean = true) {
        if (expected) expectedClose.set(true)
        if (!closed.compareAndSet(false, true)) return
        try {
            output.close()
        } catch (_: Exception) {
            // ignore
        }
        try {
            input.close()
        } catch (_: Exception) {
            // ignore
        }
        try {
            readerThread?.interrupt()
        } catch (_: Exception) {
            // ignore
        }
        failPending()
        fireClosed()
    }

    fun isClosed(): Boolean = closed.get()

    private fun request(builder: (String) -> JsonValue.Obj, timeoutMs: Long): JsonValue.Obj {
        if (closed.get()) throw BridgeException("CLOSED", "Bridge connection is closed.")
        val id = "q-" + BridgeAuth.hex(BridgeAuth.randomBytes(8))
        val future = CompletableFuture<JsonValue.Obj>()
        pending[id] = future
        try {
            writeJson(builder(id))
            val response = try {
                future.get(timeoutMs, TimeUnit.MILLISECONDS)
            } catch (error: ExecutionException) {
                val cause = error.cause
                if (cause is BridgeException) throw cause
                throw BridgeException("REQUEST_FAILED", cause?.message ?: "Request failed.")
            } catch (_: TimeoutException) {
                throw BridgeException("TIMEOUT", "Timed out waiting for the broker.")
            }
            return parseResponse(response)
        } finally {
            pending.remove(id)
        }
    }

    private fun parseResponse(response: JsonValue.Obj): JsonValue.Obj {
        val ok = response.optBoolean("ok") ?: false
        if (ok) {
            return response.optObject("data") ?: JsonValue.Obj(emptyMap())
        }
        val error = response.optObject("error")
        val code = error?.optString("code") ?: "ERROR"
        val message = error?.optString("message") ?: "Bridge request failed."
        throw BridgeException(code, message)
    }

    private fun readerLoop() {
        try {
            while (!closed.get()) {
                val frame = BridgeFraming.readFrame(input, BridgeFraming.MAX_JSON_FRAME, BridgeFraming.MAX_BINARY_FRAME)
                    ?: break
                if (frame.kind == BridgeFraming.KIND_BINARY) {
                    val chunk = BridgeFraming.decodeBinaryChunk(frame)
                    val sink = sinks[chunk.transferId]
                    if (sink == null) {
                        // Late chunk for a transfer that already ended (timeout,
                        // cancel, unregister). The operation's own error reports
                        // the failure; do not tear down the whole session.
                        continue
                    }
                    sink(chunk.offset, chunk.data)
                    continue
                }
                val obj = BridgeFraming.decodeJsonObject(frame.payload)
                when (val type = obj.optString("type")) {
                    "response" -> {
                        val id = obj.optString("id")
                        if (id != null) pending.remove(id)?.complete(obj)
                    }
                    "intent" -> handleIntent(obj)
                    "result" -> handleResult(obj)
                    "audit" -> handleAudit(obj)
                    else -> throw BridgeProtocolException("unknown broker message type $type")
                }
            }
        } catch (_: BridgeProtocolException) {
            // close below
        } catch (_: IOException) {
            // close below
        } catch (_: Exception) {
            // close below
        } finally {
            if (!closed.get()) {
                closed.set(true)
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
                failPending()
                fireClosed()
            }
        }
    }

    private fun handleIntent(obj: JsonValue.Obj) {
        val id = obj.optString("id") ?: return
        val ok = try {
            val journalObj = obj.optObject("journal") ?: throw BridgeProtocolException("missing journal")
            val auditObj = obj.optObject("audit") ?: throw BridgeProtocolException("missing audit")
            val journal = JournalEntry.fromJson(journalObj)
            val audit = AuditDraft.fromJson(auditObj)
            callbacks.onIntent(journal, audit)
        } catch (_: Exception) {
            false
        }
        replyAck("intent.ack", id, ok)
    }

    private fun handleResult(obj: JsonValue.Obj) {
        try {
            val auditObj = obj.optObject("audit") ?: return
            val audit = AuditDraft.fromJson(auditObj)
            callbacks.onResult(
                planId = obj.optString("planId") ?: "",
                journalId = obj.optString("journalId") ?: "",
                journalState = obj.optString("journalState") ?: "failed",
                after = obj.fields["after"],
                journalExtra = obj.fields["journalExtra"],
                journalError = obj.optString("journalError"),
                audit = audit,
            )
        } catch (_: Exception) {
            // Keep reading; journal pending entries are reconciled on next start.
        }
    }

    private fun handleAudit(obj: JsonValue.Obj) {
        val id = obj.optString("id") ?: return
        val ok = try {
            val entryObj = obj.optObject("entry") ?: throw BridgeProtocolException("missing audit entry")
            callbacks.onAudit(AuditDraft.fromJson(entryObj))
        } catch (_: Exception) {
            false
        }
        replyAck("audit.ack", id, ok)
    }

    private fun replyAck(type: String, id: String, ok: Boolean) {
        try {
            writeJson(
                buildJson {
                    put("type", type)
                    put("id", id)
                    put("ok", ok)
                },
            )
        } catch (_: Exception) {
            // connection closed
        }
    }

    private fun readJsonFrame(maxBytes: Int): JsonValue.Obj? {
        val frame = BridgeFraming.readFrame(input, maxBytes, BridgeFraming.MAX_BINARY_FRAME) ?: return null
        if (frame.kind != BridgeFraming.KIND_JSON) throw BridgeException("PROTOCOL_ERROR", "Expected JSON frame.")
        return BridgeFraming.decodeJsonObject(frame.payload)
    }

    private fun writeJson(obj: JsonValue.Obj) {
        if (closed.get()) throw BridgeException("CLOSED", "Bridge connection is closed.")
        try {
            synchronized(writeLock) {
                BridgeFraming.writeJson(output, obj)
            }
        } catch (error: Exception) {
            throw BridgeException("WRITE_FAILED", error.message ?: "Could not write to bridge.")
        }
    }

    private fun writeBinary(transferId: String, offset: Long, data: ByteArray) {
        if (closed.get()) throw BridgeException("CLOSED", "Bridge connection is closed.")
        try {
            synchronized(writeLock) {
                BridgeFraming.writeBinaryChunk(output, transferId, offset, data)
            }
        } catch (error: Exception) {
            throw BridgeException("WRITE_FAILED", error.message ?: "Could not write to bridge.")
        }
    }

    private fun failPending() {
        val error = BridgeException("CLOSED", "Bridge connection closed.")
        for (future in pending.values) {
            future.completeExceptionally(error)
        }
        pending.clear()
    }

    private fun fireClosed() {
        if (!closedCallbackFired.compareAndSet(false, true)) return
        try {
            callbacks.onClosed(!expectedClose.get())
        } catch (_: Exception) {
            // ignore
        }
    }

    companion object {
        /**
         * Per-operation cap for in-memory stream reassembly. The broker caps a
         * single streamed read at 4 MiB (logcat), so 8 MiB leaves headroom while
         * keeping a hostile broker from growing the buffer without limit.
         */
        const val MAX_STREAM_BYTES = 8L * 1024 * 1024
    }
}
