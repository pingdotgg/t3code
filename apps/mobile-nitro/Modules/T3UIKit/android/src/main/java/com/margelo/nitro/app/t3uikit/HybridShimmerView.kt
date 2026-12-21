package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.database.ContentObserver
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.roundToInt

class HybridShimmerView
private constructor(
  private val host: ShimmerHostView,
  override val nativeState: ViewState,
) : HybridShimmerViewSpec(), NativeView, ViewOperations by nativeState {
  override var active: Boolean
    get() = host.active
    set(value) {
      host.active = value
    }

  init {
    nativeState.bind(this)
  }

  companion object : HybridShimmerViewSpec.Companion {
    override fun constructor(): HybridShimmerView {
      val host = ShimmerHostView(AndroidHost.context)
      return HybridShimmerView(host, ViewState(host))
    }
  }
}

/**
 * Shows its last child only inside a 72 dp soft-edged band that steps across the view like
 * apps/mobile's work shimmer: 12 steps per sweep, then a pause, posted on the main looper rather
 * than animated per frame. The band is slices of one bitmap of that child, since masking it in an
 * offscreen layer costs a render target per step and crashes the Android emulator.
 */
private class ShimmerHostView(context: Context) : NitroViewGroup(context) {
  private val bandWidth = 72f * resources.displayMetrics.density
  private val handler = Handler(Looper.getMainLooper())
  private val slicePaint = Paint()
  private val sliceBounds = Rect()
  private var highlight: Bitmap? = null
  private var highlightStale = true
  private var step = 0
  private var running = false
  // isAttachedToWindow is still true inside onDetachedFromWindow, so track it ourselves.
  private var attached = false

  var active = false
    set(value) {
      if (field == value) return
      field = value
      updateRunning()
    }

  private val advance =
    object : Runnable {
      override fun run() {
        step = step % STEPS + 1
        invalidate()
        handler.postDelayed(this, if (step == STEPS) PAUSE_MS + STEP_MS else STEP_MS)
      }
    }

  init {
    clipChildren = true
  }

  private val animatorScaleObserver =
    object : ContentObserver(handler) {
      override fun onChange(selfChange: Boolean) = updateRunning()
    }

  // The highlight duplicates the base copy, so TalkBack reads the label once.
  override fun onViewAdded(child: View) {
    super.onViewAdded(child)
    for (index in 0 until childCount) {
      getChildAt(index).importantForAccessibility =
        if (index == childCount - 1) View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    context.contentResolver.registerContentObserver(
      Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE),
      false,
      animatorScaleObserver,
    )
    updateRunning()
  }

  override fun onDetachedFromWindow() {
    attached = false
    context.contentResolver.unregisterContentObserver(animatorScaleObserver)
    updateRunning()
    super.onDetachedFromWindow()
  }

  // Goes invisible when the app is backgrounded or the screen is covered.
  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    updateRunning()
  }

  private fun reducedMotion(): Boolean =
    Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) ==
      0f

  private fun updateRunning() {
    val next =
      active && attached && windowVisibility == View.VISIBLE && !reducedMotion()
    if (next == running) return
    running = next
    handler.removeCallbacks(advance)
    step = 0
    if (!next) highlight = null
    invalidate()
    if (next) handler.postDelayed(advance, STEP_MS)
  }

  override fun onDescendantInvalidated(child: View, target: View) {
    super.onDescendantInvalidated(child, target)
    if (child === getChildAt(childCount - 1)) highlightStale = true
  }

  /** The highlight copy, drawn once and reused until its text or size changes. */
  private fun highlightBitmap(child: View): Bitmap {
    val current = highlight?.takeIf { it.width == width && it.height == height }
    if (current != null && !highlightStale) return current
    val bitmap = current ?: Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(Color.TRANSPARENT)
    val canvas = Canvas(bitmap)
    canvas.translate(child.left.toFloat(), child.top.toFloat())
    child.draw(canvas)
    highlight = bitmap
    highlightStale = false
    return bitmap
  }

  override fun drawChild(canvas: Canvas, child: View, drawingTime: Long): Boolean {
    if (child !== getChildAt(childCount - 1)) return super.drawChild(canvas, child, drawingTime)
    // Step 0 and the last step both sit just off the content, as in apps/mobile.
    val x = -bandWidth + step.toFloat() / STEPS * (width + bandWidth)
    if (step == 0 || x >= width || width <= 0 || height <= 0) return false
    val bitmap = highlightBitmap(child)
    for (slice in 0 until SLICES) {
      val left = (x + slice * bandWidth / SLICES).roundToInt().coerceIn(0, width)
      val right = (x + (slice + 1) * bandWidth / SLICES).roundToInt().coerceIn(0, width)
      if (left == right) continue
      sliceBounds.set(left, 0, right, height)
      slicePaint.alpha = (255 * bandOpacity((slice + 0.5f) / SLICES)).roundToInt()
      canvas.drawBitmap(bitmap, sliceBounds, sliceBounds, slicePaint)
    }
    return false
  }

  /** apps/mobile's gradient stops across the band, from clear at its edges to solid in the middle. */
  private fun bandOpacity(position: Float): Float {
    val index = (1..BAND_STOPS.lastIndex).first { position <= BAND_STOPS[it] }
    val progress =
      (position - BAND_STOPS[index - 1]) / (BAND_STOPS[index] - BAND_STOPS[index - 1])
    return BAND_OPACITIES[index - 1] + progress * (BAND_OPACITIES[index] - BAND_OPACITIES[index - 1])
  }

  private companion object {
    const val STEPS = 12
    const val STEP_MS = 1350L / STEPS
    const val PAUSE_MS = 1450L
    const val SLICES = 18
    val BAND_STOPS = floatArrayOf(0f, 0.15f, 0.35f, 0.5f, 0.65f, 0.85f, 1f)
    val BAND_OPACITIES = floatArrayOf(0f, 0.12f, 0.55f, 1f, 0.55f, 0.12f, 0f)
  }
}
