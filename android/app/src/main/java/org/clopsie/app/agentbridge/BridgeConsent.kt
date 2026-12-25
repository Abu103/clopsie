package org.clopsie.app.agentbridge

import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.JsonValue
import org.clopsie.app.core.arr
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonString
import org.clopsie.app.link.LinkCrypto

/** The on-phone consent dialog's subject: a paired peer named by its record. */
data class BridgeControlRequest(
    val peerName: String,
    val fingerprint: String,
)

/**
 * Per-peer remote-control consent for the Agent Bridge (issue #60). Default
 * off: a Link pairing made for file or text transfer never grants screen
 * control or screenshots by itself. Consent is keyed by the normalized
 * certificate fingerprint and can be revoked at any time.
 */
interface BridgeControlConsent {
    /** Normalized fingerprints with remote-control consent currently granted. */
    val allowedFingerprints: StateFlow<Set<String>>

    fun isAllowed(fingerprint: String): Boolean =
        LinkCrypto.normalizeFingerprint(fingerprint) in allowedFingerprints.value

    fun setAllowed(fingerprint: String, allowed: Boolean)
}

/** In-memory consent store (tests and the pure-JVM runtime default): starts denied. */
class InMemoryBridgeControlConsent(initial: Set<String> = emptySet()) : BridgeControlConsent {
    private val _allowed = MutableStateFlow(initial.map { LinkCrypto.normalizeFingerprint(it) }.toSet())
    override val allowedFingerprints: StateFlow<Set<String>> = _allowed.asStateFlow()

    @Synchronized
    override fun setAllowed(fingerprint: String, allowed: Boolean) {
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        _allowed.value = if (allowed) _allowed.value + normalized else _allowed.value - normalized
    }
}

/**
 * Persisted per-fingerprint consent in app-private storage. Fails closed: a
 * missing, unreadable or corrupt file means no peer is allowed. Consent reads
 * only the primary file and never keeps a backup, so a stale copy cannot
 * restore a revoked grant. A revoke whose write fails clears the on-disk grant
 * so a restart stays denied.
 */
class BridgeConsentStore internal constructor(
    private val file: File,
    private val writeFile: (File, String) -> Unit,
) : BridgeControlConsent {
    constructor(file: File) : this(
        file = file,
        writeFile = { target, content -> AtomicFiles.writeAtomic(target, content, keepBackup = false) },
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val loadLock = Any()

    @Volatile
    private var loaded = false

    private val _allowed = MutableStateFlow<Set<String>>(emptySet())
    override val allowedFingerprints: StateFlow<Set<String>> = _allowed.asStateFlow()

    init {
        scope.launch { ensureLoadedBlocking() }
    }

    internal fun ensureLoadedBlocking() {
        if (loaded) return
        synchronized(loadLock) {
            if (loaded) return
            _allowed.value = read()
            loaded = true
        }
    }

    override fun isAllowed(fingerprint: String): Boolean {
        ensureLoadedBlocking()
        return LinkCrypto.normalizeFingerprint(fingerprint) in _allowed.value
    }

    @Synchronized
    override fun setAllowed(fingerprint: String, allowed: Boolean) {
        ensureLoadedBlocking()
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        val next = if (allowed) _allowed.value + normalized else _allowed.value - normalized
        if (next == _allowed.value) return
        _allowed.value = next
        try {
            persist(next)
        } catch (_: Exception) {
            // Keep the in-memory decision. A failed revoke must also clear the
            // on-disk grant so a restart cannot allow the revoked peer again.
            if (!allowed) {
                deleteQuietly(file)
                deleteQuietly(AtomicFiles.backupFileFor(file))
            }
        }
    }

    private fun persist(fingerprints: Set<String>) {
        // Never keep a backup of consent: it could contain a revoked grant.
        deleteQuietly(AtomicFiles.backupFileFor(file))
        val array = jsonArr(fingerprints.sorted().map { jsonString(it) })
        writeFile(file, Json.stringify(array, pretty = true))
    }

    private fun read(): Set<String> {
        // Consent is primary-only; discard any stale backup instead of restoring it.
        deleteQuietly(AtomicFiles.backupFileFor(file))
        return try {
            if (!file.isFile) emptySet() else parse(file.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            emptySet()
        }
    }

    private fun deleteQuietly(target: File) {
        try {
            target.delete()
        } catch (_: Exception) {
            // Best effort cleanup.
        }
    }

    private fun parse(text: String): Set<String> {
        val array = Json.parse(text).arr("control consent")
        return array.items.mapNotNull { item ->
            val raw = (item as? JsonValue.Str)?.value ?: return@mapNotNull null
            val normalized = LinkCrypto.normalizeFingerprint(raw)
            normalized.takeIf { LinkCrypto.isValidFingerprint(it) }
        }.toSet()
    }
}
