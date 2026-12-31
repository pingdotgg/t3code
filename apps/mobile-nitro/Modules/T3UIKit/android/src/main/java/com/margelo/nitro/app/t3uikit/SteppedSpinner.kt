package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.drawable.Animatable
import android.graphics.drawable.Drawable
import android.os.SystemClock
import android.view.animation.PathInterpolator
import android.widget.ProgressBar

/**
 * The platform's indeterminate spinner, moving a few times a second. Its own drawable redraws on
 * every display refresh. ProgressBar stops either one while it is hidden or in the background.
 */
internal fun steppedSpinner(context: Context, tint: ColorStateList, small: Boolean = false): ProgressBar {
  val style = if (small) android.R.attr.progressBarStyleSmall else android.R.attr.progressBarStyle
  return ProgressBar(context, null, style).apply {
    isIndeterminate = true
    indeterminateDrawable =
      if (small) SteppedSpinnerDrawable(context, 16f, 5.9375f, 2.125f)
      else SteppedSpinnerDrawable(context, 48f, 18f, 4f)
    indeterminateTintList = tint
  }
}

// The arc and timing of Android's vector_drawable_progress_bar_* and progress_indeterminate_*.
private class SteppedSpinnerDrawable(
  private val context: Context,
  private val viewport: Float,
  private val radius: Float,
  stroke: Float,
) : Drawable(), Animatable, Runnable {
  private val paint =
    Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.SQUARE
      strokeWidth = stroke
    }
  private val intrinsicSize = (viewport * context.resources.displayMetrics.density).toInt()
  private var tint: ColorStateList? = null
  private var elapsedMs = REST_MS
  private var running = false
  private val onScaleChange = { schedule() }

  override fun start() {
    if (running) return
    running = true
    AnimatorScale.addListener(context, onScaleChange)
    schedule()
  }

  override fun stop() {
    running = false
    AnimatorScale.removeListener(onScaleChange)
    unscheduleSelf(this)
  }

  override fun isRunning() = running

  override fun run() {
    elapsedMs += STEP_MS / AnimatorScale.value
    invalidateSelf()
    schedule()
  }

  // The scale slows the motion, as in the platform's drawable, not the redraws.
  private fun schedule() {
    unscheduleSelf(this)
    if (AnimatorScale.value > 0f) {
      scheduleSelf(this, SystemClock.uptimeMillis() + STEP_MS)
    } else {
      elapsedMs = REST_MS
      invalidateSelf()
    }
  }

  override fun draw(canvas: Canvas) {
    val sweep = (elapsedMs % SWEEP_MS / SWEEP_MS).toFloat()
    val start = 0.75f * TRIM_START.getInterpolation(sweep)
    val end = 0.75f * TRIM_END.getInterpolation(sweep)
    val rotation = 720f * (elapsedMs % ROTATION_MS / ROTATION_MS).toFloat()
    val saved = canvas.save()
    canvas.translate(bounds.exactCenterX(), bounds.exactCenterY())
    canvas.scale(bounds.width() / viewport, bounds.height() / viewport)
    canvas.rotate(rotation - 90f)
    canvas.drawArc(
      -radius,
      -radius,
      radius,
      radius,
      360f * (start + 0.25f * sweep),
      360f * (end - start),
      false,
      paint,
    )
    canvas.restoreToCount(saved)
  }

  override fun getIntrinsicWidth() = intrinsicSize

  override fun getIntrinsicHeight() = intrinsicSize

  override fun setTintList(tint: ColorStateList?) {
    this.tint = tint
    updateColor()
  }

  override fun isStateful() = tint?.isStateful == true

  override fun onStateChange(state: IntArray) = updateColor()

  private fun updateColor(): Boolean {
    val color = tint?.let { it.getColorForState(state, it.defaultColor) } ?: return false
    if (color == paint.color) return false
    paint.color = color
    invalidateSelf()
    return true
  }

  override fun setAlpha(alpha: Int) {
    paint.alpha = alpha
  }

  override fun setColorFilter(colorFilter: ColorFilter?) {
    paint.colorFilter = colorFilter
  }

  @Deprecated("Deprecated in Java")
  override fun getOpacity() = PixelFormat.TRANSLUCENT

  private companion object {
    const val STEP_MS = 130L
    // A visible arc: a sweep starts and ends empty.
    const val REST_MS = 5.0 * STEP_MS
    const val SWEEP_MS = 1333.0
    const val ROTATION_MS = 4444.0

    val TRIM_START =
      PathInterpolator(Path().apply { lineTo(0.5f, 0f); cubicTo(0.7f, 0f, 0.6f, 1f, 1f, 1f) })
    val TRIM_END =
      PathInterpolator(Path().apply { cubicTo(0.2f, 0f, 0.1f, 1f, 0.5f, 1f); lineTo(1f, 1f) })
  }
}
