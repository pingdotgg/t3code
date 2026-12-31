package expo.modules.t3idleframes

import android.view.Choreographer.FrameCallback
import com.facebook.react.internal.ChoreographerProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class IdleFramesTest {
  private val display =
    object : ChoreographerProvider.Choreographer {
      var next: FrameCallback? = null

      override fun postFrameCallback(callback: FrameCallback) {
        next = callback
      }

      override fun removeFrameCallback(callback: FrameCallback) {
        if (next === callback) next = null
      }
    }
  private val choreographer = IdleFrames.wrap(display)
  private var framesRun = 0
  private val reactNative =
    object : FrameCallback {
      override fun doFrame(frameTimeNanos: Long) {
        framesRun++
        choreographer.postFrameCallback(this)
      }
    }

  @Before
  fun runUntilIdle() {
    IdleFrames.wake()
    choreographer.postFrameCallback(reactNative)
    runFrames()
    assertNull(display.next)
    framesRun = 0
  }

  @Test
  fun queuedWorkGetsFramesAgain() {
    IdleFrames.wake()
    runFrames()
    assertEquals(8, framesRun)
    assertNull(display.next)
  }

  @Test
  fun aCallbackOutsideTheLoopsGetsFrames() {
    IdleFrames.onFrameCallbackPosted {}
    assertNotNull(display.next)
  }

  @Test
  fun layoutAnimationsKeepFramesComing() {
    IdleFrames.onLayoutAnimationsStarted()
    runFrames()
    assertEquals(100, framesRun)
    IdleFrames.onLayoutAnimationsFinished()
    runFrames()
    assertNull(display.next)
  }

  @Test
  fun aRemovedCallbackStaysRemoved() {
    choreographer.removeFrameCallback(reactNative)
    IdleFrames.wake()
    assertNull(display.next)
  }

  private fun runFrames() {
    repeat(100) {
      val frame = display.next ?: return
      display.next = null
      frame.doFrame(System.nanoTime())
    }
  }
}
