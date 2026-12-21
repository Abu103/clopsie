package org.clopsie.app.bridge.broker

import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.clopsie.app.bridge.BridgeCapabilities
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.concurrentSnapshot
import org.clopsie.app.bridge.commands.OpSpec

enum class CaptureMode { HEAD, TAIL }

data class ExecResult(
    val exitCode: Int?,
    val stdout: ByteArray = ByteArray(0),
    val stderr: String = "",
    val timedOut: Boolean = false,
    val truncated: Boolean = false,
    val killed: Boolean = false,
) {
    val isSuccess: Boolean get() = exitCode == 0 && !timedOut && !killed
    fun stdoutText(): String = String(stdout, Charsets.UTF_8)
}

interface CommandExecutor {
    fun execute(
        argv: List<String>,
        timeoutMs: Long,
        outputCapBytes: Int = 2 * 1024 * 1024,
        captureMode: CaptureMode = CaptureMode.HEAD,
        streamStdout: ((ByteArray) -> Unit)? = null,
    ): ExecResult

    /** Sleeps for [ms], returning false early when the kill switch fired. */
    fun sleep(ms: Long): Boolean

    fun isKilled(): Boolean

    fun trackedProcessIds(): Set<Int>

    fun signalOwnedProcess(pid: Int, hard: Boolean): Boolean

    fun killTrackedChildren(hard: Boolean)
}

interface BridgeTransport {
    val transportName: String
    val peerUid: Int?
    val peerPid: Int?
    val input: InputStream
    val output: OutputStream
    fun setReadTimeout(ms: Int) {}
    fun close()
}

enum class BrokerLifecycle { ACTIVE, KILLED, CLOSED }

class TrackedChild(
    val id: Long,
    val pid: Int?,
    val label: String,
    private val onKill: (hard: Boolean) -> Unit,
) {
    private val killed = AtomicBoolean(false)

    fun kill(hard: Boolean) {
        if (hard) killed.set(true)
        try {
            onKill(hard)
        } catch (_: Exception) {
            // Best effort; kernel may already have reaped the child.
        }
    }
}

class BrokerState(
    val sessionId: String,
    val allowUid: Int,
    val capabilities: BridgeCapabilities,
    val backendUid: Int,
    val backendGid: Int,
    val backendLabel: String,
) {
    val killed = AtomicBoolean(false)
    val lifecycle = AtomicReference(BrokerLifecycle.ACTIVE)
    val shutdownStarted = AtomicBoolean(false)
    @Volatile
    var actorPid: Int = 0
    @Volatile
    var rejectedConnections: Int = 0
    val mutationLock = java.util.concurrent.locks.ReentrantLock()
    val plans = java.util.concurrent.ConcurrentHashMap<String, StoredPlan>()
    val shutdownDone = CountDownLatch(1)
    private val children = java.util.concurrent.ConcurrentHashMap<Long, TrackedChild>()
    private val childSeq = java.util.concurrent.atomic.AtomicLong(0)

    fun markKilled() {
        killed.set(true)
        lifecycle.set(BrokerLifecycle.KILLED)
    }

    fun isActive(): Boolean = lifecycle.get() == BrokerLifecycle.ACTIVE && !killed.get()

    fun trackChild(pid: Int?, label: String, onKill: (hard: Boolean) -> Unit): TrackedChild {
        val child = TrackedChild(childSeq.incrementAndGet(), pid, label, onKill)
        children[child.id] = child
        return child
    }

    fun untrackChild(child: TrackedChild) {
        children.remove(child.id)
    }

    fun trackedChildren(): List<TrackedChild> = children.values.concurrentSnapshot()

    fun killTrackedChildren(hard: Boolean) {
        for (child in children.values) {
            child.kill(hard)
        }
    }

    fun revokePlans(): Int {
        val count = plans.size
        plans.clear()
        return count
    }

    fun close() {
        lifecycle.set(BrokerLifecycle.CLOSED)
    }

    fun awaitShutdown(timeoutMs: Long): Boolean = shutdownDone.await(timeoutMs, TimeUnit.MILLISECONDS)
}

data class PlannedOp(
    val op: String,
    val spec: OpSpec,
    val params: JsonValue.Obj,
    val target: JsonValue.Obj,
    val before: JsonValue.Obj,
    val after: JsonValue.Obj,
    val summary: String,
    val consentTier: String,
    val journalFeature: String,
    val requiresTypedConfirm: String? = null,
    val planMeta: JsonValue.Obj? = null,
)

