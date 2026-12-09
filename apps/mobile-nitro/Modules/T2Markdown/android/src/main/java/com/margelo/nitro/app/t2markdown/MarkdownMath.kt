package com.margelo.nitro.app.t3markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.os.Looper
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.AbsoluteSizeSpan
import android.text.style.LeadingMarginSpan
import android.text.style.ReplacementSpan
import android.util.LruCache
import android.util.TypedValue
import android.view.View
import com.margelo.nitro.renderer.AndroidHost
import io.ratex.DisplayList
import io.ratex.RaTeXEngine
import io.ratex.RaTeXFontLoader
import io.ratex.RaTeXRenderer
import org.json.JSONArray
import kotlin.math.ceil
import kotlin.math.roundToInt

private data class FormulaKey(val tex: String, val display: Boolean, val color: Int)

// Layout is independent of font size. Share it between prewarming and successive streaming updates.
private class FormulaLayout(val displayList: DisplayList?)

private val layouts = object : LruCache<FormulaKey, FormulaLayout>(4096) {
  override fun sizeOf(key: FormulaKey, value: FormulaLayout) =
    1 + key.tex.length / 64 + (value.displayList?.items?.size ?: 0)
}

private val numericReference = Regex("&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});")

private fun DisplayList.renderer(size: Float) = RaTeXRenderer(this, size) { RaTeXFontLoader.getTypeface(it) }

internal class FormulaSpan(
  val formula: Formula,
  val viewport: Int = 0,
  val overlaySize: Float = 0f,
  val overlayHeight: Int = 0,
) : ReplacementSpan() {
  private var cached: RaTeXRenderer? = null

  fun renderer(size: Float): RaTeXRenderer {
    cached?.let { if (it.fontSize == size) return it }
    return requireNotNull(formula.layout).renderer(size).also { cached = it }
  }

  override fun getSize(paint: Paint, text: CharSequence, start: Int, end: Int, fm: Paint.FontMetricsInt?): Int {
    if (viewport > 0) {
      if (fm != null) {
        fm.ascent = -overlayHeight
        fm.top = -overlayHeight
        fm.descent = 0
        fm.bottom = 0
      }
      return viewport
    }
    val renderer = renderer(paint.textSize)
    if (fm != null) {
      paint.getFontMetricsInt(fm)
      fm.ascent = minOf(fm.ascent, -ceil(renderer.heightPx).toInt())
      fm.descent = maxOf(fm.descent, ceil(renderer.depthPx).toInt())
      fm.top = minOf(fm.top, fm.ascent)
      fm.bottom = maxOf(fm.bottom, fm.descent)
    }
    return ceil(renderer.widthPx).toInt()
  }

  override fun draw(
    canvas: Canvas, text: CharSequence, start: Int, end: Int, x: Float,
    top: Int, y: Int, bottom: Int, paint: Paint,
  ) {
    if (viewport > 0) return
    val renderer = renderer(paint.textSize)
    val saved = canvas.save()
    canvas.translate(x, y - renderer.heightPx)
    renderer.draw(canvas)
    canvas.restoreToCount(saved)
  }
}

