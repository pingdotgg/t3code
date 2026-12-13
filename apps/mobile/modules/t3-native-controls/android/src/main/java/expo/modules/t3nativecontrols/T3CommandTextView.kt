package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Typeface
import android.text.Layout
import android.text.Spannable
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.widget.TextView
import androidx.core.widget.TextViewCompat
import com.facebook.react.common.assets.ReactFontManager
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.views.ExpoView
import kotlin.math.roundToInt

class T3CommandTextModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3CommandText")
    View(T3CommandTextView::class) {
      Prop("command") { view: T3CommandTextView, command: CommandText -> view.display(command) }
    }
  }
}

class CommandText : Record {
  @Field val text: String = ""

  @Field val colors: IntArray = intArrayOf()

  @Field val fontFamily: String = "monospace"

  @Field val fontSize: Float = 12f

  @Field val foreground: Int = 0
}

class T3CommandTextView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true
  private var reportedHeight = -1
  private var colors = intArrayOf()
  private var next = 0
  private val colorFrame = Runnable { colorNextFrame() }

  private val label = TextView(context).apply {
    setTextIsSelectable(true)
    includeFontPadding = false
    breakStrategy = Layout.BREAK_STRATEGY_SIMPLE
    hyphenationFrequency = Layout.HYPHENATION_FREQUENCY_NONE
    setPadding(0, 0, 0, 0)
  }

  init {
    addView(label, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
  }

  fun display(command: CommandText) {
    removeCallbacks(colorFrame)
    label.typeface =
      ReactFontManager.getInstance().getTypeface(
        command.fontFamily,
        Typeface.NORMAL,
        context.assets
      )
    label.textSize = command.fontSize
    TextViewCompat.setLineHeight(label, (label.textSize * 1.5f).roundToInt())
    label.setTextColor(command.foreground)
    if (command.text.contentEquals(label.text)) {
      label.setTextKeepState(command.text, TextView.BufferType.SPANNABLE)
    } else {
      label.setText(command.text, TextView.BufferType.SPANNABLE)
    }
    colors = command.colors
    next = 0
    if (isAttachedToWindow) postOnAnimation(colorFrame)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (colors.isNotEmpty()) postOnAnimation(colorFrame)
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(colorFrame)
    super.onDetachedFromWindow()
  }

  private fun colorNextFrame() {
    if (!isAttachedToWindow) return
    // Foreground colors leave line breaks alone, so the selected text can stay in place.
    // Replacing it with a styled copy makes TextView lay out the whole command in one frame.
    val text = label.text as Spannable
    val deadline = System.nanoTime() + 3_000_000L
    val stop = minOf(colors.size, next + 3 * 128)
    while (next + 2 < stop) {
      val start = colors[next]
      val end = colors[next + 1]
      val color = colors[next + 2]
      next += 3
      if (start >= 0 && start < end && end <= text.length) {
        text.setSpan(ForegroundColorSpan(color), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
      if (System.nanoTime() >= deadline) break
    }
    label.invalidate()
    if (next + 2 < colors.size) {
      postOnAnimation(colorFrame)
    } else {
      colors = intArrayOf()
    }
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // A narrower column wraps more lines. Measuring against the previous height clips them.
    super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
    val height = measuredHeight
    if (measuredWidth > 0 && height != reportedHeight) {
      reportedHeight = height
      shadowNodeProxy.setStyleSize(null, height.toDouble() / resources.displayMetrics.density)
    }
    setMeasuredDimension(measuredWidth, resolveSize(height, heightMeasureSpec))
  }
}
