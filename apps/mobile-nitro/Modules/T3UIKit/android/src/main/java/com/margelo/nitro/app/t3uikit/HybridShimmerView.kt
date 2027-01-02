package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Shader
import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.View
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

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
 * Draws its last child only inside a 72 dp gradient band that steps across the view like
 * apps/mobile's work shimmer: 12 steps per sweep, then a pause, posted on the main looper rather
 * than animated per frame. The band sits offscreen while stopped.
 */
private class ShimmerHostView(context: Context) : NitroViewGroup(context) {
  private val bandWidth = 72f * resources.displayMetrics.density
  private val handler = Handler(Looper.getMainLooper())
  private val maskPaint = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }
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
    // Half the band, mirrored. The same profile as one seven-stop gradient segfaults the Android
    // emulator's software renderer (SwiftShader) on the first sweep, taking the emulator down.
    maskPaint.shader =
      LinearGradient(
        0f,
        0f,
        bandWidth / 2f,
        0f,
        floatArrayOf(0f, 0.12f, 0.55f, 1f)
          .map { Color.argb((it * 255).toInt(), 255, 255, 255) }
          .toIntArray(),
        floatArrayOf(0f, 0.3f, 0.7f, 1f),
        Shader.TileMode.MIRROR,
      )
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

  // Goes invisible when the app is backgrounded.
  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    updateRunning()
  }

  // A covered screen or an unselected tab stays attached to the visible window under a GONE parent.
  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    updateRunning()
  }

  private fun reducedMotion(): Boolean =
    Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) ==
      0f

  private fun updateRunning() {
    val next =
      active && attached && windowVisibility == View.VISIBLE && isShown && !reducedMotion()
    if (next == running) return
    running = next
    handler.removeCallbacks(advance)
    step = 0
    invalidate()
    if (next) handler.postDelayed(advance, STEP_MS)
  }

  override fun drawChild(canvas: Canvas, child: View, drawingTime: Long): Boolean {
    if (child !== getChildAt(childCount - 1)) return super.drawChild(canvas, child, drawingTime)
    // Step 0 and the last step both sit just off the content, as in apps/mobile.
    val x = -bandWidth + step.toFloat() / STEPS * (width + bandWidth)
    if (step == 0 || x >= width) return false
    val layer = canvas.saveLayer(x, 0f, x + bandWidth, height.toFloat(), null)
    val drew = super.drawChild(canvas, child, drawingTime)
    canvas.translate(x, 0f)
    canvas.drawRect(0f, 0f, bandWidth, height.toFloat(), maskPaint)
    canvas.restoreToCount(layer)
    return drew
  }

  private companion object {
    const val STEPS = 12
    const val STEP_MS = 1350L / STEPS
    const val PAUSE_MS = 1450L
  }
}