// StaticLayout can be shared across views and prewarmed at another width. Only the measured
// copy reserves space for scrollable formulas. Tables keep their spans at natural width.
internal fun fitFormulas(text: CharSequence, width: Int, paint: Paint, style: MarkdownStyle): CharSequence {
  if (text !is Spanned || width <= 0) return text
  var fitted: SpannableString? = null
  for (span in text.getSpans(0, text.length, FormulaSpan::class.java)) {
    val start = text.getSpanStart(span)
    val end = text.getSpanEnd(span)
    val indent = text.getSpans(start, end, LeadingMarginSpan::class.java).sumOf { it.getLeadingMargin(false) }
    val available = (width - indent).coerceAtLeast(1)
    val formula = span.formula
    val metrics = AndroidHost.context.resources.displayMetrics
    val size = if (formula.display) {
      TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, style.mathFontSize, metrics)
    } else {
      text.getSpans(start, end, AbsoluteSizeSpan::class.java).lastOrNull()?.size?.toFloat() ?: paint.textSize
    }
    val renderer = span.renderer(size)
    if (!formula.display && renderer.widthPx <= available) continue
    val inset = if (formula.display) style.mathPadding * metrics.density else 0f
    val height = ceil(maxOf(renderer.totalHeightPx + 2 * inset, MIN_TOUCH_TARGET_DP * metrics.density)).toInt()
    val result = fitted ?: SpannableString(text).also { fitted = it }
    // Include a trailing space in the reservation so it cannot wrap onto a line of its own.
    val limit = if (text.getOrNull(end) == ' ') end + 1 else end
    result.removeSpan(span)
    result.setSpan(FormulaSpan(formula, available, size, height), start, limit, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
  }
  return fitted ?: text
}

internal class Formula(val offset: Int, val source: String, val display: Boolean, val layout: DisplayList?)

/**
 * Protect parser-owned formulas from line splitting, emphasis and link detection. Each occupies one
 * unused private-use character until the surrounding Markdown is styled. Restore the authored text
 * underneath the span so Android selection, copy and Cite all see TeX.
 */
internal class MarkdownMath(raw: String, json: String, style: MarkdownStyle) {
  private val formulas = HashMap<Char, Formula>()
  val markdown: String
  var needsLayout = false
    private set

  private fun layout(tex: String, display: Boolean, color: Int): DisplayList? {
    val key = FormulaKey(tex, display, color)
    layouts.get(key)?.let { return it.displayList }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      needsLayout = true
      return null
    }
    try {
      RaTeXFontLoader.ensureLoaded(AndroidHost.context)
    } catch (_: Exception) {
      // A detached host can interrupt font setup. Keep both caches clear for the next bind.
      needsLayout = true
      return null
    }
    val parsed = try {
      RaTeXEngine.parseBlocking(tex, display, color)
    } catch (_: Exception) {
      // Cache invalid TeX as a completed result so streaming updates keep it as source.
      null
    }
    layouts.put(key, FormulaLayout(parsed))
    return parsed
  }

  init {
    val ranges = JSONArray(json)
    val reserved = HashSet<Char>()
    for (c in raw) if (c in '\uE000'..'\uF8FF') reserved.add(c)
    if (raw.contains("&#")) {
      for (match in numericReference.findAll(raw)) {
        HybridT3MarkdownView.decodeEntity(match.groupValues[1])?.singleOrNull()?.let { reserved.add(it) }
      }
    }
    var marker = '\uE000'
    var offset = 0
    markdown = buildString {
      for (i in 0 until ranges.length()) {
        val range = ranges.getJSONObject(i)
        val start = range.getInt("start")
        val end = range.getInt("end")
        if (start < offset || end > raw.length || start >= end) continue
        while (marker <= '\uF8FF' && marker in reserved) marker++
        if (marker > '\uF8FF') break
        val display = range.getBoolean("display")
        val tex = range.getString("tex").replace("\r\n", "\n").replace('\r', '\n')
        formulas[marker] = Formula(start, raw.substring(start, end), display, layout(tex, display, style.bodyColor))
        append(raw, offset, start)
        append(marker++)
        offset = end
      }
      append(raw, offset, raw.length)
    }
  }

  fun containsFormula(line: String): Boolean = line.any { it in formulas }

  fun isDisplay(line: String): Boolean = line.singleOrNull()?.let { formulas[it]?.display } == true

  fun block(line: String): Formula? =
    line.singleOrNull()?.let { formulas[it] }?.takeIf { it.display && it.layout != null }

  fun restore(text: String): String = buildString {
    for (char in text) {
      val formula = formulas[char]
      if (formula == null) append(char) else append(formula.source)
    }
  }

  fun expand(text: SpannableStringBuilder): Boolean {
    var hasMath = false
    for (index in text.length - 1 downTo 0) {
      val formula = formulas[text[index]] ?: continue
      val source = if (formula.layout == null) formula.source else formula.source.replace('\n', ' ').replace('\r', ' ')
      text.replace(index, index + 1, source)
      if (formula.layout != null) {
        text.setSpan(FormulaSpan(formula), index, index + source.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        hasMath = true
      }
    }
    return hasMath
  }
}

