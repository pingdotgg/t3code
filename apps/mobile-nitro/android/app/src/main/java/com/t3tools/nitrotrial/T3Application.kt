package com.t3tools.nitrotrial

import android.app.Application
import com.margelo.nitroui.runtime.RuntimeLibrary

class T3Application : Application() {
  override fun onCreate() {
    super.onCreate()
    // Loads libNitroUIRuntime.so in the background, so the Activity's first runtime does not wait for it.
    RuntimeLibrary.preload()
  }
}
