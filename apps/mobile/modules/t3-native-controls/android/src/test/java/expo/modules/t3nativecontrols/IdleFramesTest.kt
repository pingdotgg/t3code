package expo.modules.t3nativecontrols

import android.os.Looper
import android.view.Choreographer
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowChoreographer

@RunWith(RobolectricTestRunner::class)
class IdleFramesTest {
  private val frames = IdleFrames()
  private var delivered = 0
  private var duringFrame = {}

  // Like React Native: one callback that asks for the next frame, then does its work.
  private val reactNative = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      delivered++
      frames.postFrameCallback(this)
      duringFrame()
    }
  }

  @Before
  fun start() {
    ShadowChoreographer.setPaused(true)
    ShadowChoreographer.setFrameDelay(Duration.ofMillis(10))
    frames.getChoreographer()
    frames.postFrameCallback(reactNative)
  }

  private fun framesIn(ms: Long): Int {
    val before = delivered
    // One refresh at a time: Robolectric delivers a single frame per clock step.
    repeat((ms / 10).toInt()) { shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(10)) }
    return delivered - before
  }

  @Test
  fun slowsDownOnlyOnceEnabledAndIdle() {
    assertFullRate(framesIn(1_000))

    var animating = true
    frames.isAnimating = { animating }
    assertFullRate(framesIn(1_000))

    animating = false
    framesIn(200)
    assertIdleRate(framesIn(1_000))

    frames.isAnimating = null
    framesIn(200)
    assertFullRate(framesIn(1_000))
  }

  @Test
  fun wakingReplacesTheSlowFrame() {
    frames.isAnimating = { false }
    framesIn(200)

    frames.wake(1_000)
    frames.wake(1_000)
    assertFullRate(framesIn(1_000))
    framesIn(200)
    assertIdleRate(framesIn(1_000))
  }

  @Test
  fun aWakeDuringAFrameIsKept() {
    frames.isAnimating = { false }
    framesIn(200)

    duringFrame = {
      duringFrame = {}
      frames.wake(1_200)
    }
    framesIn(200)
    assertFullRate(framesIn(1_000))
  }

  @Test
  fun removingTheFrameStopsIt() {
    frames.isAnimating = { false }
    framesIn(200)
    frames.removeFrameCallback(reactNative)
    frames.wake(1_000)
    assertEquals(0, framesIn(1_000))

    // Resuming is not a repeat of an idle frame, so it does not wait.
    frames.postFrameCallback(reactNative)
    assertEquals(1, framesIn(20))
  }

  private fun assertFullRate(perSecond: Int) = assertTrue("$perSecond", perSecond in 90..101)

  private fun assertIdleRate(perSecond: Int) = assertTrue("$perSecond", perSecond in 8..11)
}
