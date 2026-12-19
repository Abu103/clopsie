package org.clopsie.app.bridge

import android.content.Context
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.util.Log
import java.io.Closeable
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import kotlin.concurrent.thread
import org.clopsie.app.core.buildJson
import org.clopsie.app.privilege.PrivilegeManager
import org.clopsie.app.privilege.ShizukuStatus

enum class BridgeLaunchMode { ROOT, SHIZUKU }

class BridgeLaunchResult(
    val client: BridgeClient,
    val ready: ReadyInfo,
    private val process: Process?,
    private val socket: LocalSocket?,
    private val stderrProvider: () -> String,
) : Closeable {
    fun processAlive(): Boolean = process?.let {
        try {
            it.exitValue()
            false
        } catch (_: IllegalThreadStateException) {
            true
        } catch (_: Exception) {
            false
        }
    } ?: false

    fun stderrTail(): String = stderrProvider()

    override fun close() {
        try {
            client.close(expected = true)
        } catch (_: Exception) {
            // ignore
        }
        try {
            socket?.close()
        } catch (_: Exception) {
            // ignore
        }
        val proc = process
        if (proc != null) {
            try {
                proc.outputStream.close()
            } catch (_: Exception) {
                // ignore
            }
            try {
                proc.inputStream.close()
            } catch (_: Exception) {
                // ignore
            }
            try {
                if (!proc.waitFor(800, TimeUnit.MILLISECONDS)) {
                    proc.destroy()
                    if (!proc.waitFor(500, TimeUnit.MILLISECONDS)) proc.destroyForcibly()
                }
            } catch (_: Exception) {
                try {
                    proc.destroyForcibly()
                } catch (_: Exception) {
                    // ignore
                }
            }
        }
    }
}

object BridgeLauncher {
    private const val PAYLOAD_EXPIRY_MS = 60_000L
    private const val TOTAL_STARTUP_TIMEOUT_MS = 75_000L
    private const val ROOT_FALLBACK_AFTER_MS = 6_000L
    private const val SHIZUKU_FALLBACK_AFTER_MS = 2_500L

