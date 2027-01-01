package expo.modules.t3nativecontrols

import android.os.Looper
import android.os.MessageQueue
import android.os.SystemClock
import android.view.Choreographer
import com.facebook.react.animated.NativeAnimatedModule
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UIManager
import com.facebook.react.bridge.UIManagerListener
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.internal.ChoreographerProvider
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import com.facebook.react.uimanager.events.Event
import com.facebook.react.uimanager.events.EventDispatcherListener

private const val IDLE_FRAME_MS = 100L

// Longer than a long press, which React Native times in JS while the finger sends nothing.
private const val EVENT_ACTIVE_MS = 600L
private const val WORK_ACTIVE_MS = 250L

/**
 * React Native's frame source. React Native asks for the next frame after every frame, even with
 * nothing to do, which wakes the main thread on each display refresh. While idle, this delivers
 * about 10 frames a second instead. It never stops: some React Native work arrives without a signal
 * and waits for the next frame.
 */
internal class IdleFrames :
  ChoreographerProvider,
  ChoreographerProvider.Choreographer,
  Choreographer.FrameCallback {
  // React Native asks for it on the main thread before it posts a frame.
  private lateinit var android: Choreographer

  // React Native calls in holding its own lock, so never call React Native holding this one.
  private val lock = Any()
  private var reactFrame: Choreographer.FrameCallback? = null
  private var inFrame = false
  private var slowed = false
  private var activeUntil = 0L

  /** Full rate while null. */
  @Volatile
  var isAnimating: (() -> Boolean)? = null

  override fun getChoreographer(): ChoreographerProvider.Choreographer {
    android = Choreographer.getInstance()
    return this
  }

  override fun postFrameCallback(callback: Choreographer.FrameCallback) = synchronized(lock) {
    reactFrame = callback
    // React Native asks mid-frame, before its animations and timers ran. doFrame decides after.
    if (!inFrame) postNow()
  }

  override fun removeFrameCallback(callback: Choreographer.FrameCallback) = synchronized(lock) {
    reactFrame = null
    slowed = false
    android.removeFrameCallback(this)
  }

  /** Runs at full rate for [activeMs]. Safe from any thread. */
  fun wake(activeMs: Long) = synchronized(lock) {
    activeUntil = maxOf(activeUntil, SystemClock.uptimeMillis() + activeMs)
    if (slowed) postNow()
  }

  override fun doFrame(frameTimeNanos: Long) {
    val callback = synchronized(lock) {
      inFrame = true
      slowed = false
      reactFrame.also { reactFrame = null }
    }
    try {
      callback?.doFrame(frameTimeNanos)
    } finally {
      val animating = isAnimating?.invoke() ?: true
      synchronized(lock) {
        inFrame = false
        if (reactFrame != null) {
          if (animating || SystemClock.uptimeMillis() < activeUntil) postNow() else postSlowed()
        }
      }
    }
  }

  // Both remove first: wake() can post while Android is already delivering the previous frame.
  private fun postNow() {
    slowed = false
    android.removeFrameCallback(this)
    android.postFrameCallback(this)
  }

  private fun postSlowed() {
    slowed = true
    android.removeFrameCallback(this)
    android.postFrameCallbackDelayed(this, IDLE_FRAME_MS)
  }

  companion object {
    val shared = IdleFrames()
  }
}

/** Tells [IdleFrames] when one React Native instance has work. */
@OptIn(UnstableReactNativeAPI::class)
internal class IdleFrameSignals private constructor(
  private val uiManager: UIManager,
  private val animated: NativeAnimatedModule
) : UIManagerListener,
  EventDispatcherListener,
  MessageQueue.IdleHandler {
  private val frames = IdleFrames.shared
  private val jsQueue = Looper.myQueue()
  private val isAnimating = { animated.nodesManager?.hasActiveAnimations() ?: true }

  /** JS finished a burst of work, which can leave view commands, animations or timers waiting. */
  override fun queueIdle(): Boolean {
    frames.wake(WORK_ACTIVE_MS)
    return true
  }

  override fun onEventDispatch(event: Event<*>) = frames.wake(EVENT_ACTIVE_MS)

  // Also keeps Reanimated at full rate: its animations commit from the main thread.
  override fun didScheduleMountItems(uiManager: UIManager) = frames.wake(WORK_ACTIVE_MS)

  override fun willDispatchViewUpdates(uiManager: UIManager) = Unit

  override fun willMountItems(uiManager: UIManager) = Unit

  override fun didMountItems(uiManager: UIManager) = Unit

  override fun didDispatchMountItems(uiManager: UIManager) = Unit

  fun detach() {
    if (frames.isAnimating === isAnimating) frames.isAnimating = null
    jsQueue.removeIdleHandler(this)
    uiManager.removeUIManagerEventListener(this)
    uiManager.eventDispatcher.removeListener(this)
  }

  companion object {
    /** Call on the JS thread. Returns null, leaving full rate, if it can't see native animations. */
    fun attach(context: ReactContext): IdleFrameSignals? {
      val uiManager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC)
      // Missing once React Native runs these animations in C++ (cxxNativeAnimatedEnabled).
      val animated = context.getNativeModule(NativeAnimatedModule.NAME) as? NativeAnimatedModule
      if (uiManager == null || animated == null) return null
      return IdleFrameSignals(uiManager, animated).apply {
        jsQueue.addIdleHandler(this)
        uiManager.addUIManagerEventListener(this)
        uiManager.eventDispatcher.addListener(this)
        frames.isAnimating = isAnimating
      }
    }
  }
}
