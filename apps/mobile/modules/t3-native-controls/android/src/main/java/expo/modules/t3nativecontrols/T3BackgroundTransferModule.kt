package expo.modules.t3nativecontrols

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Keeps the app's network while a transfer runs in the app. See BackgroundTransferJob. */
class T3BackgroundTransferModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3BackgroundTransfer")

    // Call before the first network wait: Android only accepts the job while the app is on screen.
    AsyncFunction("begin") { title: String ->
      beginBackgroundTransfer(appContext.reactContext ?: error("The app is not active."), title)
    }

    AsyncFunction("end") { id: Int ->
      appContext.reactContext?.let { endBackgroundTransfer(it, id) }
      Unit
    }
  }
}
