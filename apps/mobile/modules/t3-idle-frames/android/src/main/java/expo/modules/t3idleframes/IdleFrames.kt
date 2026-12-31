package expo.modules.t3idleframes

import android.os.Handler
import android.os.Looper
import android.view.Choreographer.FrameCallback
import com.facebook.react.internal.ChoreographerProvider
import com.facebook.react.modules.core.JavaTimerManager
import java.util.PriorityQueue
import java.util.WeakHashMap

/**
 * Lets the main thread sleep while React Native has nothing to do. React Native 0.88 keeps four
 * frame callbacks that repost themselves on every frame, all behind one Choreographer callback.
 * This holds that callback back after a few frames without work, until work is queued or the next
 * JS timer is due.
 *
 * IdleFramesPlugin compiles the calls to the @JvmStatic functions into React Native.
 */
object IdleFrames {
  // Native Animated can hold queued operations back for up to three frames.
  private const val QUIET_FRAMES = 8
  private const val NANOS_PER_MILLI = 1_000_000L

  private val loops =
    setOf(
      "com.facebook.react.modules.core.JavaTimerManager\$TimerFrameCallback",
      "com.facebook.react.fabric.FabricUIManager\$DispatchUIFrameCallback",
      "com.facebook.react.uimanager.events.FabricEventDispatcher\$ScheduleDispatchFrameCallback",
      "com.facebook.react.animated.NativeAnimatedModule\$animatedFrameCallback\$1",
    )

  private val lock = Any()
  private val handler = Handler(Looper.getMainLooper())
  private val wakeForTimer = Runnable { wake() }
  private val timerManagers = WeakHashMap<JavaTimerManager, Unit>()

  private var frames: IdleChoreographer? = null
  private var quietFrames = 0
  private var layoutAnimating = false

  // Only touched on the main thread.
  private var inFrame = false

  @JvmStatic
  fun wrap(
    choreographer: ChoreographerProvider.Choreographer
  ): ChoreographerProvider.Choreographer =
    IdleChoreographer(choreographer).also { synchronized(lock) { frames = it } }

  /** Work was queued that a frame has to pick up. */
  @JvmStatic
  fun wake() {
    synchronized(lock) {
      quietFrames = 0
      frames?.resume()
    }
  }

  @JvmStatic
  fun onFrameCallbackPosted(callback: FrameCallback) {
    val duringFrame = Looper.myLooper() == Looper.getMainLooper() && inFrame
    if (!duringFrame || callback.javaClass.name !in loops) wake()
  }

  @JvmStatic
  fun onTimerCreated(manager: JavaTimerManager) {
    synchronized(lock) { timerManagers[manager] = Unit }
    wake()
  }

  @JvmStatic
  fun onTimersDestroyed(manager: JavaTimerManager) {
    synchronized(lock) { timerManagers.remove(manager) }
  }

  @JvmStatic
  fun onLayoutAnimationsStarted() {
    synchronized(lock) { layoutAnimating = true }
    wake()
  }

  @JvmStatic
  fun onLayoutAnimationsFinished() {
    synchronized(lock) { layoutAnimating = false }
  }

  /** The earliest deadline in System.nanoTime() milliseconds, or null without timers. */
  private fun nextTimer(): Long? =
    timerManagers.keys.mapNotNull(TimerQueue::nextDeadline).minOrNull()

  private object TimerQueue {
    private val guard = field(JavaTimerManager::class.java, "timerGuard")
    private val timers = field(JavaTimerManager::class.java, "timers")
    private val targetTime =
      field(
        Class.forName("com.facebook.react.modules.core.JavaTimerManager\$Timer"),
        "targetTime",
      )

    private fun field(owner: Class<*>, name: String) =
      owner.getDeclaredField(name).apply { isAccessible = true }

    fun nextDeadline(manager: JavaTimerManager): Long? =
      synchronized(guard.get(manager)!!) {
        (timers.get(manager) as PriorityQueue<*>).peek()?.let(targetTime::getLong)
      }
  }

  private class IdleChoreographer(private val choreographer: ChoreographerProvider.Choreographer) :
    ChoreographerProvider.Choreographer {
    // ReactChoreographer only ever posts its own single callback.
    private var held: FrameCallback? = null
    private var posted: FrameCallback? = null

    override fun postFrameCallback(callback: FrameCallback) {
      synchronized(lock) {
        held = callback
        if (quietFrames < QUIET_FRAMES || layoutAnimating || !sleepUntilNextTimer()) resume()
      }
    }

    override fun removeFrameCallback(callback: FrameCallback) {
      synchronized(lock) {
        held = null
        posted?.let(choreographer::removeFrameCallback)
        posted = null
        handler.removeCallbacks(wakeForTimer)
      }
    }

    fun resume() {
      val callback = held ?: return
      held = null
      handler.removeCallbacks(wakeForTimer)
      val frame = FrameCallback { runFrame(callback, it) }
      posted = frame
      choreographer.postFrameCallback(frame)
    }

    private fun sleepUntilNextTimer(): Boolean {
      val delay = nextTimer()?.minus(System.nanoTime() / NANOS_PER_MILLI) ?: return true
      return delay >= 0 && handler.postDelayed(wakeForTimer, delay)
    }

    private fun runFrame(callback: FrameCallback, frameTimeNanos: Long) {
      synchronized(lock) {
        posted = null
        quietFrames++
      }
      inFrame = true
      try {
        callback.doFrame(frameTimeNanos)
      } finally {
        inFrame = false
      }
    }
  }
}
