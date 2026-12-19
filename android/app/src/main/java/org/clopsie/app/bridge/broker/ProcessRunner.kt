package org.clopsie.app.bridge.broker

import android.system.Os
import android.system.OsConstants
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

private const val SETSID_PATH = "/system/bin/setsid"

/**
 * Runs closed-registry argv commands directly through ProcessBuilder. No shell
 * is involved. Children are launched in their own session/process group when
 * `/system/bin/setsid` is available and are tracked so the kill switch can
 * signal the process group and /proc descendants immediately.
 */
class ProcessRunner(
    private val state: BrokerState,
    private val setsidPath: String = SETSID_PATH,
    private val log: (String) -> Unit = { System.err.println(it) },
) : CommandExecutor {
    private val setsidAvailable: Boolean = File(setsidPath).let { it.isFile && it.canExecute() }

    override fun execute(
        argv: List<String>,
        timeoutMs: Long,
        outputCapBytes: Int,
        captureMode: CaptureMode,
        streamStdout: ((ByteArray) -> Unit)?,
    ): ExecResult {
        if (!argv.isNotEmpty()) return ExecResult(null, stderr = "Empty command.")
        if (state.killed.get()) return ExecResult(null, killed = true)
        val command = if (setsidAvailable) listOf(setsidPath) + argv else argv
        val process: Process = try {
            ProcessBuilder(command).start()
        } catch (error: Exception) {
            return ExecResult(null, stderr = "Could not start ${argv.first().substringAfterLast('/')}: ${error.message}")
        }
        val pid = pidOf(process)
        val child = state.trackChild(pid, argv.first()) { hard ->
            killTree(process, pid, hard)
        }
        if (state.killed.get()) {
            child.kill(hard = false)
        }
        val cap = outputCapBytes.coerceAtLeast(1024)
        val stdoutBuffer = BoundedBuffer(cap, captureMode)
        var streamError: String? = null
        val stdoutThread = thread(name = "clopsie-child-stdout", isDaemon = true) {
            try {
                process.inputStream.use { input ->
                    if (streamStdout != null) {
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read > 0) {
                                try {
                                    streamStdout(buffer.copyOf(read))
                                } catch (error: Exception) {
                                    streamError = error.message ?: "stream failed"
                                    state.killTrackedChildren(hard = true)
                                    break
                                }
                            }
                            if (state.killed.get()) break
                        }
                    } else {
                        val buffer = ByteArray(16 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (read > 0) stdoutBuffer.write(buffer, read)
                            if (state.killed.get()) break
                        }
                    }
                }
            } catch (_: Exception) {
                // stream closed when process ended or was killed
            }
        }
        val stderrBuffer = ByteArrayOutputStream()
        val stderrLimit = 64 * 1024
        val stderrThread = thread(name = "clopsie-child-stderr", isDaemon = true) {
            try {
                process.errorStream.use { input ->
                    val buffer = ByteArray(4096)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read > 0) {
                            val remaining = stderrLimit - stderrBuffer.size()
                            if (remaining > 0) stderrBuffer.write(buffer, 0, minOf(read, remaining))
                        }
                    }
                }
            } catch (_: Exception) {
                // ignore
            }
        }
        var timedOut = false
        val finished = try {
            process.waitFor(timeoutMs.coerceAtLeast(1L), TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            false
        }
        if (!finished) {
            timedOut = true
            child.kill(hard = true)
            try {
                process.waitFor(500, TimeUnit.MILLISECONDS)
            } catch (_: Exception) {
                // ignore
            }
        }
        val killed = state.killed.get()
        val exitCode = if (finished && !timedOut && !killed) {
            try {
                process.exitValue()
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        try {
            stdoutThread.join(1000)
        } catch (_: InterruptedException) {
            // ignore
        }
        try {
            stderrThread.join(1000)
        } catch (_: InterruptedException) {
            // ignore
        }
        state.untrackChild(child)
        if (streamError != null && exitCode == null && !killed && !timedOut) {
            try {
                process.destroyForcibly()
            } catch (_: Exception) {
                // ignore
            }
        }
        val stdout = if (streamStdout == null) stdoutBuffer.toByteArray() else ByteArray(0)
        val stderrText = String(stderrBuffer.toByteArray(), Charsets.UTF_8) +
            (streamError?.let { "stream error: $it" } ?: "")
        return ExecResult(
            exitCode = exitCode,
            stdout = stdout,
            stderr = stderrText,
            timedOut = timedOut,
            truncated = stdoutBuffer.truncated || (streamError != null),
            killed = killed,
        )
    }

    override fun sleep(ms: Long): Boolean {
        var remaining = ms.coerceAtLeast(0L)
        while (remaining > 0) {
            if (state.killed.get()) return false
            val step = minOf(remaining, 50L)
            try {
                Thread.sleep(step)
            } catch (_: InterruptedException) {
                return false
            }
            remaining -= step
        }
        return !state.killed.get()
    }

    override fun isKilled(): Boolean = state.killed.get()

    override fun trackedProcessIds(): Set<Int> =
        state.trackedChildren().mapNotNull { it.pid }.toSet()

    override fun signalOwnedProcess(pid: Int, hard: Boolean): Boolean {
        val child = state.trackedChildren().firstOrNull { it.pid == pid } ?: return false
        child.kill(hard)
        return true
    }

    override fun killTrackedChildren(hard: Boolean) {
        state.killTrackedChildren(hard)
    }

    private fun pidOf(process: Process): Int? = try {
        val method = Process::class.java.getMethod("pid")
        (method.invoke(process) as? Number)?.toInt()
    } catch (_: Exception) {
        null
    }

    private fun killTree(process: Process, pid: Int?, hard: Boolean) {
        val signal = if (hard) OsConstants.SIGKILL else OsConstants.SIGTERM
        if (pid != null && pid > 0) {
            val descendants = procDescendants(pid)
            if (setsidAvailable) {
                try {
                    Os.kill(-pid, signal)
                } catch (_: Exception) {
                    // fall through to per-PID kills
                }
            }
            for (descendant in descendants.asReversed()) {
                try {
                    Os.kill(descendant, signal)
                } catch (_: Exception) {
                    // already gone
                }
            }
            try {
                Os.kill(pid, signal)
            } catch (_: Exception) {
                // already gone
            }
        }
        try {
            if (hard) process.destroyForcibly() else process.destroy()
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun procDescendants(rootPid: Int): List<Int> {
        val direct = readTaskChildren(rootPid)
        if (direct.isNotEmpty()) {
            val map = HashMap<Int, List<Int>>()
            map[rootPid] = direct
            val queue = ArrayDeque(direct)
            while (queue.isNotEmpty()) {
                val pid = queue.removeFirst()
                val children = readTaskChildren(pid)
                if (children.isNotEmpty()) {
                    map[pid] = children
                    queue.addAll(children)
                }
            }
            return ProcessTree.descendants(rootPid, map)
        }
        // Fallback: scan /proc/*/stat for parent links.
        val statLines = ArrayList<String>()
        try {
            val proc = File("/proc")
            proc.listFiles()?.forEach { entry ->
                if (entry.name.all { it.isDigit() }) {
                    try {
                        val stat = File(entry, "stat")
                        if (stat.isFile) statLines.add(stat.readText())
                    } catch (_: Exception) {
                        // process disappeared
                    }
                }
            }
        } catch (_: Exception) {
            return emptyList()
        }
        val map = ProcessTree.buildParentMap(statLines)
        return ProcessTree.descendants(rootPid, map)
    }

    private fun readTaskChildren(pid: Int): List<Int> {
        val result = ArrayList<Int>()
        try {
            val tasks = File("/proc/$pid/task").listFiles() ?: return emptyList()
            for (task in tasks) {
                val childrenFile = File(task, "children")
                if (childrenFile.isFile) {
                    result.addAll(ProcessTree.parseChildrenFile(childrenFile.readText()))
                }
            }
        } catch (_: Exception) {
            return emptyList()
        }
        return result.distinct()
    }

    private class BoundedBuffer(private val cap: Int, private val mode: CaptureMode) {
        private val head = ByteArrayOutputStream()
        private val tail = ByteArray(cap)
        private var tailStart = 0
        private var tailSize = 0
        private var total = 0L
        var truncated: Boolean = false
            private set

        fun write(buffer: ByteArray, length: Int) {
            total += length
            if (mode == CaptureMode.HEAD) {
                val remaining = cap - head.size()
                if (remaining > 0) head.write(buffer, 0, minOf(length, remaining))
                if (total > cap) truncated = true
            } else {
                if (length >= cap) {
                    System.arraycopy(buffer, length - cap, tail, 0, cap)
                    tailStart = 0
                    tailSize = cap
                } else {
                    for (i in 0 until length) {
                        val index = (tailStart + tailSize) % cap
                        if (tailSize < cap) {
                            tail[index] = buffer[i]
                            tailSize++
                        } else {
                            tail[tailStart] = buffer[i]
                            tailStart = (tailStart + 1) % cap
                        }
                    }
                }
                if (total > cap) truncated = true
            }
        }

        fun toByteArray(): ByteArray {
            if (mode == CaptureMode.HEAD) return head.toByteArray()
            val out = ByteArray(tailSize)
            if (tailSize == 0) return out
            val size = if (tailSize == cap) cap else tailSize
            if (tailStart + size <= cap) {
                System.arraycopy(tail, tailStart, out, 0, size)
            } else {
                val first = cap - tailStart
                System.arraycopy(tail, tailStart, out, 0, first)
                System.arraycopy(tail, 0, out, first, size - first)
            }
            return out
        }
    }
}