internal class MathSegment(val formula: Formula, override val quoteDepth: Int) : MarkdownSegment() {
  override fun sameContent(other: MarkdownSegment) = other is MathSegment && formula.source == other.formula.source
}

// The timeline can replace the native row when a streaming reply completes.
private data class FormulaPosition(val message: String, val offset: Int, val sourceHash: Int)
private val scrollOffsets = LruCache<FormulaPosition, Int>(128)

internal class MathBlockView(context: Context) : BlockScrollView(context) {
  private var position: FormulaPosition? = null
  private var restoreX: Int? = null
  private var bound: Formula? = null
  private var boundSize = 0f
  private var boundStyle: MarkdownStyle? = null
  private val equation = object : View(context) {
    var renderer: RaTeXRenderer? = null

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
      val math = renderer ?: return super.onMeasure(widthMeasureSpec, heightMeasureSpec)
      setMeasuredDimension(
        resolveSize(ceil(math.widthPx).toInt() + paddingLeft + paddingRight, widthMeasureSpec),
        maxOf(minimumHeight, ceil(math.totalHeightPx).toInt() + paddingTop + paddingBottom),
      )
    }

    override fun onDraw(canvas: Canvas) {
      val math = renderer ?: return
      val saved = canvas.save()
      canvas.translate((width - math.widthPx) / 2f, (height - math.totalHeightPx) / 2f)
      math.draw(canvas)
      canvas.restoreToCount(saved)
    }
  }

  init {
    outlineProvider = RoundedOutline(BLOCK_RADIUS_DP * resources.displayMetrics.density)
    clipToOutline = true
    isFillViewport = true
    equation.minimumHeight = ceil(MIN_TOUCH_TARGET_DP * resources.displayMetrics.density).toInt()
    addView(equation)
  }

  override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
    super.onScrollChanged(l, t, oldl, oldt)
    val key = position ?: return
    if (restoreX == null) {
      if (l > 0) scrollOffsets.put(key, l) else scrollOffsets.remove(key)
    }
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    super.onLayout(changed, l, t, r, b)
    restoreX?.let {
      scrollTo(it, 0)
      restoreX = null
    }
  }

  fun bind(
    formula: Formula,
    style: MarkdownStyle,
    message: String,
    size: Float = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, style.mathFontSize, resources.displayMetrics),
  ) {
    val key = if (message.isEmpty()) null else FormulaPosition(message, formula.offset, formula.source.hashCode())
    val sameFormula = position == key && bound?.source == formula.source
    if (sameFormula && boundStyle === style && boundSize == size) return
    bound = formula
    boundSize = size
    boundStyle = style
    val inset = if (formula.display) (style.mathPadding * resources.displayMetrics.density).roundToInt() else 0
    setBackgroundColor(if (formula.display) style.mathBackground else 0)
    equation.setPadding(inset, inset, inset, inset)
    equation.renderer = formula.layout?.renderer(size)
    equation.contentDescription = formula.source
    equation.setOnLongClickListener {
      context.getSystemService(ClipboardManager::class.java)?.setPrimaryClip(
        ClipData.newPlainText(style.copyLabel, formula.source),
      )
      true
    }
    position = key
    if (!sameFormula) restoreX = key?.let { scrollOffsets.get(it) } ?: 0
    equation.requestLayout()
    equation.invalidate()
  }
}