    fun launch(
        context: Context,
        privilege: PrivilegeManager,
        mode: BridgeLaunchMode,
        callbacks: BridgeClientCallbacks,
        onLog: (String) -> Unit = {},
        cancelled: () -> Boolean = { false },
    ): BridgeLaunchResult {
        val uid = android.os.Process.myUid()
        val userId = uid / 100000
        if (userId != 0 || uid / 100000 != 0) {
            throw BridgeException(
                "PRIMARY_USER_ONLY",
                "Power tools and the privileged bridge only support the primary user (user 0).",
            )
        }
        val apkPath = context.applicationInfo.sourceDir
        val secret = BridgeAuth.newSecret()
        val socketName = BridgeAuth.newSocketName()
        val payload = LaunchPayload(
            protocol = BridgeAuth.PROTOCOL_VERSION,
            socketName = socketName,
            secret = secret,
            allowUid = uid,
            userId = userId,
            expiresAtMs = System.currentTimeMillis() + PAYLOAD_EXPIRY_MS,
        )
        val payloadLine = payload.toJsonLine()
        cleanupLegacyLaunchConfigs(context)
        val stderrLock = Any()
        val stderr = StringBuilder()
        var process: Process? = null
        var socket: LocalSocket? = null
        var client: BridgeClient? = null
        try {
            val started = startBrokerProcess(context, privilege, mode, apkPath, socketName, payloadLine)
            process = started
            thread(name = "clopsie-bridge-stderr", isDaemon = true) {
                try {
                    started.errorStream.bufferedReader().useLines { lines ->
                        for (line in lines) {
                            synchronized(stderrLock) {
                                if (stderr.length < 8192) stderr.appendLine(line)
                            }
                            onLog(line)
                        }
                    }
                } catch (_: Exception) {
                    // stream closed
                }
            }
            val deadline = System.currentTimeMillis() + TOTAL_STARTUP_TIMEOUT_MS
            val fallbackAfter = System.currentTimeMillis() +
                if (mode == BridgeLaunchMode.ROOT) ROOT_FALLBACK_AFTER_MS else SHIZUKU_FALLBACK_AFTER_MS
            var sawConnectDenied = false
            var lastSocketError: String? = null
            var connected: ConnectedTransport? = null
            // Abstract socket names are not exclusive on bind: a local app can
            // re-bind the same name and steal this connection. That is a startup
            // DoS only: it cannot pass the HMAC handshake without the launch
            // secret, the broker times out and exits, and no privilege is gained.
            // Accepted residual (A12); a retry would not help while it re-binds.
            while (connected == null && System.currentTimeMillis() < deadline && isAlive(started)) {
                if (cancelled()) throw BridgeException("CANCELLED", "Bridge start was cancelled.")
                val candidate = LocalSocket()
                try {
                    candidate.connect(LocalSocketAddress(socketName, LocalSocketAddress.Namespace.ABSTRACT))
                    val input = candidate.inputStream
                    val output = candidate.outputStream
                    setSocketTimeout(candidate, 8000)
                    connected = ConnectedTransport(candidate, input, output)
                    break
                } catch (error: Exception) {
                    try {
                        candidate.close()
                    } catch (_: Exception) {
                        // Already closed or never connected.
                    }
                    val message = error.message ?: error.javaClass.simpleName
                    lastSocketError = message
                    if (message.contains("EACCES", ignoreCase = true) ||
                        message.contains("Permission denied", ignoreCase = true) ||
                        error is SecurityException
                    ) {
                        sawConnectDenied = true
                    }
                }
                if (sawConnectDenied || System.currentTimeMillis() >= fallbackAfter) break
                try {
                    Thread.sleep(100)
                } catch (_: InterruptedException) {
                    break
                }
            }
            if (connected == null) {
                if (cancelled()) throw BridgeException("CANCELLED", "Bridge start was cancelled.")
                // Try inherited stdio even if process liveness cannot be read;
                // a dead process returns EOF immediately from the handshake read.
                // Inherited-stdio fallback with the same framing and HMAC (C5).
                try {
                    BridgeFraming.writeJson(started.outputStream, buildJson { put("type", "stdio") })
                    started.outputStream.flush()
                } catch (error: Exception) {
                    val stderrText = synchronized(stderrLock) { stderr.toString() }
                    Log.e(
                        "ClopsieBridge",
                        "stdio fallback write failed: alive=${isAlive(started)} exit=${exitCodeOf(started)} " +
                            "stderr=${stderrText.take(500)} lastSocket=$lastSocketError",
                    )
                    throw BridgeException("STARTUP_FAILED", "Could not signal the stdio fallback: ${error.message}")
                }
                connected = ConnectedTransport(null, started.inputStream, started.outputStream)
            }
            socket = connected.socket
            val candidateClient = BridgeClient(connected.input, connected.output, callbacks)
            client = candidateClient
            val remaining = (deadline - System.currentTimeMillis()).coerceAtLeast(5_000L)
            val ready = handshakeWithTimeout(candidateClient, secret, remaining, cancelled)
            secret.fill(0)
            if (connected.socket != null) {
                setSocketTimeout(connected.socket, 0)
            }
            candidateClient.startReader()
            return BridgeLaunchResult(
                client = candidateClient,
                ready = ready,
                process = started,
                socket = connected.socket,
                stderrProvider = { synchronized(stderrLock) { stderr.toString() } },
            )
        } catch (error: BridgeException) {
            secret.fill(0)
            val stderrText = synchronized(stderrLock) { stderr.toString() }
            cleanupFailed(process, socket, client)
            val mapped = if (error.code in setOf("HANDSHAKE_FAILED", "STARTUP_TIMEOUT", "STARTUP_FAILED")) {
                mapFailure(mode, exitCodeOf(process), stderrText, error.message)
            } else {
                error.message ?: error.code
            }
            val tail = stderrText.trim().take(400)
            val detail = if (mode == BridgeLaunchMode.SHIZUKU && tail.isNotBlank()) "$mapped ($tail)" else mapped
            throw BridgeException(error.code, detail)
        } catch (error: Exception) {
            secret.fill(0)
            val stderrText = synchronized(stderrLock) { stderr.toString() }
            cleanupFailed(process, socket, client)
            val mapped = mapFailure(mode, exitCodeOf(process), stderrText, error.message)
            val tail = stderrText.trim().take(400)
            throw BridgeException(
                if (mode == BridgeLaunchMode.ROOT) "ROOT_LAUNCH_FAILED" else "SHIZUKU_LAUNCH_FAILED",
                if (mode == BridgeLaunchMode.SHIZUKU && tail.isNotBlank()) "$mapped ($tail)" else mapped,
            )
        }
    }

