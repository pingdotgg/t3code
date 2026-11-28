package expo.modules.t3agentnotifications

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.unifiedpush.android.connector.UnifiedPush

class T3AgentNotificationsModule : Module() {
  private val unifiedPushListener: (String, Map<String, Any?>) -> Unit = { name, body ->
    sendEvent(name, body)
  }

  override fun definition() = ModuleDefinition {
    Name("T3AgentNotifications")

    Events("onUnifiedPushEndpoint", "onUnifiedPushUnregistered", "onUnifiedPushRegistrationFailed")

    OnCreate {
      UnifiedPushEndpoints.listener = unifiedPushListener
    }

    OnDestroy {
      // A reloaded bridge may already have installed its own listener.
      if (UnifiedPushEndpoints.listener === unifiedPushListener) UnifiedPushEndpoints.listener = null
    }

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

    Function("configureLocalPush") { scheme: String, ongoingEnabled: Boolean, enabled: Boolean ->
      appContext.reactContext?.let {
        AgentNotifications.configureLocal(it, scheme, ongoingEnabled, enabled)
      }
    }

    // Picking a distributor opens an Activity; an already acknowledged one needs none.
    AsyncFunction("registerUnifiedPush") { instance: String, promise: Promise ->
      val activity = appContext.currentActivity
      val context = appContext.reactContext
      if (activity != null) {
        UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { success ->
          if (success) UnifiedPush.register(activity.applicationContext, instance)
          promise.resolve(success)
        }
      } else if (context != null && UnifiedPush.getAckDistributor(context) != null) {
        UnifiedPush.register(context, instance)
        promise.resolve(true)
      } else {
        promise.resolve(false)
      }
    }.runOnQueue(Queues.MAIN)

    Function("unregisterUnifiedPush") { instance: String ->
      appContext.reactContext?.let {
        UnifiedPush.unregister(it, instance)
        UnifiedPushEndpoints.remove(it, instance)
      }
    }

    Function("getUnifiedPushEndpoint") { instance: String ->
      appContext.reactContext?.let { UnifiedPushEndpoints.get(it, instance) }
    }

    Function("unifiedPushInstances") {
      appContext.reactContext?.let { UnifiedPushEndpoints.instances(it) } ?: emptyList<String>()
    }

    Function("unifiedPushDistributor") {
      appContext.reactContext?.let { UnifiedPush.getAckDistributor(it) }
    }

    Function("showShowcaseActivity") { scheme: String, data: Map<String, String> ->
      appContext.reactContext?.let { AgentNotifications.showcase(it, scheme, data) }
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
