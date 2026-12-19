package org.clopsie.app.bridge.broker

import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.system.Os
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import java.util.ArrayDeque
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.system.exitProcess
import org.clopsie.app.bridge.BridgeAuth
import org.clopsie.app.bridge.BridgeFraming
import org.clopsie.app.bridge.CapabilityProbe
import org.clopsie.app.bridge.LaunchPayload
import org.clopsie.app.bridge.commands.CommandBuilders
import org.clopsie.app.bridge.commands.ContextParser
import org.clopsie.app.bridge.commands.PackageListParser
import org.clopsie.app.core.optString

/**
 * Privileged broker entry point launched by the su shim or Shizuku through
 * `app_process` with the installed Clopsie APK on CLASSPATH.
 *
 * The launch payload (socket name, one-time 32-byte secret, allowlisted UID,
 * user id, expiry) is read once from stdin and never appears in arguments,
 * environment, logs, or a config file (C1).
 */
object BrokerMain {
    private const val TAG = "clopsie-broker"
    private const val STARTUP_TIMEOUT_MS = 30_000L
    private const val MAX_ACCEPT_PER_SECOND = 4

    @JvmStatic
    fun main(args: Array<String>) {
        val code = try {
            run(args)
        } catch (error: Throwable) {
            System.err.println("$TAG: fatal: ${error.message ?: error.javaClass.simpleName}")
            99
        }
        if (code != 0) exitProcess(code)
    }