    private fun startBrokerProcess(
        context: Context,
        privilege: PrivilegeManager,
        mode: BridgeLaunchMode,
        apkPath: String,
        socketName: String,
        payloadLine: String,
    ): Process {
        val process = when (mode) {
            BridgeLaunchMode.ROOT -> {
                val su = privilege.rootStatus.value.suPath ?: privilege.findSuPath()
                    ?: throw BridgeException(
                        "ROOT_UNAVAILABLE",
                        "No su binary was found. Root is not available on this device.",
                    )
                val command = try {
                    SuShim.buildSuCommand(apkPath, socketName)
                } catch (_: Exception) {
                    throw BridgeException("ROOT_LAUNCH_FAILED", "The installed APK path is not launchable by the su shim.")
                }
                try {
                    ProcessBuilder(su, "-c", command).start()
                } catch (error: Exception) {
                    throw BridgeException("ROOT_LAUNCH_FAILED", "Could not start su: ${error.message}")
                }
            }
            BridgeLaunchMode.SHIZUKU -> {
                privilege.refreshShizuku()
                if (privilege.shizukuStatus.value != ShizukuStatus.READY) {
                    throw BridgeException(
                        "SHIZUKU_NOT_READY",
                        "Shizuku is not ready. Open Shizuku, start the service, grant Clopsie permission, then try again.",
                    )
                }
                try {
                    privilege.startShizukuProcess(
                        args = listOf("/system/bin/app_process", "/system/bin", SuShim.BROKER_CLASS, socketName),
                        env = buildShizukuEnv(apkPath),
                    )
                } catch (error: Exception) {
                    throw BridgeException(
                        "SHIZUKU_LAUNCH_FAILED",
                        "Could not start the bridge through Shizuku: ${error.message ?: error.javaClass.simpleName}",
                    )
                }
            }
        }
        try {
            process.outputStream.write(payloadLine.toByteArray(Charsets.UTF_8))
            process.outputStream.flush()
        } catch (error: Exception) {
            try {
                process.destroyForcibly()
            } catch (_: Exception) {
                // ignore
            }
            throw BridgeException(
                if (mode == BridgeLaunchMode.ROOT) "ROOT_LAUNCH_FAILED" else "SHIZUKU_LAUNCH_FAILED",
                "The broker could not be started: ${error.message ?: error.javaClass.simpleName}",
            )
        }
        return process
    }

    private fun setSocketTimeout(socket: LocalSocket, ms: Int) {
        try {
            val method = LocalSocket::class.java.getMethod("setSoTimeout", Int::class.javaPrimitiveType)
            method.invoke(socket, ms)
        } catch (_: Exception) {
            // Unavailable on this build; handshake timeout is still bounded by the launcher.
        }
    }

