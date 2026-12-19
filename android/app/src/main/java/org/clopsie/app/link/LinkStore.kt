package org.clopsie.app.link

import android.content.Context
import android.os.Build
import androidx.compose.runtime.Immutable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import org.clopsie.app.core.AtomicFiles
import org.clopsie.app.core.Json
import org.clopsie.app.core.arr
import org.clopsie.app.core.buildJson
import org.clopsie.app.core.jsonArr
import org.clopsie.app.core.jsonLong
import org.clopsie.app.core.jsonObj
import org.clopsie.app.core.jsonString
import org.clopsie.app.core.obj
import org.clopsie.app.core.optLong
import org.clopsie.app.core.optString
import org.clopsie.app.core.requireLong
import org.clopsie.app.core.requireString
import java.io.File
import java.util.UUID

data class LocalLinkIdentity(
    val deviceId: String,
    val deviceName: String,
    val identity: LinkIdentity,
) {
    fun toDevice(version: String = APP_VERSION): LinkDevice = LinkDevice(
        id = deviceId,
        name = deviceName,
        platform = "android",
        version = version,
    )

    companion object {
        const val APP_VERSION = "0.1.0"
    }
}

/** Per-device identity persisted in app-private storage; generated on first use. */
class LinkIdentityStore(context: Context) {
    private val directory = File(context.applicationContext.filesDir, "link/identity")
    private val certFile = File(directory, "cert.der")
    private val keyFile = File(directory, "key.pk8")
    private val metaFile = File(directory, "meta.json")

    @Synchronized
    fun loadOrCreate(): LocalLinkIdentity {
        loadExisting()?.let { return it }
        return createNew()
    }

    private fun loadExisting(): LocalLinkIdentity? {
        return try {
            if (!certFile.isFile || !keyFile.isFile || !metaFile.isFile) return null
            val meta = Json.parse(metaFile.readText()).obj("identity meta")
            val id = meta.requireString("id")
            val name = meta.optString("name")?.takeIf { it.isNotBlank() } ?: defaultDeviceName()
            val algorithm = meta.optString("key_algorithm") ?: "EC"
            val expectedFingerprint = meta.optString("fingerprint")
            val identity = LinkCrypto.restoreIdentity(keyFile.readBytes(), algorithm, certFile.readBytes())
            identity.certificate.checkValidity()
            if (expectedFingerprint != null && LinkCrypto.normalizeFingerprint(expectedFingerprint) != identity.fingerprint) {
                return null
            }
            if (id.isBlank()) return null
            LocalLinkIdentity(id, name, identity)
        } catch (_: Exception) {
            null
        }
    }

    private fun createNew(): LocalLinkIdentity {
        directory.mkdirs()
        val id = UUID.randomUUID().toString()
        val name = defaultDeviceName()
        val identity = LinkCrypto.generateIdentity("Clopsie ${id.take(8)}")
        certFile.writeBytes(identity.certDer)
        keyFile.writeBytes(identity.privateKey.encoded)
        val meta = buildJson {
            put("id", id)
            put("name", name)
            put("key_algorithm", identity.privateKey.algorithm)
            put("fingerprint", identity.fingerprint)
            put("created_at_ms", jsonLong(System.currentTimeMillis()))
        }
        AtomicFiles.writeAtomic(metaFile, Json.stringify(meta, pretty = true))
        return LocalLinkIdentity(id, name, identity)
    }

    private fun defaultDeviceName(): String {
        val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
        val model = Build.MODEL?.trim().orEmpty()
        val combined = when {
            model.isBlank() -> manufacturer
            manufacturer.isBlank() || model.startsWith(manufacturer, ignoreCase = true) -> model
            else -> "$manufacturer $model"
        }.trim()
        return combined.take(60).ifBlank { "Android device" }
    }
}

