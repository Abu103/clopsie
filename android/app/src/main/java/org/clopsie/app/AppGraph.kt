package org.clopsie.app

import android.content.Context
import android.util.Log
import androidx.compose.runtime.Stable
import org.clopsie.app.ai.AiClient
import org.clopsie.app.ai.ApiKeyStore
import org.clopsie.app.ai.CatalogRepository
import org.clopsie.app.ai.ProviderConfigStore
import java.io.File
import org.clopsie.app.agentbridge.AndroidJpegEncoder
import org.clopsie.app.agentbridge.BridgeAuditLog
import org.clopsie.app.agentbridge.BridgeConsentStore
import org.clopsie.app.agentbridge.BridgeDisclaimerStore
import org.clopsie.app.agentbridge.BridgeRuntime
import org.clopsie.app.agentbridge.BridgeTrust
import org.clopsie.app.bridge.BridgeManager
import org.clopsie.app.interactions.InteractionCaptureRuntime
import org.clopsie.app.link.LinkRuntime
import org.clopsie.app.link.LocalLinkIdentity
import org.clopsie.app.link.PairedPeer
import org.clopsie.app.privilege.PrivilegeManager
import org.clopsie.app.privilege.RootDetectionProbes
import org.clopsie.app.recording.RecordingStateStore
import org.clopsie.app.recording.RecordingStore
import org.clopsie.app.settings.SettingsStore

/**
 * Lazily constructed app-wide state shared by the UI and services.
 * Stores never touch disk, Keystore, or sockets in their constructors; they load
 * and persist on Dispatchers.IO and publish immutable StateFlow snapshots.
 */
@Stable
class AppGraph private constructor(context: Context) {
    val appContext: Context = context.applicationContext
    val recordingState: RecordingStateStore = RecordingStateStore()
    val recordingStore: RecordingStore by lazy { RecordingStore.get(appContext) }
    val settings: SettingsStore by lazy { SettingsStore(appContext) }
    val catalog: CatalogRepository by lazy { CatalogRepository(appContext) }
    val providerConfig: ProviderConfigStore by lazy { ProviderConfigStore(appContext) }
    val apiKeys: ApiKeyStore by lazy { ApiKeyStore(appContext) }
    val aiClient: AiClient by lazy { AiClient() }
    val link: LinkRuntime by lazy { LinkRuntime.get(appContext) }
    val privilege: PrivilegeManager by lazy { PrivilegeManager.get(appContext) }
    val bridge: BridgeManager by lazy { BridgeManager(appContext, privilege) }
    val rootProbes: RootDetectionProbes by lazy { RootDetectionProbes(appContext) }
    val interactions: InteractionCaptureRuntime by lazy {
        InteractionCaptureRuntime(appContext, privilege)
    }

    /**
     * The Agent Bridge coordinator. It reuses the Link identity and paired-peer
     * store through read-only accessors, and Link's forgetPeer closes its live
     * sessions through the registered listener.
     */
    val agentBridge: BridgeRuntime by lazy {
        BridgeRuntime(
            trust = object : BridgeTrust {
                override fun localIdentity(): LocalLinkIdentity? = link.bridgeIdentity()
                override fun pairedPeer(fingerprint: String): PairedPeer? = link.bridgePairedPeer(fingerprint)
            },
            jpegEncoder = AndroidJpegEncoder(),
            // Per-peer remote-control consent (default off), the misuse
            // disclaimer acknowledgement (default not acknowledged), and the
            // bounded action audit live in app-private storage (issue #60).
            consent = BridgeConsentStore(File(appContext.filesDir, "agentbridge/control-consent.json")),
            disclaimer = BridgeDisclaimerStore(File(appContext.filesDir, "agentbridge/misuse-disclaimer.json")),
            audit = BridgeAuditLog(File(appContext.filesDir, "agentbridge/audit.jsonl")),
            onLog = { message -> Log.i(AGENT_BRIDGE_LOG_TAG, message) },
        ).also { runtime ->
            link.setBridgePeerForgottenListener { fingerprint -> runtime.closePeerConnections(fingerprint) }
        }
    }

    companion object {
        private const val AGENT_BRIDGE_LOG_TAG = "ClopsieAgentBridge"

        @Volatile
        private var instance: AppGraph? = null

        fun get(context: Context): AppGraph =
            instance ?: synchronized(this) {
                instance ?: AppGraph(context.applicationContext).also { instance = it }
            }
    }
}
