package org.clopsie.app.bridge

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
import android.os.IBinder
import androidx.core.app.NotificationCompat
import org.clopsie.app.AppGraph
import org.clopsie.app.MainActivity
import org.clopsie.app.R

/**
 * Foreground service that owns the visible privileged bridge session and its
 * persistent Stop bridge action. Stopping the service closes the socket, which
 * also makes the broker run its shutdown path.
 */
class BridgeService : Service() {
    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        return when (intent.action) {
            ACTION_START -> {
                val label = intent.getStringExtra(EXTRA_LABEL) ?: "Privileged bridge"
                startForegroundCompat(buildNotification(label))
                START_NOT_STICKY
            }
            ACTION_STOP -> {
                AppGraph.get(this).bridge.stop()
                try {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                } catch (_: Exception) {
                    // ignore
                }
                stopSelf()
                START_NOT_STICKY
            }
            else -> {
                stopSelf()
                START_NOT_STICKY
            }
        }
    }

    override fun onDestroy() {
        try {
            AppGraph.get(this).bridge.onServiceDestroyed()
        } catch (_: Exception) {
            // ignore
        }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Privileged bridge",
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.description = "Shows while the Clopsie privileged bridge is active, with a Stop bridge action."
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(label: String): Notification {
        val contentIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(
                Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP,
            ),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            4,
            Intent(this, BridgeService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_clopsie)
            .setContentTitle("Privileged bridge active")
            .setContentText(label)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentIntent)
            .addAction(0, "Stop bridge", stopIntent)
            .build()
    }

    @SuppressLint("NotificationPermission")
    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    companion object {
        const val ACTION_START = "org.clopsie.app.action.BRIDGE_START"
        const val ACTION_STOP = "org.clopsie.app.action.BRIDGE_STOP"
        const val EXTRA_LABEL = "label"
        private const val CHANNEL_ID = "clopsie_bridge"
        private const val NOTIFICATION_ID = 1003

        fun start(context: Context, label: String) {
            val intent = Intent(context, BridgeService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_LABEL, label)
            }
            try {
                context.startForegroundService(intent)
            } catch (_: Exception) {
                // If the OS refuses FGS start, the bridge session still stops on app death.
            }
        }

        fun stop(context: Context) {
            try {
                context.stopService(Intent(context, BridgeService::class.java))
            } catch (_: Exception) {
                // ignore
            }
        }
    }
}
