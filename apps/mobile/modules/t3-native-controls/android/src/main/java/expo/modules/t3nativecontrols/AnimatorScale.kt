package expo.modules.t3nativecontrols

import android.content.Context
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.ui.MotionDurationScale

/**
 * The system's animator duration scale, observed once for the whole app: indicators mount often,
 * and registering an observer is a call to another process. Main thread only.
 */
internal object AnimatorScale : MotionDurationScale {
  private val listeners = mutableSetOf<() -> Unit>()
  private var observing = false

  var animationsEnabled = true
    private set

  // Keeps its last value while animations are off, because Compose jumps to the end at zero.
  override var scaleFactor = 1f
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
      }
    )
    read(context)
  }

  private fun read(context: Context) {
    val scale = Settings.Global.getFloat(
      context.contentResolver,
      Settings.Global.ANIMATOR_DURATION_SCALE,
      1f
    )
    animationsEnabled = scale > 0f
    if (animationsEnabled) scaleFactor = scale
  }
}
