package expo.modules.t3agentnotifications

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext

/**
 * Keeps the app process, and with it the JS connections to paired servers, alive while
 * the app is in the background. It does no work of its own and holds no wake lock.
 */
class BackgroundConnectionService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    try {
      val notification = BackgroundConnection.notification(this)
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(
          BackgroundConnection.NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
        )
      } else {
        startForeground(BackgroundConnection.NOTIFICATION_ID, notification)
      }
    } catch (_: IllegalStateException) {
      // Android 12+ can refuse a sticky restart while the app is in the background.
      stopSelf()
      return START_NOT_STICKY
    } catch (_: SecurityException) {
      stopSelf()
      return START_NOT_STICKY
    }
    BackgroundConnection.running = true
    // A null intent is a sticky restart after the system killed the process, so no JS is
    // running yet. Starting the React host runs the app's startup, which reconnects.
    if (intent == null) (application as? ReactApplication)?.reactHost?.start()
    return START_STICKY
  }

  override fun onDestroy() {
    BackgroundConnection.running = false
    super.onDestroy()
  }
}

object BackgroundConnection {
  const val NOTIFICATION_ID = 73002
  private const val STORE = "t3-background-connection"
  private const val CHANNEL = "background-connection"
  // Registered in JS by androidBackgroundConnection.ts; it never settles on its own.
  private const val TIMERS_TASK = "T3BackgroundConnection"

  @Volatile
  var running = false
    internal set

  private var timersTaskId: Int? = null

  /**
   * React Native pauses JS timers once the app leaves the foreground, which would stall
   * reconnects and pings. Timers keep running while a headless JS task is active.
   */
  fun holdJsTimers(context: ReactContext) {
    UiThreadUtil.runOnUiThread {
      val tasks = HeadlessJsTaskContext.getInstance(context)
      val current = timersTaskId
      if (current != null && tasks.isTaskRunning(current)) return@runOnUiThread
      timersTaskId = try {
        tasks.startTask(HeadlessJsTaskConfig(TIMERS_TASK, Arguments.createMap(), 0, true))
      } catch (_: RuntimeException) {
        null
      }
    }
  }

  fun releaseJsTimers(context: ReactContext) {
    UiThreadUtil.runOnUiThread {
      val current = timersTaskId ?: return@runOnUiThread
      timersTaskId = null
      val tasks = HeadlessJsTaskContext.getInstance(context)
      if (tasks.isTaskRunning(current)) tasks.finishTask(current)
    }
  }

  /**
   * Copy comes from JS so it follows the app language. It is stored for sticky restarts,
   * which run before JS does. Returns false when Android refuses the start, which it
   * does from the background on Android 12+.
   */
  fun start(context: Context, title: String, channelName: String): Boolean {
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
      .putString("title", title).putString("channelName", channelName).apply()
    return try {
      ContextCompat.startForegroundService(
        context,
        Intent(context, BackgroundConnectionService::class.java)
      )
      true
    } catch (_: IllegalStateException) {
      false
    }
  }

  fun stop(context: Context) {
    context.stopService(Intent(context, BackgroundConnectionService::class.java))
  }

  fun isIgnoringBatteryOptimizations(context: Context): Boolean =
    context.getSystemService(PowerManager::class.java)
      .isIgnoringBatteryOptimizations(context.packageName)

  /** Asks to exempt the app from battery optimization, or opens the list where the user can. */
  fun requestIgnoreBatteryOptimizations(context: Context): Boolean {
    val request = Intent(
      Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
      Uri.parse("package:${context.packageName}")
    )
    return open(context, request) ||
      open(context, Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
  }

  private fun open(context: Context, intent: Intent): Boolean = try {
    context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    true
  } catch (_: ActivityNotFoundException) {
    false
  }

  internal fun notification(context: Context): Notification {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    if (Build.VERSION.SDK_INT >= 26) {
      val channel = NotificationChannel(
        CHANNEL,
        prefs.getString("channelName", null) ?: "Background connection",
        NotificationManager.IMPORTANCE_LOW
      )
      channel.setShowBadge(false)
      context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
    val openApp = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
      PendingIntent.getActivity(
        context,
        NOTIFICATION_ID,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    }
    return NotificationCompat.Builder(context, CHANNEL)
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setContentTitle(prefs.getString("title", null) ?: "Watching for agent activity")
      .setContentIntent(openApp)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setOngoing(true)
      .setSilent(true)
      .setShowWhen(false)
      .build()
  }
}
