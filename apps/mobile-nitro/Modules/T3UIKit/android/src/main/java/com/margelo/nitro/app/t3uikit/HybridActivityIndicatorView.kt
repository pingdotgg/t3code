package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.res.Configuration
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
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// The platform's indeterminate circular ProgressBar, stepped instead of animated per frame.
class HybridActivityIndicatorView
private constructor(
  override val nativeState: ViewState,
) : HybridActivityIndicatorViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  companion object : HybridActivityIndicatorViewSpec.Companion {
    override fun constructor(): HybridActivityIndicatorView {
      val context = AndroidHost.context
      val dark =
        context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
          Configuration.UI_MODE_NIGHT_YES
      // apps/mobile's spinners are icon-muted (#71717b / #818181), not Material's primary.
      val view = steppedSpinner(context, if (dark) 0xFF818181.toInt() else 0xFF71717B.toInt())
      return HybridActivityIndicatorView(ViewState(view))
    }
  }
}

private const val SPINNER_STEP_MS = 125L

internal fun steppedSpinner(context: Context, color: Int, style: Int = android.R.attr.progressBarStyle): ProgressBar {
  val arc = SteppedArcDrawable(color)
  val view = ProgressBar(context, null, style).apply { indeterminateDrawable = arc }
  // The attach listener it registers on the view keeps the timer alive.
  VisibleStepTimer(view, SPINNER_STEP_MS, { arc.resume() }) {
    arc.step()
    SPINNER_STEP_MS
  }
  return view
}

/**
 * Material's indeterminate spinner (progress_indeterminate_material over
 * vector_drawable_progress_bar_medium) drawn for a point in time, so it can advance in steps.
 */
private class SteppedArcDrawable(color: Int) : Drawable(), Animatable {
  private val paint =
    Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.STROKE
      strokeCap = Paint.Cap.SQUARE
      this.color = color
    }
  // Mid-sweep, so the arc is long when it never animates (animations off).
  private var timeMs = TRIM_MS / 2
  private var steppedAt = 0L

  fun resume() {
    steppedAt = SystemClock.uptimeMillis()
  }

  fun step() {
    val now = SystemClock.uptimeMillis()
    timeMs += now - steppedAt
    steppedAt = now
    invalidateSelf()
  }

  override fun draw(canvas: Canvas) {
    val scale = minOf(bounds.width(), bounds.height()) / VIEWPORT
    val centerX = bounds.exactCenterX()
    val centerY = bounds.exactCenterY()
    val radius = RADIUS * scale
    val trim = (timeMs % TRIM_MS).toFloat() / TRIM_MS
    val start = 0.75f * TRIM_START.getInterpolation(trim)
    val end = 0.03f + 0.75f * TRIM_END.getInterpolation(trim)
    paint.strokeWidth = STROKE_WIDTH * scale
    canvas.save()
    canvas.rotate(720f * (timeMs % ROTATION_MS) / ROTATION_MS, centerX, centerY)
    canvas.drawArc(
      centerX - radius,
      centerY - radius,
      centerX + radius,
      centerY + radius,
      -90f + (start + 0.25f * trim) * 360f,
      (end - start) * 360f,
      false,
      paint,
    )
    canvas.restore()
  }

  override fun setAlpha(alpha: Int) {
    paint.alpha = alpha
  }

  override fun setColorFilter(colorFilter: ColorFilter?) {
    paint.colorFilter = colorFilter
  }

  @Deprecated("Deprecated in Java")
  override fun getOpacity(): Int = PixelFormat.TRANSLUCENT

  // ProgressBar repaints itself every frame for an indeterminate drawable that is not Animatable.
  // VisibleStepTimer drives this one, so its start and stop calls do nothing.
  override fun start() {}

  override fun stop() {}

  override fun isRunning(): Boolean = false

  private companion object {
    const val VIEWPORT = 48f
    const val RADIUS = 19f
    const val STROKE_WIDTH = 4f
    const val TRIM_MS = 1333L
    const val ROTATION_MS = 6665L

    val TRIM_START =
      PathInterpolator(
        Path().apply {
          moveTo(0f, 0f)
          lineTo(0.5f, 0f)
          cubicTo(0.7f, 0f, 0.6f, 1f, 1f, 1f)
        },
      )
    val TRIM_END =
      PathInterpolator(
        Path().apply {
          moveTo(0f, 0f)
          cubicTo(0.2f, 0f, 0.1f, 1f, 0.5f, 1f)
          lineTo(1f, 1f)
        },
      )
  }
}
