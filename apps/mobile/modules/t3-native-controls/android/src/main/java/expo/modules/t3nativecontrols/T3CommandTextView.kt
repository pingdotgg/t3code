package expo.modules.t3nativecontrols

import android.content.Context
import android.graphics.Typeface
import android.text.GetChars
import android.text.Layout
import android.text.Spannable
import android.text.Spanned
import android.text.SpannableString
import android.text.TextPaint
import android.text.style.CharacterStyle
import android.text.style.UpdateAppearance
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

private class Tint(val start: Int, val end: Int, val color: Int) :
  CharacterStyle(), UpdateAppearance {
  override fun updateDrawState(paint: TextPaint) {
    paint.color = color
  }
}

// The JS highlighter produces sorted, disjoint ranges. Keep Android's selection
// markers in the normal span store and find the syntax colors for each draw.
private class CommandSpannable(
  private val base: SpannableString,
  colors: IntArray
) : Spannable by base, GetChars {
  private var ranges = emptyList<Tint>()

  private object Recolor : UpdateAppearance

  init {
    readColors(colors)
  }

  override fun toString() = base.toString()

  // Copying a selection should leave the syntax spans behind.
  override fun subSequence(
    startIndex: Int,
    endIndex: Int
  ) = toString().substring(startIndex, endIndex)

  // GetChars lets Android copy a line in bulk during layout.
  override fun getChars(start: Int, end: Int, dest: CharArray, destoff: Int) {
    base.toString().toCharArray(dest, destoff, start, end)
  }

  fun recolor(colors: IntArray) {
    readColors(colors)
    // TextView caches hardware display lists. A single appearance change evicts
    // those lines even when the new theme keeps the same foreground color.
    setSpan(Recolor, 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
  }

  private fun readColors(colors: IntArray) {
    ranges = buildList(colors.size / 3) {
      for (i in 0 until colors.size - 2 step 3) {
        val start = colors[i]
        val end = colors[i + 1]
        if (start >= (lastOrNull()?.end ?: 0) && start < end && end <= length) {
          add(Tint(start, end, colors[i + 2]))
        }
      }
    }
  }

  private fun firstEndingAfter(offset: Int): Int {
    val index = ranges.binarySearch { it.end.compareTo(offset) }
    return if (index >= 0) index + 1 else index.inv()
  }

  override fun getSpanStart(tag: Any?) = if (tag is Tint) tag.start else base.getSpanStart(tag)

  override fun getSpanEnd(tag: Any?) = if (tag is Tint) tag.end else base.getSpanEnd(tag)

  override fun getSpanFlags(tag: Any?) =
    if (tag is Tint) Spanned.SPAN_EXCLUSIVE_EXCLUSIVE else base.getSpanFlags(tag)

  override fun <T> getSpans(start: Int, end: Int, kind: Class<T>?): Array<T> {
    @Suppress("UNCHECKED_CAST")
    val type = kind ?: (Any::class.java as Class<T>)
    val platform = base.getSpans(start, end, type)
    if (!type.isAssignableFrom(Tint::class.java)) return platform
    // A point query includes the color on either side of the cursor.
    val first = firstEndingAfter(if (start == end) start - 1 else start)
    val lastOffset = if (start == end) end else end - 1
    var limit = first
    while (limit < ranges.size && ranges[limit].start <= lastOffset) limit++
    return if (first == limit) {
      platform
    } else {
      val result = java.util.Arrays.copyOf(platform, platform.size + limit - first)
      for (i in first until limit) result[platform.size + i - first] = type.cast(ranges[i])
      result
    }
  }

  override fun nextSpanTransition(start: Int, limit: Int, kind: Class<*>?): Int {
    val next = base.nextSpanTransition(start, limit, kind)
    if (kind != null && !kind.isAssignableFrom(Tint::class.java)) return next
    val color = ranges.getOrNull(firstEndingAfter(start))
    return when {
      color == null -> next
      color.start > start -> minOf(next, color.start)
      else -> minOf(next, color.end)
    }
  }
}

class T3CommandTextView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true
  private var reportedHeightDp = -1.0
  private val label = TextView(context).apply {
    // TextView's default factory would copy the text and lose the color lookup.
    setSpannableFactory(
      object : Spannable.Factory() {
        override fun newSpannable(source: CharSequence): Spannable =
          source as? CommandSpannable ?: SpannableString(source)
      }
    )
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
    label.typeface =
      ReactFontManager.getInstance().getTypeface(
        command.fontFamily,
        Typeface.NORMAL,
        context.assets
      )
    label.textSize = command.fontSize
    TextViewCompat.setLineHeight(label, (label.textSize * 1.5f).roundToInt())
    label.setTextColor(command.foreground)
    val current = label.text as? CommandSpannable
    if (current != null && command.text.contentEquals(current)) {
      current.recolor(command.colors)
    } else {
      val text = CommandSpannable(SpannableString(command.text), command.colors)
      label.setText(text, TextView.BufferType.SPANNABLE)
    }
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    // A narrower column wraps more lines. Measuring against the previous height clips them.
    super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
    val height = measuredHeight
    val heightDp = height.toDouble() / resources.displayMetrics.density
    if (measuredWidth > 0 && heightDp != reportedHeightDp) {
      // Expo can drop a size update flushed before Fabric attaches the state wrapper.
      if (stateWrapper != null) reportedHeightDp = heightDp
      shadowNodeProxy.setStyleSize(null, heightDp)
    }
    setMeasuredDimension(measuredWidth, resolveSize(height, heightMeasureSpec))
  }
}
