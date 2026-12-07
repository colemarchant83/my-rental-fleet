package expo.modules.uploadservice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class UploadService : Service() {
  private var wakeLock: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    try {
      startInForeground(notification())
      holdWakeLock()
    } catch (_: Exception) {
      try {
        val fallback = if (Build.VERSION.SDK_INT >= 26) {
          Notification.Builder(this, "uploads")
        } else {
          @Suppress("DEPRECATION")
          Notification.Builder(this)
        }
        startInForeground(
          fallback
            .setContentTitle("My Rental Fleet")
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .build()
        )
      } catch (_: Exception) {
        stopSelf()
      }
    }
    return START_NOT_STICKY
  }

  private fun startInForeground(notification: Notification) {
    if (Build.VERSION.SDK_INT >= 34) {
      startForeground(42, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      startForeground(42, notification)
    }
  }

  private fun holdWakeLock() {
    val manager = getSystemService(POWER_SERVICE) as PowerManager
    val lock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "myrentalfleet:upload")
    lock.setReferenceCounted(false)
    lock.acquire(45 * 60 * 1000L)
    wakeLock = lock
  }

  override fun onDestroy() {
    wakeLock?.let { if (it.isHeld) it.release() }
    wakeLock = null
    if (Build.VERSION.SDK_INT >= 24) {
      stopForeground(STOP_FOREGROUND_REMOVE)
    } else {
      @Suppress("DEPRECATION")
      stopForeground(true)
    }
    super.onDestroy()
  }

  private fun notification(): Notification {
    val channelId = "uploads"
    if (Build.VERSION.SDK_INT >= 26) {
      val manager = getSystemService(NotificationManager::class.java)
      val channel = NotificationChannel(channelId, "Uploads", NotificationManager.IMPORTANCE_LOW)
      channel.description = "Shows while inspection files are uploading"
      manager.createNotificationChannel(channel)
    }
    val builder = if (Build.VERSION.SDK_INT >= 26) {
      Notification.Builder(this, channelId)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    return builder
      .setContentTitle("My Rental Fleet")
      .setContentText("Uploading inspection files. You can leave the app.")
      .setSmallIcon(android.R.drawable.stat_sys_upload)
      .setOngoing(true)
      .build()
  }
}

class UploadServiceModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("UploadService")

    Function("start") {
      val context = appContext.reactContext
      if (context != null) {
        try {
          val intent = Intent(context, UploadService::class.java)
          if (Build.VERSION.SDK_INT >= 26) {
            context.startForegroundService(intent)
          } else {
            context.startService(intent)
          }
        } catch (_: Exception) {
        }
      }
      null
    }

    Function("stop") {
      val context = appContext.reactContext
      if (context != null) {
        try {
          context.stopService(Intent(context, UploadService::class.java))
        } catch (_: Exception) {
        }
      }
      null
    }
  }
}
