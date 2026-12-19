package org.clopsie.app.privilege

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import rikka.shizuku.Shizuku
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** Result of one privileged shell command. */
data class CommandResult(
    val exitCode: Int?,
    val stdout: String = "",
    val stderr: String = "",
) {
    val isSuccess: Boolean get() = exitCode == 0
}

/**
 * Runtime privilege layer for the optional recording backends.
 *
 * Shizuku status is detected only through the Shizuku binder
 * (`Shizuku.pingBinder()` and its permission APIs), never by package name, so
 * Shizuku, Sui and compatible Shizuku forks all work. Package names are used
 * solely for the "Open Shizuku/Sui" convenience action.
 *
 * Root detection searches well-known `su` locations and `$PATH`, then proves
 * a root shell with a timed `su -c id` check for `uid=0`. The result is
 * cached in [rootStatus] until an explicit refresh.
 */
class PrivilegeManager(context: Context) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mainHandler = Handler(Looper.getMainLooper())

    private val binderSeen = AtomicBoolean(false)

    private val _shizukuStatus = MutableStateFlow(ShizukuStatus.NOT_DETECTED)
    val shizukuStatus: StateFlow<ShizukuStatus> = _shizukuStatus.asStateFlow()

    private val _rootStatus = MutableStateFlow(RootStatus())
    val rootStatus: StateFlow<RootStatus> = _rootStatus.asStateFlow()

    private val binderReceivedListener = object : Shizuku.OnBinderReceivedListener {
        override fun onBinderReceived() {
            binderSeen.set(true)
            refreshShizukuAsync()
        }
    }

    private val binderDeadListener = object : Shizuku.OnBinderDeadListener {
        override fun onBinderDead() {
            // binderSeen stays true, so the mapping reports NOT_RUNNING.
            refreshShizukuAsync()
        }
    }

    private val permissionResultListener = object : Shizuku.OnRequestPermissionResultListener {
        override fun onRequestPermissionResult(requestCode: Int, grantResult: Int) {
            if (requestCode == REQUEST_PERMISSION_CODE) refreshShizukuAsync()
        }
    }

    init {
        try {
            Shizuku.addBinderReceivedListenerSticky(binderReceivedListener)
        } catch (_: Exception) {
            // Shizuku API unavailable in this process; status stays NOT_DETECTED.
        }
        try {
            Shizuku.addBinderDeadListener(binderDeadListener)
        } catch (_: Exception) {
            // ignore
        }
        try {
            Shizuku.addRequestPermissionResultListener(permissionResultListener)
        } catch (_: Exception) {
            // ignore
        }
        refreshShizukuAsync()
    }

    /** Refresh Shizuku status on Dispatchers.IO; safe to call from the main thread. */
    fun refreshShizukuAsync() {
        scope.launch { refreshShizuku() }
    }

    /** Recompute the Shizuku status from live binder facts. Safe on any thread. */
    fun refreshShizuku() {
        val alive = try {
            Shizuku.pingBinder()
        } catch (_: Exception) {
            false
        }
        val preV11 = if (alive) {
            try {
                Shizuku.isPreV11()
            } catch (_: Exception) {
                false
            }
        } else {
            false
        }
        val granted = if (alive && !preV11) {
            try {
                Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
            } catch (_: Exception) {
                false
            }
        } else {
            false
        }
        if (alive) binderSeen.set(true)
        _shizukuStatus.value = ShizukuStatusMapping.map(
            binderAlive = alive,
            permissionGranted = granted,
            isPreV11 = preV11,
            binderSeenBefore = binderSeen.get(),
        )
    }

    /**
     * Ask Shizuku for permission. The answer arrives asynchronously through
     * the permission-result listener registered in init, which refreshes
     * [shizukuStatus]. No-op unless the binder is alive and not pre-v11.
     */
    fun requestShizukuPermission() {
        scope.launch {
            refreshShizuku()
            val status = _shizukuStatus.value
            if (status != ShizukuStatus.PERMISSION_NEEDED && status != ShizukuStatus.READY) {
                return@launch
            }
            try {
                if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) {
                    mainHandler.post {
                        try {
                            Shizuku.requestPermission(REQUEST_PERMISSION_CODE)
                        } catch (_: Exception) {
                            // Binder died mid-request; listener/refresh will surface the state.
                            refreshShizukuAsync()
                        }
                    }
                }
            } catch (_: Exception) {
                // Binder died mid-request; listener/refresh will surface the state.
                refreshShizuku()
            }
        }
    }

    /**
     * Open the Shizuku or Sui app so the user can start the service. Tries the
     * upstream Shizuku package first, then Sui. Returns false when neither app
     * can be launched (forks may need to be opened manually).
     */
    fun openShizukuApp(): Boolean {
        val pm = appContext.packageManager
        for (pkg in SHIZUKU_APP_PACKAGES) {
            val intent: Intent = pm.getLaunchIntentForPackage(pkg) ?: continue
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                appContext.startActivity(intent)
                return true
            } catch (_: Exception) {
                continue
            }
        }
        return false
    }

    /** First `su` found on well-known paths or `$PATH`, or null. */
    fun findSuPath(): String? =
        RootDetection.findSu(RootDetection.candidatePaths(System.getenv("PATH"))) { path ->
            try {
                File(path).exists()
            } catch (_: Exception) {
                false
            }
        }

    /**
     * Refresh the cached root status. Runs the timed `su -c id` probe off the
     * main thread. With [force] false, a previously computed result is kept.
     */
    suspend fun refreshRoot(force: Boolean = false): RootStatus {
        val cached = _rootStatus.value
        if (!force && cached.kind != RootStatusKind.UNKNOWN) return cached
        return withContext(Dispatchers.IO) { refreshRootBlocking() }
    }

    /** Blocking form of [refreshRoot] for background threads. */
    fun refreshRootBlocking(): RootStatus {
        val result = probeRoot()
        _rootStatus.value = result
        return result
    }

    private fun probeRoot(): RootStatus {
        val su = findSuPath() ?: return RootStatus(
            kind = RootStatusKind.NOT_FOUND,
            detail = "No su binary was found in the usual locations or on PATH.",
        )
        return try {
            val process = ProcessBuilder(su, "-c", "id").start()
            val result = execute(process, timeoutMs = ROOT_PROBE_TIMEOUT_MS)
            when {
                result.exitCode == null -> RootStatus(
                    kind = RootStatusKind.NOT_ROOT,
                    suPath = su,
                    detail = "su -c id timed out after ${ROOT_PROBE_TIMEOUT_MS} ms.",
                )
                RootDetection.isRootIdOutput(result.stdout) -> RootStatus(
                    kind = RootStatusKind.READY,
                    suPath = su,
                    detail = result.stdout.trim().take(120),
                )
                else -> RootStatus(
                    kind = RootStatusKind.NOT_ROOT,
                    suPath = su,
                    detail = (result.stderr.ifBlank { result.stdout }).trim().take(120)
                        .ifBlank { "su did not report uid=0." },
                )
            }
        } catch (error: Exception) {
            RootStatus(
                kind = RootStatusKind.NOT_ROOT,
                suPath = su,
                detail = "Could not run su: ${error.message ?: error.javaClass.simpleName}",
            )
        }
    }

    /** Resolve the effective backend for a preference against current status. */
    fun effectiveBackend(preference: RecordingBackendPreference): EffectiveBackend? =
        BackendResolver.resolve(preference, _shizukuStatus.value, _rootStatus.value)

    // ------------------------------------------------------------------
    // Command execution
    // ------------------------------------------------------------------

    /**
     * Start a long-running privileged process (e.g. `screenrecord`) with an
     * argv array. Callers own draining its streams and waiting for it.
     */
    fun startPrivilegedProcess(backend: EffectiveBackend, args: List<String>): Process =
        when (backend) {
            EffectiveBackend.SHIZUKU -> shizukuNewProcess(args.toTypedArray())
            EffectiveBackend.ROOT -> {
                val su = _rootStatus.value.suPath ?: findSuPath()
                    ?: throw IllegalStateException("Root backend selected but no su binary is available.")
                ProcessBuilder(su, "-c", ShellQuoting.join(args)).start()
            }
            EffectiveBackend.MEDIA_PROJECTION ->
                throw IllegalArgumentException("MediaProjection does not run privileged processes.")
        }

    /** Run one shell command string through the chosen privileged backend. */
    fun runShell(backend: EffectiveBackend, command: String): CommandResult {
        // C12: existing recording paths are locked to constant, recording-only commands.
        if (!RecordingCommandPolicy.isAllowed(command)) {
            return CommandResult(
                exitCode = 126,
                stderr = "Privileged shell command is restricted to the recording backend.",
            )
        }
        return runRecordingShellUnchecked(backend, command)
    }

    private fun runRecordingShellUnchecked(backend: EffectiveBackend, command: String): CommandResult =
        when (backend) {
            EffectiveBackend.SHIZUKU ->
                execute(shizukuNewProcess(arrayOf("sh", "-c", command)))
            EffectiveBackend.ROOT -> {
                val su = _rootStatus.value.suPath ?: findSuPath()
                    ?: return CommandResult(
                        exitCode = null,
                        stderr = "Root backend selected but no su binary is available.",
                    )
                try {
                    execute(ProcessBuilder(su, "-c", command).start())
                } catch (error: Exception) {
                    CommandResult(
                        exitCode = null,
                        stderr = error.message ?: error.javaClass.simpleName,
                    )
                }
            }
            EffectiveBackend.MEDIA_PROJECTION ->
                throw IllegalArgumentException("MediaProjection does not run privileged shell commands.")
        }

    /**
     * Ask a running `screenrecord` to finish gracefully: `pkill -INT
     * screenrecord`, falling back to `killall -INT screenrecord`. Best effort;
     * returns true when a stop command succeeded.
     */
    fun stopScreenrecord(backend: EffectiveBackend): Boolean {
        if (!backend.isPrivileged) return false
        for (command in ScreenrecordCommands.stopCommands) {
            try {
                if (runShell(backend, command).isSuccess) return true
            } catch (_: Exception) {
                // Try the fallback command.
            }
        }
        return false
    }

    /**
     * Start a privileged process through Shizuku's pinned `newProcess`
     * reflection with an explicit environment array. Used by the SU bridge
     * launcher to start BrokerMain without a shell string.
     */
    fun startShizukuProcess(args: List<String>, env: List<String>? = null): Process {
        refreshShizuku()
        if (_shizukuStatus.value != ShizukuStatus.READY) {
            throw IllegalStateException("Shizuku is not ready (${_shizukuStatus.value.label}).")
        }
        return shizukuNewProcess(args.toTypedArray(), env?.toTypedArray(), null)
    }

    /**
     * Run a Shizuku-privileged process.
     *
     * Shizuku 13.1.1+ made `Shizuku.newProcess` private while preparing its
     * removal (it is slated to disappear in API 14 in favour of UserService).
     * The 13.1.5 pin therefore reaches it by reflection on this app's own
     * classpath class; if a future API removes the method entirely, this is
     * the single place to swap in a UserService-backed runner.
     */
    private fun shizukuNewProcess(cmd: Array<String>, env: Array<String>? = null, dir: String? = null): Process {
        // Look the method up through declaredMethods (not getDeclaredMethod)
        // so Android lint's PrivateApiDetector does not try to parse the
        // synthetic String[] class name and crash.
        val method = Shizuku::class.java.declaredMethods.firstOrNull { candidate ->
            candidate.name == "newProcess" &&
                candidate.parameterTypes.size == 3 &&
                candidate.parameterTypes[0].isArray &&
                candidate.parameterTypes[0].componentType == String::class.java &&
                candidate.parameterTypes[1].isArray &&
                candidate.parameterTypes[1].componentType == String::class.java &&
                candidate.parameterTypes[2] == String::class.java
        } ?: throw IllegalStateException(
            "Shizuku.newProcess is unavailable in this Shizuku-API version; " +
                "a UserService-backed runner is required.",
        )
        method.isAccessible = true
        return try {
            method.invoke(null, cmd, env, dir) as Process
        } catch (error: InvocationTargetException) {
            val cause = error.targetException
            throw (cause as? RuntimeException) ?: RuntimeException(cause)
        }
    }

    private fun execute(process: Process, timeoutMs: Long? = null): CommandResult {
        val stdoutBuf = ByteArrayOutputStream()
        val stderrBuf = ByteArrayOutputStream()
        val tOut = thread(name = "clopsie-priv-stdout", isDaemon = true) {
            try {
                process.inputStream.use { it.copyTo(stdoutBuf) }
            } catch (_: Exception) {
                // process ended; whatever was read stands
            }
        }
        val tErr = thread(name = "clopsie-priv-stderr", isDaemon = true) {
            try {
                process.errorStream.use { it.copyTo(stderrBuf) }
            } catch (_: Exception) {
                // process ended; whatever was read stands
            }
        }
        val finished = if (timeoutMs != null) {
            process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
        } else {
            process.waitFor()
            true
        }
        if (!finished) {
            try {
                process.destroyForcibly()
            } catch (_: Exception) {
                // ignore
            }
        }
        val exitCode = try {
            if (finished) process.exitValue() else null
        } catch (_: Exception) {
            null
        }
        try {
            tOut.join(500)
        } catch (_: InterruptedException) {
            // ignore
        }
        try {
            tErr.join(500)
        } catch (_: InterruptedException) {
            // ignore
        }
        return CommandResult(
            exitCode = exitCode,
            stdout = String(stdoutBuf.toByteArray(), Charsets.UTF_8),
            stderr = String(stderrBuf.toByteArray(), Charsets.UTF_8),
        )
    }

    companion object {
        const val REQUEST_PERMISSION_CODE = 501
        private const val ROOT_PROBE_TIMEOUT_MS = 3_000L

        /**
         * Launch targets for the "Open Shizuku/Sui" action, in order: Shizuku
         * and Shizuku-compatible forks first, then Shizuku+, then Sui. This is
         * only the convenience action; detection itself uses the binder.
         */
        val SHIZUKU_APP_PACKAGES: List<String> = listOf(
            "moe.shizuku.privileged.api",
            "af.shizuku.plus.api",
            "me.yuki.sui",
        )

        @Volatile
        private var instance: PrivilegeManager? = null

        fun get(context: Context): PrivilegeManager =
            instance ?: synchronized(this) {
                instance ?: PrivilegeManager(context.applicationContext).also { instance = it }
            }
    }
}
