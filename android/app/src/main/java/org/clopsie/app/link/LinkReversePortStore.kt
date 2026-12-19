package org.clopsie.app.link

import android.content.Context
import android.content.SharedPreferences
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Persistence seam so the port choice is unit-testable on the JVM. */
internal interface ReversePortStorage {
    fun read(): Int
    fun write(port: Int)
}

private class SharedPrefsReversePortStorage(appContext: Context) : ReversePortStorage {
    // SharedPreferences creation performs a disk read, so it only happens on IO.
    private val prefs: SharedPreferences by lazy {
        appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    override fun read(): Int = prefs.getInt(KEY_ADB_REVERSE_PORT, LinkProtocol.ADB_REVERSE_PORT)

    override fun write(port: Int) {
        prefs.edit().putInt(KEY_ADB_REVERSE_PORT, port).apply()
    }

    companion object {
        const val PREFS_NAME = "link_ports"
        const val KEY_ADB_REVERSE_PORT = "adb_reverse_port"
    }
}

/**
 * Persisted phone-side port for the PC's `adb reverse` tunnel, default 47925.
 * [save] refuses reserved and out-of-range ports. A hand-edited or corrupted
 * stored value loads as-is and is rejected by [LinkProtocol.reversePortProblem]
 * at the candidate layer, so it degrades to LAN-only and is never probed.
 */
class LinkReversePortStore internal constructor(
    private val storage: ReversePortStorage,
    private val scope: CoroutineScope,
) {
    constructor(context: Context) : this(
        SharedPrefsReversePortStorage(context.applicationContext),
        CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1)),
    )

    private val lock = Any()
    private var loaded = false
    private var savedSinceLoad = false

    private val _reversePort = MutableStateFlow(LinkProtocol.ADB_REVERSE_PORT)
    val reversePort: StateFlow<Int> = _reversePort.asStateFlow()

    init {
        scope.launch { ensureLoadedBlocking() }
    }

    /** Loads the stored port once; only called from IO. */
    internal fun ensureLoadedBlocking() {
        synchronized(lock) {
            if (loaded) return
            val stored = try {
                storage.read()
            } catch (_: Exception) {
                LinkProtocol.ADB_REVERSE_PORT
            }
            if (!savedSinceLoad) _reversePort.value = stored
            loaded = true
        }
    }

    /** Persists [port] off the main thread; invalid or reserved values are ignored. */
    fun save(port: Int) {
        if (LinkProtocol.reversePortProblem(port) != null) return
        synchronized(lock) {
            savedSinceLoad = true
            _reversePort.value = port
        }
        scope.launch {
            try {
                storage.write(port)
            } catch (_: Exception) {
                // The in-memory choice stays usable for this session.
            }
        }
    }
}