@Immutable
data class PairedPeer(
    val id: String,
    val name: String,
    val platform: String,
    val version: String,
    val fingerprint: String,
    val host: String? = null,
    val port: Int? = null,
    val pairedAtMs: Long = 0L,
    val lastTransport: String? = null,
) {
    fun endpointLabel(): String {
        val h = host
        val p = port
        return if (!h.isNullOrBlank() && p != null) "$h:$p" else "No saved address"
    }
}

class LinkPeerStore(private val file: File) {
    constructor(context: Context) : this(File(context.applicationContext.filesDir, "link/peers.json"))

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val loadLock = Any()

    @Volatile
    private var loadedOnce = false

    private val _peers = MutableStateFlow<List<PairedPeer>>(emptyList())
    val peers: StateFlow<List<PairedPeer>> = _peers.asStateFlow()

    init {
        scope.launch { ensureLoadedBlocking() }
    }

    internal fun ensureLoadedBlocking() {
        if (loadedOnce) return
        synchronized(loadLock) {
            if (loadedOnce) return
            _peers.value = read()
            loadedOnce = true
        }
    }

    @Synchronized
    fun upsert(peer: PairedPeer) {
        ensureLoadedBlocking()
        val normalized = peer.copy(fingerprint = LinkCrypto.normalizeFingerprint(peer.fingerprint))
        val next = _peers.value
            .filterNot { it.fingerprint == normalized.fingerprint || it.id == normalized.id }
            .plus(normalized)
            .sortedBy { it.name.lowercase() }
        _peers.value = next
        persist(next)
    }

    @Synchronized
    fun updateEndpoint(peerId: String, host: String, port: Int, transport: String?) {
        ensureLoadedBlocking()
        val next = _peers.value.map { peer ->
            if (peer.id == peerId) {
                peer.copy(host = host, port = port, lastTransport = transport ?: peer.lastTransport)
            } else {
                peer
            }
        }
        _peers.value = next
        persist(next)
    }

    @Synchronized
    fun remove(peerId: String) {
        ensureLoadedBlocking()
        val next = _peers.value.filterNot { it.id == peerId }
        _peers.value = next
        persist(next)
    }

    fun findByFingerprint(fingerprint: String): PairedPeer? {
        ensureLoadedBlocking()
        val normalized = LinkCrypto.normalizeFingerprint(fingerprint)
        return _peers.value.firstOrNull { it.fingerprint == normalized }
    }

    fun findById(id: String): PairedPeer? {
        ensureLoadedBlocking()
        return _peers.value.firstOrNull { it.id == id }
    }

    private fun persist(peers: List<PairedPeer>) {
        try {
            val array = jsonArr(peers.map { peer ->
                buildJson {
                    put("id", peer.id)
                    put("name", peer.name)
                    put("platform", peer.platform)
                    put("version", peer.version)
                    put("fingerprint", peer.fingerprint)
                    peer.host?.let { put("host", it) }
                    peer.port?.let { put("port", it) }
                    put("paired_at_ms", jsonLong(peer.pairedAtMs))
                    peer.lastTransport?.let { put("last_transport", it) }
                }
            })
            AtomicFiles.writeAtomic(file, Json.stringify(array, pretty = true))
        } catch (_: Exception) {
            // Keeping the in-memory list is still useful for this session.
        }
    }

    private fun read(): List<PairedPeer> = try {
        AtomicFiles.readWithBackup(file) { text -> parsePeers(text) } ?: emptyList()
    } catch (_: Exception) {
        emptyList()
    }

    private fun parsePeers(text: String): List<PairedPeer> {
        return Json.parse(text).arr("peers").items.map { item ->
            val obj = item.obj("peer")
            PairedPeer(
                id = obj.requireString("id"),
                name = obj.requireString("name"),
                platform = obj.optString("platform") ?: "unknown",
                version = obj.optString("version") ?: "unknown",
                fingerprint = LinkCrypto.normalizeFingerprint(obj.requireString("fingerprint")),
                host = obj.optString("host"),
                port = obj.optLong("port")?.toInt(),
                pairedAtMs = obj.optLong("paired_at_ms") ?: 0L,
                lastTransport = obj.optString("last_transport"),
            )
        }
    }
}
