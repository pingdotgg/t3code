package expo.modules.forksecure

import android.view.WindowManager
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// The fork's: a screen that shows the owner's memory (mail, calendars) keeps its window out of Recents' snapshot,
// screenshots and recordings while it is open (apps/mobile/src/features/bots/privacyCover.ts).
class ForkSecureModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ForkSecure")

    AsyncFunction("setSecureScreen") { on: Boolean ->
      val window = appContext.currentActivity?.window ?: return@AsyncFunction
      if (on) {
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
      } else {
        window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
      }
    }.runOnQueue(Queues.MAIN)
  }
}