    fun run(args: Array<String>): Int {
        val stdin = BufferedInputStream(System.`in`)
        val payload = try {
            val line = LaunchPayload.readLine(stdin, LaunchPayload.MAX_PAYLOAD_LINE_BYTES)
            LaunchPayload.parse(line, System.currentTimeMillis())
        } catch (error: Exception) {
            log("launch payload rejected: ${error.message ?: error.javaClass.simpleName}")
            return 64
        }
        if (args.isNotEmpty() && args[0] != payload.socketName) {
            log("socket argument does not match launch payload")
            return 65
        }
        if (args.size > 1) {
            log("unexpected broker arguments")
            return 65
        }
        val euid = try {
            Os.geteuid()
        } catch (_: Throwable) {
            log("could not probe effective uid")
            return 66
        }
        val egid = try {
            Os.getegid()
        } catch (_: Throwable) {
            0
        }
        // C11: primary user only, and only root or shell identities are accepted.
        if (euid / 100000 != 0 || (euid != 0 && euid != 2000)) {
            log("unsupported broker identity uid=$euid")
            return 66
        }
        val installedUid = try {
            resolvePackageUid("org.clopsie.app")
        } catch (_: Exception) {
            null
        }
        if (installedUid == null || installedUid != payload.allowUid) {
            log("package UID resolution failed or did not match the launch allowlist")
            return 67
        }
        val backendLabel = if (euid == 0) "root" else "shell"
        val rootUid = euid == 0
        val mountNs = checkMountNamespace()
        var recoveryFailed: String? = null
        if (rootUid) {
            val stateFile = File("/data/local/tmp/clopsie-restore-state/STATE")
            if (stateFile.exists()) {
                val result = org.clopsie.app.bridge.broker.RestoreStateStore.recover(
                    stateFile = stateFile,
                    moveNoClobber = { source, target ->
                        try {
                            if (target.exists()) false
                            else {
                                target.parentFile?.mkdirs()
                                Files.move(source.toPath(), target.toPath())
                                true
                            }
                        } catch (_: Exception) {
                            false
                        }
                    },
                    verifyTarget = { state -> File(state.target).isDirectory },
                    deleteTree = { dir ->
                        try {
                            dir.deleteRecursively()
                        } catch (_: Exception) {
                            // best effort
                        }
                    },
                )
                log("restore STATE recovery: ${result.action}${result.message?.let { " ($it)" } ?: ""}")
                if (!result.ok) recoveryFailed = result.message ?: result.action
            }
        }
        val procStatus = try {
            File("/proc/self/status").readText()
        } catch (_: Exception) {
            ""
        }
        val capEff = CapabilityProbe.parseCapEff(procStatus)
        val probe = stagingProbe(rootUid)
        val defaultStateSupported = probeDefaultStateSupport()
        var caps = CapabilityProbe.evaluate(
            uid = euid,
            capEff = capEff,
            mountNamespaceShared = mountNs.first,
            tarSelinux = probe.first,
            stagingProbeOk = probe.second,
            defaultStateSupported = defaultStateSupported,
            mountNsDetail = mountNs.second,
        )
        if (recoveryFailed != null) {
            caps = caps.copy(
                backupRestoreAvailable = false,
                backupBlockReason = "Restore STATE recovery failed: $recoveryFailed",
            )
        }
        val state = BrokerState(
            sessionId = BridgeAuth.newSessionId(),
            allowUid = payload.allowUid,
            capabilities = caps,
            backendUid = euid,
            backendGid = egid,
            backendLabel = backendLabel,
        )
        val runner = ProcessRunner(state, log = { msg -> log(msg) })
        val registry = OperationRegistry(state, runner)
        val queue = LinkedBlockingQueue<BridgeTransport>()
        val rejected = AtomicInteger(0)
        val listener = try {
            LocalServerSocket(payload.socketName)
        } catch (error: Exception) {
            log("could not bind abstract socket: ${error.message ?: error.javaClass.simpleName}")
            null
        }
        if (listener != null) {
            thread(name = "clopsie-broker-accept", isDaemon = true) {
                acceptLoop(listener, payload.allowUid, rejected, queue)
            }
        }
        thread(name = "clopsie-broker-stdio-watch", isDaemon = true) {
            try {
                val frame = BridgeFraming.readJsonFrame(stdin, 1024)
                if (frame != null && frame.optString("type") == "stdio") {
                    queue.put(StdioTransport(stdin, System.out))
                }
            } catch (_: Exception) {
                // socket transport may still connect
            }
        }
        val transport = try {
            queue.poll(STARTUP_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            null
        }
        try {
            listener?.close()
        } catch (_: Exception) {
            // ignore
        }
        if (transport == null) {
            log("startup timeout: no client connected")
            return 71
        }
        state.rejectedConnections = rejected.get()
        val server = BrokerServer(
            transport = transport,
            launch = payload,
            state = state,
            registry = registry,
            log = { msg -> log(msg) },
        )
        server.run()
        return 0
    }

    private fun acceptLoop(
        listener: LocalServerSocket,
        allowUid: Int,
        rejected: AtomicInteger,
        queue: LinkedBlockingQueue<BridgeTransport>,
    ) {
        val recentAttempts = ArrayDeque<Long>()
        while (true) {
            val socket: LocalSocket = try {
                listener.accept()
            } catch (_: Exception) {
                return
            }
            val credentials = try {
                socket.peerCredentials
            } catch (_: Exception) {
                null
            }
            if (credentials == null || credentials.uid != allowUid) {
                rejected.incrementAndGet()
                try {
                    socket.close()
                } catch (_: Exception) {
                    // ignore
                }
                val now = System.currentTimeMillis()
                recentAttempts.addLast(now)
                while (recentAttempts.isNotEmpty() && now - recentAttempts.first() > 1000L) {
                    recentAttempts.removeFirst()
                }
                if (recentAttempts.size > MAX_ACCEPT_PER_SECOND) {
                    try {
                        Thread.sleep(250)
                    } catch (_: InterruptedException) {
                        return
                    }
                }
                continue
            }
            val uid = credentials.uid
            val pid = credentials.pid
            try {
                queue.put(SocketTransport(socket, uid, pid))
            } catch (_: InterruptedException) {
                try {
                    socket.close()
                } catch (_: Exception) {
                    // ignore
                }
            }
            return
        }
    }

    private fun resolvePackageUid(packageName: String): Int? {
        val result = probeRun(
            listOf(
                CommandBuilders.BIN_PM,
                "list", "packages", "-U", "--user", "0", packageName,
            ),
            5000,
        )
        if (result.exitCode != 0) return null
        return PackageListParser.uidFor(result.output, packageName)
    }

    private fun checkMountNamespace(): Pair<Boolean, String?> {
        return try {
            val self = Os.readlink("/proc/self/ns/mnt")
            val init = Os.readlink("/proc/1/ns/mnt")
            if (self != null && init != null && self == init) {
                true to self
            } else {
                false to "self=$self init=$init"
            }
        } catch (error: Exception) {
            false to (error.message ?: "unreadable")
        }
    }

    private fun probeDefaultStateSupport(): Boolean {
        val result = probeRun(listOf(CommandBuilders.BIN_PM), 5000)
        return result.output.contains("default-state")
    }

    private fun stagingProbe(rootUid: Boolean): Pair<Boolean, Boolean> {
        val dir = File("/data/local/tmp/clopsie-probe-${BridgeAuth.hex(BridgeAuth.randomBytes(6))}")
        if (!dir.mkdirs()) return false to false
        var tarSelinux = false
        var stagingOk = false
        try {
            dir.setReadable(false, false)
            dir.setWritable(false, false)
            dir.setExecutable(false, false)
            dir.setReadable(true, true)
            dir.setWritable(true, true)
            dir.setExecutable(true, true)
            val chmodOk = probeRun(listOf(CommandBuilders.BIN_CHMOD, "700", dir.absolutePath), 5000).exitCode == 0
            val chownOk = rootUid && probeRun(listOf(CommandBuilders.BIN_CHOWN, "0:0", dir.absolutePath), 5000).exitCode == 0
            val lsResult = probeRun(listOf(CommandBuilders.BIN_LS, "-Zd", dir.absolutePath), 5000)
            val context = ContextParser.parse(lsResult.output)
            val chconOk = rootUid && context != null &&
                probeRun(listOf(CommandBuilders.BIN_CHCON, context!!, dir.absolutePath), 5000).exitCode == 0
            val probeFile = File(dir, "probe.txt")
            probeFile.writeText("probe")
            val listFile = File(dir, "list")
            listFile.writeBytes("probe.txt\u0000".toByteArray(Charsets.UTF_8))
            val tarResult = probeRun(
                listOf(
                    CommandBuilders.BIN_TAR,
                    "--selinux", "--numeric-owner",
                    "-cf", "/dev/null",
                    "-C", dir.absolutePath,
                    "--null", "-T", listFile.absolutePath,
                ),
                5000,
            )
            tarSelinux = tarResult.exitCode == 0
            stagingOk = chmodOk && chownOk && chconOk && tarSelinux
        } catch (_: Exception) {
            stagingOk = false
        } finally {
            try {
                dir.deleteRecursively()
            } catch (_: Exception) {
                // ignore
            }
        }
        return tarSelinux to stagingOk
    }

    private data class ProbeResult(val exitCode: Int?, val output: String)

    private fun probeRun(argv: List<String>, timeoutMs: Long): ProbeResult {
        return try {
            val process = ProcessBuilder(argv).redirectErrorStream(true).start()
            val output = ByteArrayOutputStream()
            val reader = thread(name = "clopsie-probe-reader", isDaemon = true) {
                try {
                    process.inputStream.use { input ->
                        val buffer = ByteArray(4096)
                        while (true) {
                            val read = input.read(buffer)
                            if (read < 0) break
                            if (output.size() < 64 * 1024) {
                                output.write(buffer, 0, minOf(read, 64 * 1024 - output.size()))
                            }
                        }
                    }
                } catch (_: Exception) {
                    // ignore
                }
            }
            val finished = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
            if (!finished) {
                try {
                    process.destroyForcibly()
                } catch (_: Exception) {
                    // ignore
                }
            }
            try {
                reader.join(500)
            } catch (_: InterruptedException) {
                // ignore
            }
            ProbeResult(
                exitCode = if (finished) try { process.exitValue() } catch (_: Exception) { null } else null,
                output = String(output.toByteArray(), Charsets.UTF_8),
            )
        } catch (error: Exception) {
            ProbeResult(null, error.message ?: "")
        }
    }

    private fun log(message: String) {
        try {
            System.err.println("$TAG: $message")
        } catch (_: Exception) {
            // ignore
        }
    }

    private class SocketTransport(
        private val socket: LocalSocket,
        override val peerUid: Int?,
        override val peerPid: Int?,
    ) : BridgeTransport {
        override val transportName: String = "socket"
        override val input: InputStream = socket.inputStream
        override val output: OutputStream = socket.outputStream

        override fun setReadTimeout(ms: Int) {
            try {
                val method = LocalSocket::class.java.getMethod("setSoTimeout", Int::class.javaPrimitiveType)
                method.invoke(socket, ms)
            } catch (_: Exception) {
                // ignore
            }
        }

        override fun close() {
            try {
                socket.close()
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private class StdioTransport(
        override val input: InputStream,
        override val output: OutputStream,
    ) : BridgeTransport {
        override val transportName: String = "stdio"
        override val peerUid: Int? = null
        override val peerPid: Int? = null

        override fun close() {
            try {
                output.flush()
            } catch (_: Exception) {
                // ignore
            }
            try {
                input.close()
            } catch (_: Exception) {
                // ignore
            }
        }
    }
}
