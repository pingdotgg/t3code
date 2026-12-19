package expo.modules.t3screenrecording

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.Chronometer
import android.widget.ImageView
import android.widget.LinearLayout
import kotlin.math.abs
import kotlin.math.roundToInt

private const val PILL_COLOR = 0xFFE5484D.toInt()

/** A draggable red pill drawn over other apps; tapping it stops the recording. */
internal class RecordingOverlay(
  private val context: Context,
  stopLabel: String,
  startedAt: Long,
  onStop: () -> Unit,
) {
  private val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as WindowManager
  private val chronometer = Chronometer(context).apply {
    base = startedAt
    setTextColor(Color.WHITE)
    setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
  }
  private val view = LinearLayout(context).apply {
    orientation = LinearLayout.HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
    setPadding(dp(10), dp(6), dp(14), dp(6))
    background = GradientDrawable().apply {
      setColor(PILL_COLOR)
      cornerRadius = dp(24).toFloat()
    }
    elevation = dp(4).toFloat()
    contentDescription = stopLabel
    addView(
      ImageView(context).apply { setImageResource(R.drawable.t3_screen_recording_stop) },
      LinearLayout.LayoutParams(dp(20), dp(20)).apply { marginEnd = dp(6) },
    )
    addView(chronometer)
    setOnClickListener { onStop() }
  }
  private val params = WindowManager.LayoutParams(
    WindowManager.LayoutParams.WRAP_CONTENT,
    WindowManager.LayoutParams.WRAP_CONTENT,
    overlayType(),
    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
    PixelFormat.TRANSLUCENT,
  ).apply {
    gravity = Gravity.TOP or Gravity.START
    x = dp(16)
    y = dp(120)
  }

  fun show() {
    view.setOnTouchListener(DragToMove())
    windowManager.addView(view, params)
    chronometer.start()
  }

  fun remove() {
    chronometer.stop()
    runCatching { windowManager.removeView(view) }
  }

  private fun dp(value: Int): Int =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), context.resources.displayMetrics)
      .roundToInt()

  /** Moves the pill with the finger; a touch that doesn't move is a click. */
  private inner class DragToMove : View.OnTouchListener {
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var startX = 0
    private var startY = 0
    private var dragging = false

    @SuppressLint("ClickableViewAccessibility") // Taps go through performClick below.
    override fun onTouch(view: View, event: MotionEvent): Boolean {
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          downX = event.rawX
          downY = event.rawY
          startX = params.x
          startY = params.y
          dragging = false
        }
        MotionEvent.ACTION_MOVE -> {
          val dx = event.rawX - downX
          val dy = event.rawY - downY
          if (!dragging && (abs(dx) > slop || abs(dy) > slop)) dragging = true
          if (dragging) {
            params.x = startX + dx.roundToInt()
            params.y = startY + dy.roundToInt()
            windowManager.updateViewLayout(view, params)
          }
        }
        MotionEvent.ACTION_UP -> if (!dragging) view.performClick()
      }
      return true
    }
  }
}

private fun overlayType(): Int =
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
  } else {
    @Suppress("DEPRECATION")
    WindowManager.LayoutParams.TYPE_PHONE
  }
