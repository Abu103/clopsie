package org.clopsie.app.link

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import androidx.compose.runtime.Immutable

@Immutable
data class DiscoveredPeer(
    val deviceId: String,
    val name: String,
    val fingerprint: String,
    val host: String,
    val port: Int,
    val serviceName: String,
    val lastSeenMs: Long,
)

interface LinkNsdCallbacks {
    fun onPeerDiscovered(peer: DiscoveredPeer)
    fun onPeerLost(serviceName: String)
    fun onNsdIssue(message: String)
}

/**
 * mDNS service registration and discovery using Android NSD. The service name
 * is `_clopsie-link._tcp` with TXT records v, id, name, fp per the contract.
 */
@Suppress("DEPRECATION")
class LinkNsdDiscovery(
    context: Context,
    private val callbacks: LinkNsdCallbacks,
) {
    private val appContext = context.applicationContext
    private val manager: NsdManager? =
        appContext.getSystemService(Context.NSD_SERVICE) as? NsdManager

    private var registrationListener: NsdManager.RegistrationListener? = null
    private var discoveryListener: NsdManager.DiscoveryListener? = null

    // Written on the caller thread, read by NSD binder callbacks: volatile so a
    // stop is seen before the next resolve/register decision (issue #53, finding 6).
    @Volatile
    private var running = false
    private var registeredName = ""

    private val resolveLock = Any()
    private val resolvedNames = HashSet<String>()
    private val resolvingNames = HashSet<String>()

    fun start(deviceId: String, deviceName: String, port: Int, fingerprint: String) {
        val nsd = manager
        if (nsd == null) {
            callbacks.onNsdIssue("mDNS is unavailable on this device; ADB and manual host:port still work.")
            return
        }
        if (running) return
        running = true
        try {
            register(nsd, deviceId, deviceName, port, fingerprint)
        } catch (error: Exception) {
            callbacks.onNsdIssue("mDNS registration failed: ${error.message ?: error.javaClass.simpleName}")
        }
        try {
            discover(nsd, deviceId)
        } catch (error: Exception) {
            callbacks.onNsdIssue("mDNS discovery failed: ${error.message ?: error.javaClass.simpleName}")
        }
    }

    fun stop() {
        if (!running) return
        running = false
        val nsd = manager
        try {
            registrationListener?.let { nsd?.unregisterService(it) }
        } catch (_: Exception) {
            // ignore
        }
        try {
            discoveryListener?.let { nsd?.stopServiceDiscovery(it) }
        } catch (_: Exception) {
            // ignore
        }
        registrationListener = null
        discoveryListener = null
        synchronized(resolveLock) {
            resolvedNames.clear()
            resolvingNames.clear()
        }
    }

    private fun register(
        nsd: NsdManager,
        deviceId: String,
        deviceName: String,
        port: Int,
        fingerprint: String,
    ) {
        val info = NsdServiceInfo().apply {
            serviceName = "clopsie-${deviceId.take(8)}"
            serviceType = LinkProtocol.MDNS_SERVICE_TYPE
            this.port = port
            setAttribute("v", LinkProtocol.VERSION.toString())
            setAttribute("id", deviceId)
            setAttribute("name", deviceName.take(60))
            setAttribute("fp", fingerprint)
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {
                registeredName = serviceInfo.serviceName ?: ""
            }

            override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                callbacks.onNsdIssue(
                    "mDNS registration failed ($errorCode); ADB and manual host:port still work.",
                )
            }

            override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) = Unit

            override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) = Unit
        }
        registrationListener = listener
        nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
    }

    private fun discover(nsd: NsdManager, localDeviceId: String) {
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) = Unit

            override fun onServiceFound(service: NsdServiceInfo) {
                val serviceName = service.serviceName ?: return
                if (serviceName == registeredName) return
                synchronized(resolveLock) {
                    if (!running || !resolvedNames.add(serviceName) || !resolvingNames.add(serviceName)) return
                }
                try {
                    nsd.resolveService(service, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                            synchronized(resolveLock) {
                                resolvedNames.remove(serviceName)
                                resolvingNames.remove(serviceName)
                            }
                        }

                        override fun onServiceResolved(resolved: NsdServiceInfo) {
                            synchronized(resolveLock) {
                                resolvingNames.remove(serviceName)
                            }
                            val attributes: Map<String, ByteArray> = resolved.attributes ?: emptyMap()
                            val version = attributes["v"]?.toString(Charsets.UTF_8)
                            val id = attributes["id"]?.toString(Charsets.UTF_8)
                            val name = attributes["name"]?.toString(Charsets.UTF_8)
                            val fingerprint = attributes["fp"]?.toString(Charsets.UTF_8)
                            val host = resolved.host?.hostAddress
                            val port = resolved.port
                            if (version != LinkProtocol.VERSION.toString()) return
                            if (id.isNullOrBlank() || fingerprint.isNullOrBlank()) return
                            if (host.isNullOrBlank() || port !in 1..65535) return
                            if (id == localDeviceId) return
                            callbacks.onPeerDiscovered(
                                DiscoveredPeer(
                                    deviceId = id,
                                    name = name?.takeIf { it.isNotBlank() } ?: resolved.serviceName ?: "Clopsie peer",
                                    fingerprint = LinkCrypto.normalizeFingerprint(fingerprint),
                                    host = host,
                                    port = port,
                                    serviceName = resolved.serviceName ?: serviceName,
                                    lastSeenMs = System.currentTimeMillis(),
                                ),
                            )
                        }
                    })
                } catch (error: Exception) {
                    synchronized(resolveLock) {
                        resolvedNames.remove(serviceName)
                        resolvingNames.remove(serviceName)
                    }
                    callbacks.onNsdIssue("mDNS resolve failed: ${error.message ?: error.javaClass.simpleName}")
                }
            }

            override fun onServiceLost(service: NsdServiceInfo) {
                val serviceName = service.serviceName ?: return
                synchronized(resolveLock) {
                    resolvedNames.remove(serviceName)
                    resolvingNames.remove(serviceName)
                }
                callbacks.onPeerLost(serviceName)
            }

            override fun onDiscoveryStopped(serviceType: String) = Unit

            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                callbacks.onNsdIssue(
                    "mDNS discovery could not start ($errorCode); use ADB or manual host:port.",
                )
            }

            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
        }
        discoveryListener = listener
        nsd.discoverServices(LinkProtocol.MDNS_SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
    }
}
