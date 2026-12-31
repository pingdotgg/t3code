package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Shader
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

class T3WorkShimmerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3WorkShimmer")

    View(T3WorkShimmerView::class) {
      Prop("active") { view: T3WorkShimmerView, value: Boolean -> view.active = value }
      Prop("highlightColor") { view: T3WorkShimmerView, value: Int -> view.setHighlightColor(value) }
      Prop("highlightInset") { view: T3WorkShimmerView, value: Float -> view.highlightInset = value }
    }
  }
}

/**
 * Sweeps a highlight over a working row by tinting the pixels its children already drew, so the
 * row is laid out and drawn once: no mask view and no second copy. The band takes 9 positions per
 * sweep, then rests, on a timer rather than per frame; Android asks for a high refresh rate while
 * a view redraws less than 100 ms apart.
 */
class T3WorkShimmerView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val density = resources.displayMetrics.density
  private val bandWidth = BAND_DP * density
  private val handler = Handler(Looper.getMainLooper())
  private val paint = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_ATOP) }
  private var step = 0
  private var running = false
  private var attached = false

  /** Leading width in dp the band leaves alone: an icon with colours of its own. */
  var highlightInset = 0f

  var active = false
    set(value) {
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
    setWillNotDraw(false)
  }

  fun setHighlightColor(color: Int) {
    // Half the band, mirrored: one seven-stop gradient crashes the emulator's software renderer.
    paint.shader =
      LinearGradient(
        0f,
        0f,
        bandWidth / 2f,
        0f,
        floatArrayOf(0f, 0.12f, 0.55f, 1f)
          .map { Color.argb((it * 255).toInt(), Color.red(color), Color.green(color), Color.blue(color)) }
          .toIntArray(),
        floatArrayOf(0f, 0.3f, 0.7f, 1f),
        Shader.TileMode.MIRROR
      )
    invalidate()
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true
    updateRunning()
  }

  override fun onDetachedFromWindow() {
    attached = false
    updateRunning()
    super.onDetachedFromWindow()
  }

  private fun updateRunning() {
    val next = active && attached
    if (next == running) return
    running = next
    handler.removeCallbacks(advance)
    step = 0
    invalidate()
    if (next) handler.postDelayed(advance, STEP_MS)
  }

  override fun dispatchDraw(canvas: Canvas) {
    // Step 0 and the last step both sit just off the content.
    val x = -bandWidth + step.toFloat() / STEPS * (width + bandWidth)
    if (step == 0 || x >= width || paint.shader == null) {
      super.dispatchDraw(canvas)
      return
    }
    // The tint only keeps to the row's own pixels when the row is drawn alone into a layer.
    val layer = canvas.saveLayer(0f, 0f, width.toFloat(), height.toFloat(), null)
    super.dispatchDraw(canvas)
    canvas.clipRect(highlightInset * density, 0f, width.toFloat(), height.toFloat())
    canvas.translate(x, 0f)
    canvas.drawRect(0f, 0f, bandWidth, height.toFloat(), paint)
    canvas.restoreToCount(layer)
  }

  private companion object {
    const val BAND_DP = 72f
    const val STEPS = 9
    const val STEP_MS = 1350L / STEPS
    const val PAUSE_MS = 1450L
  }
}
