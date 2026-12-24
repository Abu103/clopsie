package org.clopsie.app.agentbridge

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.clopsie.app.AppGraph
import org.clopsie.app.MainActivity
import org.clopsie.app.R
import org.clopsie.app.interactions.InteractionAccessibilityService
import kotlin.concurrent.thread

/**
 * Optional foreground service owning the Agent Bridge TLS listener on port
 * 47924, mirroring the LinkService lifecycle (own small helper; LinkService is
 * not refactored): persistent notification with a Stop action, START_NOT_STICKY,
 * and no silent resume after an OS kill or the Android 15+ dataSync limit.
 *
 * Start conditions, all required: the Agent Bridge setting on and the
 * accessibility service enabled at start time. Starting this service never
 * enables accessibility by itself.
 */
class AgentBridgeService : Service() {
    private val runtime: BridgeRuntime by lazy { AppGraph.get(this).agentBridge }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var stopRequested = false

    @Volatile
    private var foregroundActive = false

    private var stateCollector: Job? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        startStateCollector()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopRequested = true
            scope.launch {
                try {
                    // Stop ends live sessions and turns per-peer control consent
                    // off, then stops the listener (issue #60).
                    runtime.stopControl()
                    runtime.stopListening()
                } finally {
                    foregroundActive = false
                    // Always leave the foreground, even if stopping throws.
                    mainHandler.post {
                        try {
                            stopForeground(STOP_FOREGROUND_REMOVE)
                        } catch (_: Exception) {
                            // service may already be detached
                        }
                        stopSelf()
                    }
                }
            }
            return START_NOT_STICKY
        }
        // Started with startForegroundService: the platform requires
        // startForeground within about five seconds on every path, including
        // paths that stop the service again (otherwise
        // ForegroundServiceDidNotStartInTimeException). So go foreground first,
        // then decide.
        startForegroundCompat(
            buildNotification("Starting the Agent Bridge listener on port ${BridgeProtocol.DEFAULT_PORT}…"),
        )
        foregroundActive = true
        // Start conditions, all required (design section 3.1).
        val graph = AppGraph.get(this)
        val settingEnabled = graph.settings.settings.value.agentBridgeEnabled
        if (!settingEnabled) {
            stopQuietly()
            return START_NOT_STICKY
        }
        if (!InteractionAccessibilityService.isEnabled(this)) {
            // The listener never runs without the accessibility service.
            stopQuietly()
            return START_NOT_STICKY
        }
        stopRequested = false
        // Startup binds the TLS socket and loads the Link identity; keep it off
        // the main thread and report the outcome back to the lifecycle.
        scope.launch {
            val started = runtime.startListening()
            if (stopRequested) {
                if (started) runtime.stopListening()
                mainHandler.post {
                    foregroundActive = false
                    try {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                    } catch (_: Exception) {
                        // service may not be in the foreground
                    }
                    stopSelf()
                }
                return@launch
            }
            mainHandler.post {
                if (started && !stopRequested) {
                    notifyListening(runtime.notificationText())
                } else {
                    foregroundActive = false
                    try {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                    } catch (_: Exception) {
                        // service may not be in the foreground
                    }
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
    }

    private fun stopQuietly() {
        thread(name = "clopsie-bridge-stop", isDaemon = true) {
            try {
                runtime.stopListening()
            } catch (_: Exception) {
                // Best effort during teardown.
            }
        }
        mainHandler.post {
            foregroundActive = false
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
                // service may not be in the foreground
            }
            stopSelf()
        }
    }

    /** Android 15+ dataSync limit: stop cleanly, never resume silently. */
    @RequiresApi(Build.VERSION_CODES.VANILLA_ICE_CREAM)
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopRequested = true
        foregroundActive = false
        thread(name = "clopsie-bridge-timeout-stop", isDaemon = true) {
            try {
                runtime.stopListening()
            } catch (_: Exception) {
                // Best effort during timeout teardown.
            }
        }
        mainHandler.post {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
                // service may already be detached
            }
            stopSelf()
        }
    }

    override fun onDestroy() {
        stopRequested = true
        foregroundActive = false
        stateCollector?.cancel()
        stateCollector = null
        // The service scope must not outlive the service: a pending start/stop
        // launch would keep running after onDestroy (issue #53, finding 7).
        scope.cancel()
        thread(name = "clopsie-bridge-stop", isDaemon = true) {
            try {
                runtime.stopListening()
            } catch (_: Exception) {
                // Best effort during teardown.
            }
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    /**
     * Keeps the persistent notification in sync with the controlling peer
     * (issue #60): when a consented peer connects or subscribes, the title and
     * text switch to the visible controlling indicator; when the session ends
     * they return to the listening copy.
     */
    private fun startStateCollector() {
        stateCollector = scope.launch {
            runtime.state.collect { state ->
                if (stopRequested || !foregroundActive) return@collect
                if (state.listening || state.controllingPeerName != null) {
                    val text = runtime.notificationText()
                    mainHandler.post {
                        if (!stopRequested && foregroundActive) notifyListening(text)
                    }
                }
            }
        }
    }

    @SuppressLint("NotificationPermission")
    private fun notifyListening(text: String) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        try {
            manager.notify(NOTIFICATION_ID, buildNotification(text))
        } catch (_: Exception) {
            // Notification permission may be denied; the service still listens.
        }
    }

    private fun buildNotification(text: String): Notification {
        val controllingPeer = runtime.state.value.controllingPeerName
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, AgentBridgeService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val detail = runtime.notificationDetail()
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_clopsie)
            .setContentTitle(BridgeNotificationPolicy.title(controllingPeer))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(detail))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentIntent)
            .addAction(0, BridgeNotificationPolicy.actionLabel(controllingPeer), stopIntent)
            .build()
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Clopsie Agent Bridge",
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.description = "Keeps the Agent Bridge listener alive while you choose."
        manager.createNotificationChannel(channel)
    }

    companion object {
        const val ACTION_START = "org.clopsie.app.action.AGENT_BRIDGE_START"
        const val ACTION_STOP = "org.clopsie.app.action.AGENT_BRIDGE_STOP"
        private const val CHANNEL_ID = "clopsie_agent_bridge"
        private const val NOTIFICATION_ID = 2002

        fun start(context: Context) {
            val intent = Intent(context, AgentBridgeService::class.java).setAction(ACTION_START)
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, AgentBridgeService::class.java).setAction(ACTION_STOP)
            try {
                context.startService(intent)
            } catch (_: Exception) {
                context.stopService(Intent(context, AgentBridgeService::class.java))
            }
        }
    }
}