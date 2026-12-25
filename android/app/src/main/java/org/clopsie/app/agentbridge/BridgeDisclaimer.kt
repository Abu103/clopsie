package org.clopsie.app.agentbridge

import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString

/**
 * The in-app Agent Bridge misuse disclaimer. The version and wording are
 * versioned together: a stored acknowledgement counts only when both the
 * version and the text hash match the current constants, so changing the
 * wording requires a fresh acknowledgement.
 */
object BridgeDisclaimer {
    const val VERSION = 1
    const val TEXT = "Agent Bridge lets a paired PC see and control this phone's screen and inputs. " +
        "Use it only on devices and apps you own or are authorized to control. " +
        "Do not use it for unauthorized access, surveillance, fraud, or any unlawful activity. " +
        "You are responsible for actions taken through Agent Bridge on this device."

    internal fun textSha256(): String =
        MessageDigest.getInstance("SHA-256")
            .digest(TEXT.toByteArray(Charsets.UTF_8))
            .joinToString("") { byte -> "%02x".format(byte) }
}

/** Whether the current misuse disclaimer has been acknowledged on this device. */
interface BridgeDisclaimerAcknowledgement {
    val acknowledged: StateFlow<Boolean>

    fun isAcknowledged(): Boolean

    /** Persists the acknowledgement; returns false when the save failed (still not acknowledged). */
    fun acknowledge(): Boolean

    fun withdraw()
}

/** In-memory acknowledgement (tests and the pure-JVM runtime default): starts not acknowledged. */
class InMemoryBridgeDisclaimerAcknowledgement(
    initialAcknowledged: Boolean = false,
) : BridgeDisclaimerAcknowledgement {
    private val _acknowledged = MutableStateFlow(initialAcknowledged)
    override val acknowledged: StateFlow<Boolean> = _acknowledged.asStateFlow()

    override fun isAcknowledged(): Boolean = _acknowledged.value

    @Synchronized
    override fun acknowledge(): Boolean {
        _acknowledged.value = true
        return true
    }

    @Synchronized
    override fun withdraw() {
        _acknowledged.value = false
    }
}

/**
 * Persisted misuse-disclaimer acknowledgement in app-private storage. Fails
 * closed: a missing, unreadable, corrupt or version/text-mismatched file means
 * not acknowledged. Reads only the primary file and never keeps a backup, so a
 * stale copy cannot restore a withdrawn acknowledgement. A failed save leaves
 * it not acknowledged.
 */
class BridgeDisclaimerStore internal constructor(
    private val file: File,
    private val writeFile: (File, String) -> Unit,
) : BridgeDisclaimerAcknowledgement {
    constructor(file: File) : this(
        file = file,
        writeFile = { target, content -> AtomicFiles.writeAtomic(target, content, keepBackup = false) },
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val loadLock = Any()

    @Volatile
    private var loaded = false

    private val _acknowledged = MutableStateFlow(false)
    override val acknowledged: StateFlow<Boolean> = _acknowledged.asStateFlow()

    init {
        scope.launch { ensureLoadedBlocking() }
    }

    internal fun ensureLoadedBlocking() {
        if (loaded) return
        synchronized(loadLock) {
            if (loaded) return
            _acknowledged.value = read()
            loaded = true
        }
    }

    override fun isAcknowledged(): Boolean {
        ensureLoadedBlocking()
        return _acknowledged.value
    }

    @Synchronized
    override fun acknowledge(): Boolean {
        ensureLoadedBlocking()
        if (_acknowledged.value) return true
        return try {
            persist()
            _acknowledged.value = true
            true
        } catch (_: Exception) {
            // A failed save means not acknowledged. Clear any on-disk marker so
            // a restart cannot treat an older state as acknowledged either.
            _acknowledged.value = false
            deleteQuietly(file)
            deleteQuietly(AtomicFiles.backupFileFor(file))
            false
        }
    }

    @Synchronized
    override fun withdraw() {
        ensureLoadedBlocking()
        _acknowledged.value = false
        deleteQuietly(file)
        deleteQuietly(AtomicFiles.backupFileFor(file))
    }

    private fun persist() {
        // Never keep a backup of an acknowledgement: it could restore a withdrawal.
        deleteQuietly(AtomicFiles.backupFileFor(file))
        val doc = buildJson {
            put("version", BridgeDisclaimer.VERSION)
            put("textSha256", BridgeDisclaimer.textSha256())
        }
        writeFile(file, Json.stringify(doc, pretty = true))
    }

    private fun read(): Boolean {
        // Primary-only: discard any stale backup instead of restoring it.
        deleteQuietly(AtomicFiles.backupFileFor(file))
        if (!file.isFile) return false
        return try {
            val doc = Json.parse(file.readText(Charsets.UTF_8)).obj("misuse disclaimer")
            val version = doc.optLong("version") ?: return false
            val textHash = doc.optString("textSha256") ?: return false
            version == BridgeDisclaimer.VERSION.toLong() && textHash == BridgeDisclaimer.textSha256()
        } catch (_: Exception) {
            false
        }
    }

    private fun deleteQuietly(target: File) {
        try {
            target.delete()
        } catch (_: Exception) {
            // Best effort cleanup.
        }
    }
}
