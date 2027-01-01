package expo.modules.t3websocket

import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/** Expo autolinking finds this by its supertype and file name. */
class EarlySocketsPackage : Package {
  override fun createApplicationLifecycleListeners(context: Context) = listOf(
    object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) = EarlySockets.start(application)
    }
  )
}
