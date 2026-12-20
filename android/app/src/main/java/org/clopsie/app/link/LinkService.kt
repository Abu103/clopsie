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
import kotlinx.coroutines.Job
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

    private var offerCollector: Job? = null
    private val offerLock = Any()
    private val postedOfferIds = HashSet<Int>()
    private var offerNotificationsStopped = false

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
        createChannels()
        startOfferCollector()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == ACTION_OFFER_ACCEPT || action == ACTION_OFFER_REJECT) {
            // Resolve through the same broker the dialog uses; a stale tap after
            // expiry is a no-op and must never start the engine.
            val transferId = intent?.getStringExtra(EXTRA_TRANSFER_ID)
            if (transferId != null) {
                val accept = action == ACTION_OFFER_ACCEPT
                scope.launch {
                    try {
                        runtime.resolveIncomingOffer(transferId, accept)
                    } catch (_: Exception) {
                        // The offer is already gone; the action is best effort.
                    }
                }
            }
            // A tap after process death can revive the service with no engine
            // behind it: never leave that empty shell running.
            if (!runtime.isServerActive()) stopSelf()
            return START_NOT_STICKY
        }
        if (action == ACTION_STOP) {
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

    /**
     * Mirrors pending offers into alerts. The diff is pure policy; this only
     * executes it. Tracked ids are cancelled again in onDestroy because the
     * collector can be cancelled before it observes the final empty list.
     */
    private fun startOfferCollector() {
        offerCollector = scope.launch {
            var previous = emptyList<PendingIncomingOffer>()
            runtime.state.collect { state ->
                val plan = planOfferNotifications(previous, state.pendingOffers)
                previous = state.pendingOffers
                plan.post.forEach(::notifyOffer)
                plan.cancelIds.forEach(::cancelOfferNotification)
            }
        }
    }

    @SuppressLint("NotificationPermission")
    private fun notifyOffer(offer: PendingIncomingOffer) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val id = offerNotificationId(offer.transferId)
        synchronized(offerLock) {
            if (offerNotificationsStopped) return
            try {
                manager.notify(id, buildOfferNotification(offer, id))
                postedOfferIds.add(id)
            } catch (_: Exception) {
                // Notification permission may be denied; the in-app surfaces still work.
            }
        }
    }

    private fun cancelOfferNotification(id: Int) {
        synchronized(offerLock) {
            try {
                getSystemService(NotificationManager::class.java)?.cancel(id)
            } catch (_: Exception) {
                // A denied permission or missing manager never stops the listener.
            }
            postedOfferIds.remove(id)
        }
    }

    private fun stopOfferNotifications() {
        synchronized(offerLock) {
            offerNotificationsStopped = true
            val manager = getSystemService(NotificationManager::class.java)
            for (id in postedOfferIds) {
                try {
                    manager?.cancel(id)
                } catch (_: Exception) {
                    // Best effort during teardown.
                }
            }
            postedOfferIds.clear()
        }
    }

    private fun buildOfferNotification(offer: PendingIncomingOffer, id: Int): Notification {
        // PendingIntent equality ignores extras, so every offer and every action
        // needs its own request code or they clobber each other.
        val contentIntent = PendingIntent.getActivity(
            this,
            id + 2,
            Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(MainActivity.EXTRA_OPEN_LINK, offer.transferId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val acceptIntent = PendingIntent.getService(
            this,
            id,
            Intent(this, LinkService::class.java)
                .setAction(ACTION_OFFER_ACCEPT)
                .putExtra(EXTRA_TRANSFER_ID, offer.transferId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val rejectIntent = PendingIntent.getService(
            this,
            id + 1,
            Intent(this, LinkService::class.java)
                .setAction(ACTION_OFFER_REJECT)
                .putExtra(EXTRA_TRANSFER_ID, offer.transferId),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_OFFERS_ID)
            .setSmallIcon(R.drawable.ic_stat_clopsie)
            .setContentTitle(offerNotificationTitle(offer))
            .setContentText(offerNotificationText(offer))
            .setContentIntent(contentIntent)
            .setAutoCancel(true)
            .addAction(0, "Accept", acceptIntent)
            .addAction(0, "Reject", rejectIntent)
            .build()
    }

    @RequiresApi(Build.VERSION_CODES.VANILLA_ICE_CREAM)
    override fun onTimeout(startId: Int, fgsType: Int) {
        lifecycle.onTimeout()
    }

    override fun onDestroy() {
        lifecycle.onStopRequested()
        stopRequested = true
        // Cancel the collector and every tracked alert before the scope dies:
        // the diff may never observe the final empty offer list.
        offerCollector?.cancel()
        offerCollector = null
        stopOfferNotifications()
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

    private fun createChannels() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val serviceChannel = NotificationChannel(
            CHANNEL_ID,
            "Clopsie Link",
            NotificationManager.IMPORTANCE_LOW,
        )
        serviceChannel.description = "Keeps Clopsie reachable to paired devices while you choose."
        manager.createNotificationChannel(serviceChannel)
        // Offers must not ride the silent service channel or they never
        // surface as heads-up alerts.
        val offersChannel = NotificationChannel(
            CHANNEL_OFFERS_ID,
            "Incoming Link files",
            NotificationManager.IMPORTANCE_HIGH,
        )
        offersChannel.description = "Files offered by paired devices. Nothing is saved until you accept."
        manager.createNotificationChannel(offersChannel)
    }

    companion object {
        const val ACTION_START = "org.clopsie.app.action.LINK_START"
        const val ACTION_STOP = "org.clopsie.app.action.LINK_STOP"
        const val ACTION_OFFER_ACCEPT = "org.clopsie.app.action.LINK_OFFER_ACCEPT"
        const val ACTION_OFFER_REJECT = "org.clopsie.app.action.LINK_OFFER_REJECT"
        const val EXTRA_TRANSFER_ID = "org.clopsie.app.extra.TRANSFER_ID"
        private const val CHANNEL_ID = "clopsie_link"
        private const val CHANNEL_OFFERS_ID = "clopsie_link_offers"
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
