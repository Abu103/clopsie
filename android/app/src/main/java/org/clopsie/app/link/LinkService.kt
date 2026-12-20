package org.clopsie.app.link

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
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.clopsie.app.MainActivity
import org.clopsie.app.R
import kotlin.concurrent.thread

/**
 * Optional foreground "available nearby" service with a persistent
 * notification. Reachability is best-effort: the listener runs while this
 * service is alive, and battery restrictions may pause it.
 */
class LinkService : Service() {
    private val runtime: LinkRuntime by lazy { LinkRuntime.get(this) }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var stopRequested = false

    private val lifecycle = LinkServiceLifecycle(object : LinkServiceHost {
        override fun markTimedOut(message: String) {
            runtime.onServiceTimeout(message)
        }

        override fun stopEngineAsync() {
            stopRequested = true
            thread(name = "clopsie-link-timeout-stop", isDaemon = true) {
                try {
                    runtime.stopEngine()
                } catch (_: Exception) {
                    // Best effort during timeout teardown.
                }
            }
        }

        override fun stopForegroundAndSelf() {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
                // service may already be detached
            }
            stopSelf()
        }
    })

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            lifecycle.onStopRequested()
            stopRequested = true
            scope.launch {
                try {
                    runtime.stopEngine()
                } finally {
                    // Always leave the foreground, even if stopping the engine throws.
                    mainHandler.post {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                        stopSelf()
                    }
                }
            }
            return START_NOT_STICKY
        }
        if (lifecycle.onStartCommand(intentPresent = intent != null) == LinkServiceStartDecision.STOP) {
            // Sticky restart without user intent: never resume listening silently.
            stopRequested = true
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
                // service may not be in the foreground
            }
            stopSelf()
            return START_NOT_STICKY
        }
        stopRequested = false
        startForegroundCompat(buildNotification("Starting Link listener on port ${LinkProtocol.DEFAULT_PORT}…"))
        // Engine startup binds sockets, reads identity files and queries network interfaces; keep it
        // off the main thread and report the outcome back to the service lifecycle.
        scope.launch {
            val started = runtime.startEngine()
            if (stopRequested) {
                if (started) runtime.stopEngine()
                mainHandler.post {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
                return@launch
            }
            mainHandler.post {
                if (started && !stopRequested) {
                    notifyListening(runtime.notificationText())
                } else {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        return START_NOT_STICKY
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

    @RequiresApi(Build.VERSION_CODES.VANILLA_ICE_CREAM)
    override fun onTimeout(startId: Int, fgsType: Int) {
        lifecycle.onTimeout()
    }

    override fun onDestroy() {
        lifecycle.onStopRequested()
        stopRequested = true
        // The service scope must not outlive the service: a pending start/stop
        // launch would keep running after onDestroy (issue #53, finding 7).
        scope.cancel()
        thread(name = "clopsie-link-stop", isDaemon = true) {
            try {
                runtime.stopEngine()
            } catch (_: Exception) {
                // Best effort during teardown.
            }
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun buildNotification(text: String): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, LinkService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val detail = "$text. Reachability is best-effort: the phone answers while this foreground service runs; " +
            "battery restrictions or Doze may pause discovery and transfers. Android 15+ stops dataSync services " +
            "after about six hours; Clopsie stops cleanly and asks you to start it again."
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_clopsie)
            .setContentTitle("Clopsie Link is available nearby")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(detail))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentIntent)
            .addAction(0, "Stop", stopIntent)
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
            "Clopsie Link",
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.description = "Keeps Clopsie reachable to paired devices while you choose."
        manager.createNotificationChannel(channel)
    }

    companion object {
        const val ACTION_START = "org.clopsie.app.action.LINK_START"
        const val ACTION_STOP = "org.clopsie.app.action.LINK_STOP"
        private const val CHANNEL_ID = "clopsie_link"
        private const val NOTIFICATION_ID = 2001

        fun start(context: Context) {
            val intent = Intent(context, LinkService::class.java).setAction(ACTION_START)
            context.startForegroundService(intent)
        }

        fun stop(context: Context) {
            val intent = Intent(context, LinkService::class.java).setAction(ACTION_STOP)
            try {
                context.startService(intent)
            } catch (_: Exception) {
                context.stopService(Intent(context, LinkService::class.java))
            }
        }
    }
}
