package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings

/**
 * The system's animator duration scale, observed once for the whole app: spinners mount often, and
 * registering an observer is a call to another process. Main thread only.
 */
internal object AnimatorScale {
  private val listeners = mutableSetOf<() -> Unit>()
  private var observing = false

  /** Zero while animations are off. */
  var value = 1f
    private set

  fun addListener(context: Context, listener: () -> Unit) {
    if (!observing) {
      observing = true
      observe(context.applicationContext)
    }
    listeners.add(listener)
  }

  fun removeListener(listener: () -> Unit) {
    listeners.remove(listener)
  }

  private fun observe(context: Context) {
    context.contentResolver.registerContentObserver(
      Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE),
      false,
      object : ContentObserver(Handler(Looper.getMainLooper())) {
        override fun onChange(selfChange: Boolean) {
          read(context)
          listeners.toList().forEach { it() }
        }
      },
    )
    read(context)
  }

  private fun read(context: Context) {
    value =
      Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)
  }
}
