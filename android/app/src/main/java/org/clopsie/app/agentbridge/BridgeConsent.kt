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
 * missing, unreadable or corrupt file means no peer is allowed.
 */
class BridgeConsentStore(private val file: File) : BridgeControlConsent {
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
        persist(next)
    }

    private fun persist(fingerprints: Set<String>) {
        try {
            val array = jsonArr(fingerprints.sorted().map { jsonString(it) })
            AtomicFiles.writeAtomic(file, Json.stringify(array, pretty = true))
        } catch (_: Exception) {
            // Keep the in-memory decision usable for this session.
        }
    }

    private fun read(): Set<String> = try {
        AtomicFiles.readWithBackup(file) { text -> parse(text) } ?: emptySet()
    } catch (_: Exception) {
        emptySet()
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
