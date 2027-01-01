package expo.modules.t3websocket

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/** Expo autolinking finds this by its supertype and file name. */
class EarlySocketsPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context) = listOf(
    object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        // A push or a background job starts the process too, and needs no socket.
        val process =
          ActivityManager.RunningAppProcessInfo().also(ActivityManager::getMyMemoryState)
        if (process.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND) {
          EarlySockets.start(application)
        }
      }
    }
  )
}