data class StoredPlan(
    val planId: String,
    val digest: String,
    val expiresAtMs: Long,
    val ops: List<PlannedOp>,
    val beforeList: JsonValue.Obj,
    val summary: String,
    val typedConfirm: String?,
    val used: AtomicBoolean = AtomicBoolean(false),
    val createdAtMs: Long,
)

data class ItemResult(
    val op: String,
    val target: JsonValue.Obj,
    val ok: Boolean,
    val before: JsonValue.Obj,
    val after: JsonValue.Obj? = null,
    val errorCode: String? = null,
    val message: String? = null,
    val durationMs: Long = 0L,
    val auditExtra: JsonValue.Obj? = null,
    val journalExtra: JsonValue.Obj? = null,
)

class IncomingTransfer(
    val transferId: String,
    val stagingDir: java.io.File,
    val archiveFile: java.io.File,
    val expectedSize: Long,
    val expectedSha256: String,
) {
    private val lock = Any()
    private var output: java.io.FileOutputStream? = null
    private var received = 0L
    private var failed: String? = null
    private val done = CountDownLatch(1)

    init {
        if (!stagingDir.isDirectory) {
            throw java.io.IOException("Could not create the restore staging directory.")
        }
        archiveFile.parentFile?.mkdirs()
        restrictOwnerOnly(stagingDir, directory = true)
        if (archiveFile.exists()) restrictOwnerOnly(archiveFile, directory = false)
    }

    /**
     * Applies owner-only permissions and fails closed: a staging path that is
     * still reachable by group/other after chmod aborts the transfer instead of
     * being written to.
     */
    private fun restrictOwnerOnly(file: java.io.File, directory: Boolean) {
        val restricted = try {
            file.setReadable(false, false)
            file.setWritable(false, false)
            file.setExecutable(false, false)
            file.setReadable(true, true)
            file.setWritable(true, true)
            if (directory) file.setExecutable(true, true)
            true
        } catch (_: Exception) {
            false
        }
        val mode = try {
            android.system.Os.lstat(file.path).st_mode
        } catch (_: Exception) {
            -1
        }
        if (!restricted || mode < 0 || !ownerOnlyMode(mode, directory)) {
            throw java.io.IOException("Could not restrict ${file.name} to owner-only access.")
        }
    }

    fun onChunk(offset: Long, data: ByteArray) {
        synchronized(lock) {
            if (failed != null) return
            try {
                if (offset != received) {
                    failed = "BAD_STREAM_OFFSET"
                    done.countDown()
                    return
                }
                if (received + data.size > expectedSize) {
                    failed = "STREAM_TOO_LARGE"
                    done.countDown()
                    return
                }
                val out = output ?: java.io.FileOutputStream(archiveFile).also { stream ->
                    output = stream
                    restrictOwnerOnly(archiveFile, directory = false)
                }
                out.write(data)
                received += data.size
                if (received == expectedSize) {
                    out.flush()
                    out.fd.sync()
                    out.close()
                    output = null
                    done.countDown()
                }
            } catch (error: Exception) {
                failed = "STREAM_WRITE_FAILED"
                done.countDown()
            }
        }
    }

    fun abort(code: String = "CANCELLED") {
        synchronized(lock) {
            if (failed == null) failed = code
            try {
                output?.close()
            } catch (_: Exception) {
                // ignore
            }
            output = null
            done.countDown()
        }
    }

    fun isComplete(): Boolean = synchronized(lock) { received == expectedSize && failed == null }

    fun failure(): String? = synchronized(lock) { failed }

    fun receivedBytes(): Long = synchronized(lock) { received }

    fun await(timeoutMs: Long, isKilled: () -> Boolean): Boolean {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (done.await(50, TimeUnit.MILLISECONDS)) return failure() == null && isComplete()
            if (isKilled()) {
                abort("KILLED")
                return false
            }
        }
        abort("STREAM_TIMEOUT")
        return false
    }

    companion object {
        /**
         * True when a `st_mode` grants nothing to group/other and the owner can
         * read and write (and traverse a directory). Owner execute is kept.
         */
        internal fun ownerOnlyMode(mode: Int, directory: Boolean): Boolean {
            val permissions = mode and 0x1FF
            if (permissions and 0x3F != 0) return false
            if (permissions and 0x180 != 0x180) return false
            return !directory || permissions and 0x40 != 0
        }
    }
}

data class TransferContext(
    val transferId: String,
    val incoming: IncomingTransfer?,
    val onStreamChunk: (ByteArray) -> Unit,
)