    private fun handshakeWithTimeout(
        client: BridgeClient,
        secret: ByteArray,
        timeoutMs: Long,
        cancelled: () -> Boolean,
    ): ReadyInfo {
        val future = CompletableFuture<ReadyInfo>()
        thread(name = "clopsie-bridge-handshake", isDaemon = true) {
            try {
                future.complete(client.handshake(secret))
            } catch (error: Throwable) {
                future.completeExceptionally(error)
            }
        }
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            if (cancelled()) throw BridgeException("CANCELLED", "Bridge start was cancelled.")
            val left = deadline - System.currentTimeMillis()
            if (left <= 0) throw BridgeException("STARTUP_TIMEOUT", "The bridge did not complete its handshake in time.")
            try {
                return future.get(minOf(left, 200L), TimeUnit.MILLISECONDS)
            } catch (_: TimeoutException) {
                // keep polling for cancellation and timeout
            } catch (error: ExecutionException) {
                val cause = error.cause
                if (cause is BridgeException) throw cause
                throw BridgeException("HANDSHAKE_FAILED", cause?.message ?: "Bridge handshake failed.")
            } catch (_: InterruptedException) {
                throw BridgeException("HANDSHAKE_FAILED", "Interrupted during handshake.")
            }
        }
    }

    private fun buildShizukuEnv(apkPath: String): List<String> {
        // Shizuku.newProcess replaces the child environment, so carry the
        // runtime variables app_process needs instead of passing only
        // CLASSPATH. No app secrets are copied.
        val allowlist = setOf(
            "ANDROID_ROOT", "ANDROID_DATA", "ANDROID_ART_ROOT", "ANDROID_RUNTIME_ROOT",
            "ANDROID_I18N_ROOT", "ANDROID_TZDATA_ROOT", "ANDROID_STORAGE", "ANDROID_ASSETS",
            "ASEC_MOUNTPOINT", "EXTERNAL_STORAGE", "BOOTCLASSPATH", "SYSTEMSERVERCLASSPATH",
            "STANDALONE_SYSTEMSERVER_JARS", "DEX2OATBOOTCLASSPATH", "LD_LIBRARY_PATH",
            "DOWNLOAD_CACHE",
        )
        val env = LinkedHashMap<String, String>()
        for ((key, value) in System.getenv()) {
            if (key in allowlist && value.isNotBlank()) env[key] = value
        }
        env["PATH"] = "/system/bin:/system/xbin"
        env["CLASSPATH"] = apkPath
        return env.map { (key, value) -> "$key=$value" }
    }

    private fun mapFailure(mode: BridgeLaunchMode, exitCode: Int?, stderr: String, detail: String?): String {
        val lower = stderr.lowercase()
        return if (mode == BridgeLaunchMode.ROOT) {
            when {
                lower.contains("permission denied") || lower.contains("not allowed") || lower.contains("denied") ->
                    "Root was not granted. Start again to prompt your root manager."
                stderr.contains("clopsie-su-shim:") || lower.contains("app_process") || exitCode in 64..71 ->
                    "The installed root manager blocked launching the bridge. No fallback was attempted."
                exitCode != null ->
                    "The bridge process exited before connecting (exit $exitCode). Start again to prompt your root manager."
                detail?.contains("root", ignoreCase = true) == true -> detail
                detail?.contains("Timed out", ignoreCase = true) == true ->
                    "Root was not granted in time. Start again to prompt your root manager."
                else -> "Root was not granted. Start again to prompt your root manager."
            }
        } else {
            when {
                detail?.contains("Shizuku", ignoreCase = true) == true -> detail
                exitCode != null ->
                    "Shizuku launched the bridge but it exited (exit $exitCode). Check Shizuku and try again."
                else -> detail?.let { "Could not start the bridge through Shizuku: $it" }
                    ?: "Could not start the bridge through Shizuku."
            }
        }
    }

    private fun cleanupFailed(process: Process?, socket: LocalSocket?, client: BridgeClient?) {
        try {
            client?.close(expected = true)
        } catch (_: Exception) {
            // ignore
        }
        try {
            socket?.close()
        } catch (_: Exception) {
            // ignore
        }
        if (process != null) {
            try {
                process.destroy()
                if (!process.waitFor(500, TimeUnit.MILLISECONDS)) process.destroyForcibly()
            } catch (_: Exception) {
                try {
                    process.destroyForcibly()
                } catch (_: Exception) {
                    // ignore
                }
            }
        }
    }

    private fun cleanupLegacyLaunchConfigs(context: Context) {
        try {
            val dir = File(context.filesDir, "run")
            if (!dir.isDirectory) return
            dir.listFiles()?.forEach { file ->
                if (file.name.startsWith("bridge-session-")) {
                    try {
                        file.delete()
                    } catch (_: Exception) {
                        // ignore
                    }
                }
            }
        } catch (_: Exception) {
            // ignore
        }
    }

    private fun isAlive(process: Process): Boolean {
        return try {
            val method = process.javaClass.getMethod("alive")
            (method.invoke(process) as? Boolean) ?: true
        } catch (_: Exception) {
            try {
                process.exitValue()
                false
            } catch (_: IllegalThreadStateException) {
                true
            } catch (_: Exception) {
                // Liveness is unknown; let the handshake read decide.
                true
            }
        }
    }

    private fun exitCodeOf(process: Process?): Int? {
        if (process == null) return null
        return try {
            process.exitValue()
        } catch (_: Exception) {
            null
        }
    }

    private data class ConnectedTransport(
        val socket: LocalSocket?,
        val input: InputStream,
        val output: OutputStream,
    )
}
