package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import com.facebook.react.bridge.ReactContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3AgentNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    Function("configure") {
        deviceId: String,
        userId: String,
        scheme: String,
        ongoingEnabled: Boolean
      ->
      appContext.reactContext?.let {
        AgentNotifications.configure(it, deviceId, userId, scheme, ongoingEnabled)
      }
    }

    Function("clear") {
      appContext.reactContext?.let { AgentNotifications.clear(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
    }

    Function("configureLocal") { scheme: String, ongoingEnabled: Boolean ->
      appContext.reactContext?.let { AgentNotifications.configureLocal(it, scheme, ongoingEnabled) }
    }

    Function("presentLocalActivity") { data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.presentLocal(it, data) }
    }

    Function("startBackgroundConnection") { title: String, channelName: String ->
      val context = appContext.reactContext ?: return@Function false
      // A sticky restart runs JS in the background, where the service is already running
      // and Android would refuse a new foreground start.
      val started =
        BackgroundConnection.running || BackgroundConnection.start(context, title, channelName)
      if (started) (context as? ReactContext)?.let { BackgroundConnection.holdJsTimers(it) }
      started
    }

    Function("stopBackgroundConnection") {
      appContext.reactContext?.let { context ->
        (context as? ReactContext)?.let { BackgroundConnection.releaseJsTimers(it) }
        BackgroundConnection.stop(context)
      }
    }

    Function("isBackgroundConnectionRunning") {
      BackgroundConnection.running
    }

    Function("isIgnoringBatteryOptimizations") {
      appContext.reactContext?.let { BackgroundConnection.isIgnoringBatteryOptimizations(it) }
        ?: false
    }

    Function("requestIgnoreBatteryOptimizations") {
      appContext.reactContext?.let { BackgroundConnection.requestIgnoreBatteryOptimizations(it) }
        ?: false
    }

    Function("setThreadOnScreen") { path: String? ->
      AgentNotifications.setThreadOnScreen(path)
    }

    Function("openLiveUpdateSettings") {
      val context = appContext.reactContext
      if (context == null || Build.VERSION.SDK_INT < 36) {
        false
      } else {
        try {
          context.startActivity(
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
              .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          )
          true
        } catch (_: ActivityNotFoundException) {
          false
        }
      }
    }
  }
}
