package expo.modules.t3termuxbridge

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
import java.util.concurrent.atomic.AtomicReference

/**
 * Keeps a lightweight lifecycle anchor while T3 Code runs so Android invokes [onTaskRemoved]
 * when the user swipes the app away from Recents, dispatching Termux's RUN_COMMAND stop script.
 */
class TermuxLifecycleService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_DISARM -> {
        armedStopRequest.set(null)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_STOP_NOW -> {
        dispatchStopIfArmed(applicationContext)
        stopSelf()
        return START_NOT_STICKY
      }
      else -> {
        extractRequest(intent)?.let { armedStopRequest.set(it) }
        if (armedStopRequest.get() == null) {
          stopSelf()
          return START_NOT_STICKY
        }
        promoteToQuietForeground()
        return START_NOT_STICKY
      }
    }
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    dispatchStopIfArmed(applicationContext)
    stopSelf()
    super.onTaskRemoved(rootIntent)
  }

  private fun promoteToQuietForeground() {
    ensureNotificationChannel(this)
    val notification = buildNotification(this)
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        startForeground(
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (_: Exception) {
      // Keep running as a regular started service if foreground promotion is restricted.
    }
  }

  companion object {
    const val ACTION_ARM = "expo.modules.t3termuxbridge.ACTION_ARM"
    const val ACTION_DISARM = "expo.modules.t3termuxbridge.ACTION_DISARM"
    const val ACTION_STOP_NOW = "expo.modules.t3termuxbridge.ACTION_STOP_NOW"

    private const val EXTRA_COMMAND_PATH = "commandPath"
    private const val EXTRA_ARGUMENTS = "arguments"
    private const val EXTRA_WORKDIR = "workdir"

    private const val CHANNEL_ID = "t3_termux_server_lifecycle"
    private const val NOTIFICATION_ID = 47321

    private val armedStopRequest = AtomicReference<TermuxRunCommandRequest?>(null)

    fun arm(context: Context, stopRequest: TermuxRunCommandRequest): Boolean {
      armedStopRequest.set(stopRequest)
      val intent = Intent(context, TermuxLifecycleService::class.java).apply {
        action = ACTION_ARM
        putExtra(EXTRA_COMMAND_PATH, stopRequest.commandPath)
        putExtra(EXTRA_ARGUMENTS, stopRequest.arguments.toTypedArray())
        if (!stopRequest.workdir.isNullOrBlank()) {
          putExtra(EXTRA_WORKDIR, stopRequest.workdir)
        }
      }
      return try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
        true
      } catch (_: Exception) {
        try {
          context.startService(intent)
          true
        } catch (_: Exception) {
          false
        }
      }
    }

    fun disarm(context: Context) {
      armedStopRequest.set(null)
      try {
        context.stopService(Intent(context, TermuxLifecycleService::class.java))
      } catch (_: Exception) {
        // Service may not be running.
      }
    }

    fun isArmed(): Boolean = armedStopRequest.get() != null

    fun dispatchStopIfArmed(context: Context): Boolean {
      val request = armedStopRequest.getAndSet(null) ?: return false
      val status = TermuxRunCommand.getStatus(context)
      if (!status.installed || !status.hasRunCommandPermission) {
        return false
      }
      return try {
        val stopIntent = TermuxRunCommand.buildRunCommandIntent(request)
        TermuxRunCommand.startService(context, stopIntent)
        true
      } catch (_: Exception) {
        false
      }
    }

    private fun extractRequest(intent: Intent?): TermuxRunCommandRequest? {
      val path = intent?.getStringExtra(EXTRA_COMMAND_PATH) ?: return null
      val args = intent.getStringArrayExtra(EXTRA_ARGUMENTS)?.toList() ?: emptyList()
      val workdir = intent.getStringExtra(EXTRA_WORKDIR)
      return TermuxRunCommandRequest(
        commandPath = path,
        arguments = args,
        workdir = workdir,
        background = true,
      )
    }

    private fun ensureNotificationChannel(context: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val manager = context.getSystemService(NotificationManager::class.java) ?: return
      if (manager.getNotificationChannel(CHANNEL_ID) != null) return
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Local Termux server",
        NotificationManager.IMPORTANCE_LOW,
      ).apply {
        description = "Keeps track of the local Termux T3 Code server so it stops when T3 Code closes."
        setShowBadge(false)
      }
      manager.createNotificationChannel(channel)
    }

    private fun buildNotification(context: Context): Notification {
      val stopIntent = Intent(context, TermuxLifecycleService::class.java).apply {
        action = ACTION_STOP_NOW
      }
      val stopPendingIntent = PendingIntent.getService(
        context,
        NOTIFICATION_ID,
        stopIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
      val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(context, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }
      val iconRes = context.applicationInfo.icon.takeIf { it != 0 }
        ?: android.R.drawable.stat_sys_data_bluetooth
      val stopAction = Notification.Action.Builder(null, "Stop server", stopPendingIntent).build()
      return builder
        .setSmallIcon(iconRes)
        .setContentTitle("T3 Code local server running")
        .setContentText("Stops automatically when T3 Code is closed.")
        .setOngoing(true)
        .addAction(stopAction)
        .build()
    }
  }
}
