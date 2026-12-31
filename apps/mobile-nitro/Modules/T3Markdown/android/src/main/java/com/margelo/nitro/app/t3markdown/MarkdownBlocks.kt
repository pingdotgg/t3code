package com.margelo.nitro.app.t3markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Region
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.text.Layout
import android.text.Selection
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextDirectionHeuristics
import android.text.TextPaint
import android.text.TextUtils
import android.text.style.BackgroundColorSpan
import android.util.TypedValue
import android.view.ActionMode
import android.view.HapticFeedbackConstants
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.widget.HorizontalScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.customview.widget.ExploreByTouchHelper
import androidx.recyclerview.widget.RecyclerView
import com.margelo.nitro.app.t3platform.canWriteClipboard
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * One vertical slice of a document. Text is one `TextView` of spans; a code block and a table are
 * views of their own, because they scroll sideways. `marginTop` is the gap above the slice, and
 * `barsAbove` how many enclosing quotes run on through that gap.
 */
internal sealed class MarkdownSegment {
  var marginTop = 0
  var barsAbove = 0

  /** Differs when the same characters link elsewhere (see RenderContext.linkStamp). */
  var linkStamp = 0
  open val quoteDepth: Int get() = 0

  abstract fun sameContent(other: MarkdownSegment): Boolean
}

/** `blockImages` are the images that fill their line, which need its width before they are measured. */
internal class TextSegment(
  val text: CharSequence,
  val blockImages: Array<MarkdownImageSpan>,
  val hasMath: Boolean,
) : MarkdownSegment() {
  @Volatile private var cachedLayout: StaticLayout? = null
  @Volatile private var cachedWidthPx = -1
  @Volatile private var cachedTextSizePx = -1f
  @Volatile private var cachedColor = 0
  @Volatile private var cachedLinkColor = 0
  @Volatile private var cachedMeasuredWidth = 0

  fun layoutFor(
    availablePx: Int,
    textSizePx: Float,
    style: MarkdownStyle,
    density: Float,
    exact: Boolean,
  ): StaticLayout {
    val color = style.bodyColor
    val linkColor = style.linkColor
    val keyWidth = if (availablePx > 0) availablePx else 0
    val existing = cachedLayout
    if (
      existing != null &&
      cachedWidthPx == keyWidth &&
      cachedTextSizePx == textSizePx &&
      cachedColor == color &&
      cachedLinkColor == linkColor
    ) {
      return existing
    }
    synchronized(this) {
      val recheck = cachedLayout
      if (
        recheck != null &&
        cachedWidthPx == keyWidth &&
        cachedTextSizePx == textSizePx &&
        cachedColor == color &&
        cachedLinkColor == linkColor
      ) {
        return recheck
      }
      if (blockImages.isNotEmpty()) {
        for (image in blockImages) image.availablePx = availablePx
      }
      val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
      paint.density = density
      paint.textSize = textSizePx
      paint.color = color
      paint.linkColor = linkColor
      val layoutWidth = if (availablePx > 0) {
        availablePx
      } else {
        ceil(Layout.getDesiredWidth(text, paint)).toInt().coerceAtLeast(1)
      }
      val fitted = if (hasMath) fitFormulas(text, layoutWidth, paint, style) else text
      var built = StaticLayout.Builder.obtain(fitted, 0, fitted.length, paint, layoutWidth)
        .setIncludePad(false)
        .setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE)
        .setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE)
        .build()
      var widest = 0f
      for (i in 0 until built.lineCount) {
        widest = max(widest, built.getLineWidth(i))
      }
      val measuredW = ceil(widest).toInt().coerceIn(0, layoutWidth)
      // For narrow pure-RTL paragraphs, ALIGN_NORMAL aligns to layoutWidth; shrink to match content width.
      if (!exact && measuredW in 1 until layoutWidth && built.lineCount > 0 && built.getParagraphDirection(0) < 0) {
        built = StaticLayout.Builder.obtain(fitted, 0, fitted.length, paint, measuredW)
          .setIncludePad(false)
          .setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE)
          .setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE)
          .build()
      }
      cachedMeasuredWidth = measuredW
      cachedWidthPx = keyWidth
      cachedTextSizePx = textSizePx
      cachedColor = color
      cachedLinkColor = linkColor
      cachedLayout = built
      return built
    }
  }

  fun measuredWidthFor(layout: StaticLayout, exact: Boolean, availablePx: Int): Int =
    if (exact) availablePx else if (cachedLayout === layout) cachedMeasuredWidth else layout.width

  fun hasCachedLayout(widthPx: Int): Boolean = cachedLayout != null && cachedWidthPx == widthPx

  override fun sameContent(other: MarkdownSegment): Boolean =
    other is TextSegment && hasMath == other.hasMath && TextUtils.equals(text, other.text)
}

/** A code block. Its lines never wrap, so the layout is built once and shared by every view of it. */
internal class CodeSegment(
  val code: String,
  val language: String,
  private val text: CharSequence,
  override val quoteDepth: Int,
  private val fontSizePx: Float,
  private val color: Int,
) : MarkdownSegment() {
  val layout: StaticLayout by lazy {
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
    paint.typeface = Typeface.MONOSPACE
    paint.textSize = fontSizePx
    paint.color = color
    val width = ceil(Layout.getDesiredWidth(text, paint)).toInt().coerceAtLeast(1)
    StaticLayout.Builder.obtain(text, 0, text.length, paint, width)
      .setIncludePad(false)
      .setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE)
      .setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE)
      .setTextDirection(TextDirectionHeuristics.LTR)
      .build()
  }

  override fun sameContent(other: MarkdownSegment): Boolean =
    other is CodeSegment && code == other.code && language == other.language
}

/** A table's cells laid out: column widths come from the cells alone, never from the screen. */
internal class TableGrid(
  val columnWidths: IntArray,
  val rowHeights: IntArray,
  val cells: Array<Array<StaticLayout?>>,
  val border: Int,
  val padH: Int,
  val padV: Int,
) {
  val width = columnWidths.sum() + border
  val height = rowHeights.sum() + border

  class Row(val label: String, val bounds: Rect)

  // Pair body cells with their column header so blank cells do not shift column meaning.
  val accessibleRows by lazy {
    val headers = cells.firstOrNull()?.map { it?.text?.cellLabel() }.orEmpty()
    var top = 0
    cells.mapIndexed { index, rowCells ->
      val bottom = if (index == rowHeights.lastIndex) height else top + rowHeights[index]
      val label = rowCells.mapIndexedNotNull { col, cell ->
        val text = cell?.text?.cellLabel() ?: return@mapIndexedNotNull null
        if (index == 0) text else headers.getOrNull(col)?.let { "$it: $text" } ?: text
      }.joinToString(", ")
      val row = if (label.isEmpty()) null else Row(label, Rect(0, top, width, bottom))
      top = bottom
      row
    }
  }
}

internal class ListMarkerSpan

// Inline code has padding for its background. Images occupy one replacement character.
private fun CharSequence.plainText(includeImageAlt: Boolean, selection: TextView? = null): CharSequence {
  if (this !is Spanned) return this
  val images = getSpans(0, length, MarkdownImageSpan::class.java)
  val codes = getSpans(0, length, BackgroundColorSpan::class.java)
  val markers = getSpans(0, length, ListMarkerSpan::class.java)
  if (images.isEmpty() && codes.isEmpty() && markers.isEmpty()) return this
  val label = SpannableStringBuilder(this)
  if (selection != null) Selection.setSelection(label, selection.selectionStart, selection.selectionEnd)
  for (marker in markers) label.delete(label.getSpanStart(marker), label.getSpanEnd(marker))
  for (image in images) {
    val alt = if (includeImageAlt) image.alt.trim().ifEmpty { "image" } else ""
    label.replace(label.getSpanStart(image), label.getSpanEnd(image), alt)
  }
  for (code in codes) {
    val start = label.getSpanStart(code)
    val end = label.getSpanEnd(code)
    if (end - start >= 2 && label[start] == ' ' && label[end - 1] == ' ') {
      label.delete(end - 1, end).delete(start, start + 1)
    }
  }
  return label
}

private fun CharSequence.cellLabel(includeImageAlt: Boolean = true): String? {
  return plainText(includeImageAlt).toString().trim().ifEmpty { null }
}

internal class TableSegment(
  private val source: String,
  private val rows: List<List<CharSequence>>,
  private val alignments: List<Layout.Alignment>,
  override val quoteDepth: Int,
  private val tableStyle: MarkdownStyle,
  private val density: Float,
) : MarkdownSegment() {
  fun citationText(): String = rows.asSequence()
    .flatMap { it.asSequence().take(alignments.size) }
    .mapNotNull { it.cellLabel(includeImageAlt = false) }
    .joinToString("\n")

  val grid: TableGrid by lazy {
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
    paint.textSize = tableStyle.bodyFontSize * density
    paint.color = tableStyle.bodyColor
    val padH = (tableStyle.tableCellPaddingH * density).roundToInt()
    val padV = (tableStyle.tableCellPaddingV * density).roundToInt()
    val minColumn = (TABLE_MIN_COLUMN_DP * density).roundToInt()
    val maxText = (TABLE_MAX_COLUMN_DP * density).roundToInt()
    val columns = alignments.size
    val widths = IntArray(columns)
    for (column in 0 until columns) {
      var widest = 0
      var formulaWidth = 0
      for (row in rows) {
        val cell = row.getOrNull(column) ?: continue
        if (cell.isEmpty()) continue
        if (cell is Spanned) {
          for (span in cell.getSpans(0, cell.length, FormulaSpan::class.java)) {
            formulaWidth = max(formulaWidth, span.getSize(paint, cell, cell.getSpanStart(span), cell.getSpanEnd(span), null))
          }
        }
        widest = max(widest, ceil(Layout.getDesiredWidth(cell, paint)).toInt())
      }
      widths[column] = max(minColumn, max(formulaWidth, min(widest, maxText)) + padH * 2)
    }
    val metrics = paint.fontMetricsInt
    val emptyRow = metrics.descent - metrics.ascent
    val heights = IntArray(rows.size)
    val cells = Array(rows.size) { rowIndex ->
      val row = rows[rowIndex]
      var tallest = emptyRow
      val layouts = arrayOfNulls<StaticLayout>(columns)
      for (column in 0 until columns) {
        val cell = row.getOrNull(column) ?: continue
        if (cell.isEmpty()) continue
        val layout = StaticLayout.Builder
          .obtain(cell, 0, cell.length, paint, (widths[column] - padH * 2).coerceAtLeast(1))
          .setIncludePad(false)
          .setAlignment(alignments[column])
          .setBreakStrategy(Layout.BREAK_STRATEGY_SIMPLE)
          .build()
        layouts[column] = layout
        tallest = max(tallest, layout.height)
      }
      heights[rowIndex] = tallest + padV * 2
      layouts
    }
    val border = max(1, (tableStyle.blockBorderWidth * density).roundToInt())
    TableGrid(widths, heights, cells, border, padH, padV)
  }

  override fun sameContent(other: MarkdownSegment): Boolean =
    other is TableSegment && source == other.source
}

// The enriched-markdown renderer's column limits, which iOS and the React Native app share.
private const val TABLE_MIN_COLUMN_DP = 60f
private const val TABLE_MAX_COLUMN_DP = 300f
internal const val BLOCK_RADIUS_DP = 8f
internal const val MIN_TOUCH_TARGET_DP = 48f
private const val HEADER_LABEL_SCALE = 0.85f
private const val HEADER_ICON_SCALE = 1.08f
// How long the copy button shows its checkmark, as apps/mobile's CopyTextButton does.
private const val COPIED_MS = 1200L

/** `missingImages`: drawn with a placeholder for an image that was not loaded yet. `images`: those it draws, by URL. */
internal class RenderedDocument(
  val segments: List<MarkdownSegment>,
  val missingImages: Boolean,
  val images: Map<String, Bitmap>,
  val needsMath: Boolean = false,
)

/** What a document's views tell the hybrid view; one instance per document view. */
internal class MarkdownCallbacks {
  var mathScrollKey = ""
  var citeLabel = ""
  var onCite: ((String, Int, Int) -> Unit)? = null
  var onLinkClick: ((String) -> Unit)? = null
  var onLinkLongClick: ((url: String, anchor: View, x: Float, y: Float) -> Unit)? = null
  var onImageClick: ((String) -> Unit)? = null
  var onTextLongClick: ((view: MarkdownTextView, style: MarkdownStyle, x: Float, y: Float) -> Unit)? =
    null

  /** The tapped checkbox's index among the document's task items. */
  var onTaskClick: ((index: Int, checked: Boolean, text: String) -> Unit)? = null
}

/** The caret offset nearest a point of `layout`, in the layout's own coordinates, or -1 off its text. */
private fun offsetAt(layout: Layout, x: Int, y: Int): Int {
  if (y < 0 || y > layout.height) return -1
  val line = layout.getLineForVertical(y)
  if (x < layout.getLineLeft(line) || x > layout.getLineRight(line)) return -1
  return layout.getOffsetForHorizontal(line, x.toFloat())
}

/**
 * The image drawn at `x`, where `offset` is the caret nearest the touch. That caret also touches
 * whatever is next to the image, so the image has to be under the point itself.
 */
internal fun imageAt(layout: Layout, offset: Int, x: Int): String? {
  val spanned = layout.text as? Spanned ?: return null
  // Every image stands on this character. Checking it first keeps a touch off the span search.
  if (spanned.getOrNull(offset) != '\uFFFC' && spanned.getOrNull(offset - 1) != '\uFFFC') return null
  return spanned.getSpans(offset, offset, MarkdownImageSpan::class.java).firstOrNull { image ->
    val start = spanned.getSpanStart(image)
    if (layout.getLineForOffset(start) != layout.getLineForOffset(offset)) return@firstOrNull false
    val edge = layout.getPrimaryHorizontal(start)
    val width = image.getSize(layout.paint, spanned, start, spanned.getSpanEnd(image), null)
    val left = if (layout.isRtlCharAt(start)) edge - width else edge
    x >= left && x <= left + width
  }?.url
}

/** The link at the caret `offset` of `layout`. */
internal fun linkAt(layout: Layout, offset: Int): String? {
  val spanned = layout.text as? Spanned ?: return null
  val pill = spanned.getSpans(offset, offset, MarkdownPillLinkSpan::class.java).firstOrNull()
    ?: if (offset > 0) spanned.getSpans(offset - 1, offset, MarkdownPillLinkSpan::class.java).firstOrNull() else null
  if (pill != null) return pill.url
  return spanned.getSpans(offset, offset, MarkdownLinkSpan::class.java).firstOrNull()?.url
}

private fun withAlpha(color: Int, alpha: Int): Int = (color and 0x00FFFFFF) or (alpha shl 24)

/** The sideways scroller of a block wider than the message. */
internal open class BlockScrollView(context: Context) : HorizontalScrollView(context) {
  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private var startX = 0f
  private var startY = 0f
  private var deciding = false
  private var yieldedToParent = false

  // The timeline otherwise intercepts the first diagonal move before the child sees it.
  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (yieldedToParent && event.actionMasked != MotionEvent.ACTION_DOWN) return true
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        yieldedToParent = false
        startX = event.x
        startY = event.y
        deciding = canScrollHorizontally(-1) || canScrollHorizontally(1)
        if (deciding) parent?.requestDisallowInterceptTouchEvent(true)
      }
      MotionEvent.ACTION_MOVE -> if (deciding) {
        val dx = abs(event.x - startX)
        val dy = abs(event.y - startY)
        if (max(dx, dy) > slop) {
          deciding = false
          if (dy > dx) {
            // HorizontalScrollView checks dx alone and would block the parent again on this move.
            yieldedToParent = true
            val cancel = MotionEvent.obtain(event)
            cancel.action = MotionEvent.ACTION_CANCEL
            super.dispatchTouchEvent(cancel)
            cancel.recycle()
            parent?.requestDisallowInterceptTouchEvent(false)
            return true
          }
        }
      }
      MotionEvent.ACTION_CANCEL, MotionEvent.ACTION_UP -> deciding = false
    }
    return super.dispatchTouchEvent(event)
  }

  init {
    overScrollMode = View.OVER_SCROLL_NEVER
    isHorizontalScrollBarEnabled = false
    layoutDirection = View.LAYOUT_DIRECTION_LTR
  }
}

internal class RoundedOutline(private val radius: Float) : ViewOutlineProvider() {
  override fun getOutline(view: View, outline: Outline) {
    outline.setRoundRect(0, 0, view.width, view.height, radius)
  }
}

/** Draws a code block's shared layout inside its padding. */
private class CodeTextView(context: Context) : View(context) {
  var codeLayout: StaticLayout? = null
  var inset = 0

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val shown = codeLayout
    setMeasuredDimension((shown?.width ?: 0) + inset * 2, (shown?.height ?: 0) + inset * 2)
  }

  override fun onDraw(canvas: Canvas) {
    val shown = codeLayout ?: return
    canvas.translate(inset.toFloat(), inset.toFloat())
    shown.draw(canvas)
    canvas.translate(-inset.toFloat(), -inset.toFloat())
  }
}

/** The header's copy button: two sheets, or a checkmark for a moment after a copy. */
private class CopyButtonView(context: Context) : View(context) {
  var copied = false
    set(value) {
      if (field == value) return
      field = value
      invalidate()
    }
  var iconSize = 0f
  var iconRight = 0f
  var iconCenterY = 0f
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG)
  private val path = Path()

  init {
    stroke.style = Paint.Style.STROKE
    stroke.strokeJoin = Paint.Join.ROUND
    stroke.strokeCap = Paint.Cap.ROUND
  }

  fun setColor(color: Int) {
    stroke.color = color
  }

  override fun onDraw(canvas: Canvas) {
    val unit = iconSize / 24f
    val left = iconRight - iconSize
    val top = iconCenterY - iconSize / 2f
    stroke.strokeWidth = iconSize / 14f
    path.rewind()
    if (copied) {
      path.moveTo(left + 4f * unit, top + 12.5f * unit)
      path.lineTo(left + 9.5f * unit, top + 18f * unit)
      path.lineTo(left + 20f * unit, top + 6.5f * unit)
    } else {
      // The front sheet whole, and the back one where it shows behind it.
      path.addRoundRect(
        left + 9f * unit,
        top + 8f * unit,
        left + 20f * unit,
        top + 21f * unit,
        2f * unit,
        2f * unit,
        Path.Direction.CW,
      )
      path.moveTo(left + 15f * unit, top + 3f * unit)
      path.lineTo(left + 6f * unit, top + 3f * unit)
      path.quadTo(left + 4f * unit, top + 3f * unit, left + 4f * unit, top + 5f * unit)
      path.lineTo(left + 4f * unit, top + 16f * unit)
    }
    canvas.drawPath(path, stroke)
  }
}

/**
 * A fenced code block as the enriched-markdown renderer draws it on iOS: a header with the language
 * and a copy button, a divider, and the code below, scrolling sideways instead of wrapping.
 */
internal class CodeBlockView(context: Context) : ViewGroup(context) {
  private val density = resources.displayMetrics.density
  private val codeView = CodeTextView(context)
  private val scrollView = BlockScrollView(context)
  private val copyButton = CopyButtonView(context)
  private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG)
  private val label = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val box = RectF()
  private val radius = BLOCK_RADIUS_DP * density
  private val touchTarget = ceil(MIN_TOUCH_TARGET_DP * density).toInt()
  private var segment: CodeSegment? = null
  private var blockStyle: MarkdownStyle? = null
  private var inset = 0
  private var headerHeight = 0
  private val clearCopied = Runnable { showCopied(false) }

  init {
    setWillNotDraw(false)
    fill.style = Paint.Style.FILL
    stroke.style = Paint.Style.STROKE
    label.typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    outlineProvider = RoundedOutline(radius)
    clipToOutline = true
    scrollView.addView(codeView, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    addView(scrollView)
    addView(copyButton)
    copyButton.setOnClickListener { copyCode() }
  }

  fun bind(next: CodeSegment, style: MarkdownStyle) {
    if (segment === next && blockStyle === style) return
    if (blockStyle !== style) {
      blockStyle = style
      val fontSize = style.codeBlockFontSize * density
      label.textSize = fontSize * HEADER_LABEL_SCALE
      label.color = withAlpha(style.codeBlockColor, 0x99)
      inset = ceil((style.codeBlockPadding + style.blockBorderWidth) * density).toInt()
      val metrics = label.fontMetrics
      headerHeight = inset + ceil(metrics.descent - metrics.ascent).toInt()
      fill.color = style.codeBlockBg
      stroke.strokeWidth = max(1f, style.blockBorderWidth * density)
      codeView.inset = inset
      copyButton.setColor(label.color)
      copyButton.iconSize = fontSize * HEADER_ICON_SCALE
    }
    segment = next
    codeView.codeLayout = next.layout
    codeView.contentDescription = next.code
    codeView.requestLayout()
    codeView.invalidate()
    scrollView.scrollTo(0, 0)
    removeCallbacks(clearCopied)
    showCopied(false)
    requestLayout()
    invalidate()
  }

  private fun showCopied(copied: Boolean) {
    copyButton.copied = copied
    val style = blockStyle ?: return
    copyButton.contentDescription = if (copied) style.copiedLabel else style.copyLabel
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(clearCopied)
    showCopied(false)
    super.onDetachedFromWindow()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val shown = segment?.layout
    val natural = (shown?.width ?: 0) + inset * 2
    val available = MeasureSpec.getSize(widthMeasureSpec)
    val width = when (MeasureSpec.getMode(widthMeasureSpec)) {
      MeasureSpec.EXACTLY -> available
      MeasureSpec.AT_MOST -> min(available, natural)
      else -> natural
    }
    scrollView.measure(
      MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    // A 48 dp target that reaches below the header, over the code's top padding.
    val buttonWidth = min(touchTarget, width)
    copyButton.measure(
      MeasureSpec.makeMeasureSpec(buttonWidth, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(headerHeight + inset, MeasureSpec.EXACTLY),
    )
    copyButton.iconRight = (buttonWidth - inset).toFloat()
    copyButton.iconCenterY = headerCenterY()
    setMeasuredDimension(width, headerHeight + (shown?.height ?: 0) + inset * 2)
  }

  // The divider sits halfway into the code's top padding, so it adds no height of its own.
  private fun headerCenterY(): Float = (headerHeight + inset / 2f) / 2f

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    val width = r - l
    scrollView.layout(0, headerHeight, width, b - t)
    copyButton.layout(width - copyButton.measuredWidth, 0, width, copyButton.measuredHeight)
  }

  override fun onDraw(canvas: Canvas) {
    val style = blockStyle ?: return
    val shown = segment ?: return
    box.set(0f, 0f, width.toFloat(), height.toFloat())
    canvas.drawRoundRect(box, radius, radius, fill)
    if (shown.language.isNotEmpty()) {
      val room = (width - inset * 2 - copyButton.iconSize - inset).coerceAtLeast(0f)
      val name = TextUtils.ellipsize(shown.language, label, room, TextUtils.TruncateAt.END)
      val metrics = label.fontMetrics
      val baseline = headerCenterY() - (metrics.ascent + metrics.descent) / 2f
      canvas.drawText(name, 0, name.length, inset.toFloat(), baseline, label)
    }
    stroke.color = withAlpha(style.codeBlockColor, 0x33)
    val dividerY = headerHeight + inset / 2f
    canvas.drawLine(0f, dividerY, width.toFloat(), dividerY, stroke)
  }

  // Over the children, so the code scrolls under the border instead of across it.
  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    val style = blockStyle ?: return
    val half = stroke.strokeWidth / 2f
    box.set(half, half, width - half, height - half)
    stroke.color = style.codeBlockBorder
    canvas.drawRoundRect(box, radius, radius, stroke)
  }

  private fun copyCode() {
    val shown = segment ?: return
    if (!copyWithHaptic(this, "Code", shown.code)) return
    showCopied(true)
    removeCallbacks(clearCopied)
    postDelayed(clearCopied, COPIED_MS)
  }
}

/** Copies `text`. False when the clipboard did not take it. */
internal fun copyToClipboard(context: Context, label: String, text: String): Boolean {
  val clipboard =
    context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
  try {
    clipboard.setPrimaryClip(ClipData.newPlainText(label, text))
  } catch (_: Throwable) {
    return false
  }
  return canWriteClipboard(context)
}

/** Copies `text` with a haptic on `view`. False, with no haptic, when the clipboard did not take it. */
internal fun copyWithHaptic(view: View, label: String, text: String): Boolean {
  if (!copyToClipboard(view.context, label, text)) return false
  view.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
  return true
}

/** Draws a table's shared grid and takes the taps and long presses on links and images in its cells. */
private class TableGridView(context: Context) : View(context) {
  var grid: TableGrid? = null
    set(value) {
      if (field === value) return
      field = value
      rows.invalidateRoot()
    }
  var tableStyle: MarkdownStyle? = null
  var callbacks: MarkdownCallbacks? = null
  private val radius = BLOCK_RADIUS_DP * resources.displayMetrics.density
  private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG)
  private val box = RectF()
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var activeLinkUrl: String? = null
  private var activeImageUrl: String? = null
  // Armed while a finger rests on a link; a move past the slop, a lift or a cancel disarms it.
  private val linkLongPress = Runnable {
    val url = activeLinkUrl ?: return@Runnable
    activeLinkUrl = null
    callbacks?.onLinkLongClick?.invoke(url, this, downX, downY)
  }

  // The table is drawn on one canvas. Expose one stop per nonempty row.
  private val rows = object : ExploreByTouchHelper(this) {
    override fun getVisibleVirtualViews(ids: MutableList<Int>) {
      grid?.accessibleRows?.forEachIndexed { index, row -> if (row != null) ids.add(index) }
    }

    override fun getVirtualViewAt(x: Float, y: Float): Int {
      if (x < 0 || y < 0) return INVALID_ID
      val index = grid?.accessibleRows?.indexOfFirst { it?.bounds?.contains(x.toInt(), y.toInt()) == true }
      return index?.takeIf { it >= 0 } ?: INVALID_ID
    }

    override fun onPopulateNodeForVirtualView(id: Int, node: AccessibilityNodeInfoCompat) {
      val row = grid?.accessibleRows?.getOrNull(id)
      setBoundsInScreenFromBoundsInParent(node, row?.bounds ?: Rect())
      node.text = row?.label.orEmpty()
      node.isHeading = row != null && id == 0
      // TalkBack can otherwise group the text under the focusable horizontal scroller.
      node.isScreenReaderFocusable = row != null
      node.isFocusable = false
    }

    override fun onPerformActionForVirtualView(id: Int, action: Int, args: Bundle?) = false
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    if (changed) rows.invalidateRoot()
  }

  override fun dispatchHoverEvent(event: MotionEvent): Boolean =
    rows.dispatchHoverEvent(event) || super.dispatchHoverEvent(event)

  init {
    ViewCompat.setAccessibilityDelegate(this, rows)
    isFocusable = false
    fill.style = Paint.Style.FILL
    stroke.style = Paint.Style.STROKE
    outlineProvider = RoundedOutline(radius)
    clipToOutline = true
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    setMeasuredDimension(grid?.width ?: 0, grid?.height ?: 0)
  }

  override fun onDraw(canvas: Canvas) {
    val shown = grid ?: return
    val style = tableStyle ?: return
    val half = shown.border / 2f
    if (shown.rowHeights.isNotEmpty()) {
      fill.color = style.tableHeaderBg
      canvas.drawRect(0f, 0f, width.toFloat(), shown.rowHeights[0] + half, fill)
    }
    var y = 0
    for (row in shown.rowHeights.indices) {
      var x = 0
      for (column in shown.columnWidths.indices) {
        val cell = shown.cells[row][column]
        if (cell != null) {
          val dx = x + half + shown.padH
          val dy = y + half + shown.padV
          canvas.translate(dx, dy)
          cell.draw(canvas)
          canvas.translate(-dx, -dy)
        }
        x += shown.columnWidths[column]
      }
      y += shown.rowHeights[row]
    }
    stroke.color = style.codeBlockBorder
    stroke.strokeWidth = shown.border.toFloat()
    y = 0
    for (row in 0 until shown.rowHeights.size - 1) {
      y += shown.rowHeights[row]
      canvas.drawLine(0f, y + half, width.toFloat(), y + half, stroke)
    }
    var x = 0
    for (column in 0 until shown.columnWidths.size - 1) {
      x += shown.columnWidths[column]
      canvas.drawLine(x + half, 0f, x + half, height.toFloat(), stroke)
    }
    box.set(half, half, width - half, height - half)
    canvas.drawRoundRect(box, radius, radius, stroke)
  }

  private fun hasTarget(): Boolean = activeLinkUrl != null || activeImageUrl != null

  private fun clearTarget() {
    removeCallbacks(linkLongPress)
    activeLinkUrl = null
    activeImageUrl = null
  }

  fun unbind() {
    clearTarget()
    grid = null
    callbacks = null
  }

  override fun onDetachedFromWindow() {
    clearTarget()
    super.onDetachedFromWindow()
  }

  private fun findTargetAt(x: Float, y: Float) {
    val shown = grid ?: return
    if (x < 0f || y < 0f) return
    val half = shown.border / 2f
    var top = 0
    for (row in shown.rowHeights.indices) {
      val bottom = top + shown.rowHeights[row]
      if (y < bottom) {
        var left = 0
        for (column in shown.columnWidths.indices) {
          val right = left + shown.columnWidths[column]
          if (x < right) {
            val cell = shown.cells[row][column] ?: return
            val tx = (x - left - half - shown.padH).toInt()
            val ty = (y - top - half - shown.padV).toInt()
            val offset = offsetAt(cell, tx, ty)
            if (offset < 0) return
            activeImageUrl = imageAt(cell, offset, tx)
            if (activeImageUrl == null) activeLinkUrl = linkAt(cell, offset)
            return
          }
          left = right
        }
        return
      }
      top = bottom
    }
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        clearTarget()
        findTargetAt(event.x, event.y)
        if (activeLinkUrl != null) {
          postDelayed(linkLongPress, ViewConfiguration.getLongPressTimeout().toLong())
        }
        return hasTarget()
      }
      MotionEvent.ACTION_MOVE -> {
        if (hasTarget() && (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop)) {
          clearTarget()
        }
        return hasTarget()
      }
      MotionEvent.ACTION_UP -> {
        removeCallbacks(linkLongPress)
        // JavaScript shares the main thread, so a busy app can take the release before the timer.
        if (
          activeLinkUrl != null &&
            event.eventTime - event.downTime >= ViewConfiguration.getLongPressTimeout()
        ) {
          linkLongPress.run()
          return true
        }
        val link = activeLinkUrl
        val img = activeImageUrl
        clearTarget()
        if (img != null) {
          callbacks?.onImageClick?.invoke(img)
          return true
        }
        if (link != null) {
          callbacks?.onLinkClick?.invoke(link)
          return true
        }
        return false
      }
      MotionEvent.ACTION_CANCEL -> {
        clearTarget()
        return false
      }
    }
    return false
  }
}

/** A table as a grid as wide as its cells need, scrolling sideways when that is wider than the message. */
internal class TableView(context: Context) : ViewGroup(context) {
  private val gridView = TableGridView(context)
  private val scrollView = BlockScrollView(context)
  private var segment: TableSegment? = null

  init {
    scrollView.addView(gridView, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    addView(scrollView)
  }

  fun bind(next: TableSegment, style: MarkdownStyle, callbacks: MarkdownCallbacks) {
    gridView.callbacks = callbacks
    if (segment === next && gridView.tableStyle === style) return
    val sameTable = segment?.sameContent(next) == true
    segment = next
    gridView.tableStyle = style
    gridView.grid = next.grid
    gridView.requestLayout()
    gridView.invalidate()
    if (!sameTable) scrollView.scrollTo(0, 0)
    requestLayout()
  }

  fun unbind() {
    segment = null
    gridView.unbind()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val shown = segment?.grid
    val natural = shown?.width ?: 0
    val width = if (MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.UNSPECIFIED) {
      natural
    } else {
      min(MeasureSpec.getSize(widthMeasureSpec), natural)
    }
    scrollView.measure(
      MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    setMeasuredDimension(width, shown?.height ?: 0)
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    scrollView.layout(0, 0, r - l, b - t)
  }
}

/**
 * A document's segments stacked. Views are kept per kind and rebound, here and in a pool the
 * documents share, so a recycled row makes no views once the pool is warm.
 */
internal class MarkdownContainerView(context: Context) : ViewGroup(context) {
  val callbacks = MarkdownCallbacks()
  private val density = resources.displayMetrics.density
  private val quoteIndent = (QUOTE_INDENT_DP * density).roundToInt()
  private val quoteBar = (QUOTE_BAR_DP * density).roundToInt().coerceAtLeast(2)
  private val barPaint = Paint()
  private var shownDocument = RenderedDocument(emptyList(), false, emptyMap())
  private val segments get() = shownDocument.segments
  private var shownStyle: MarkdownStyle? = null
  private var cachedWidth = Float.NaN
  private var cachedWidthMode = -1
  private var cachedPacked = 0L

  private var selectionView: TextView? = null
  private var selectionHost: MarkdownTextView? = null

  init {
    callbacks.onTextLongClick = ::beginSelection
  }

  fun citationText(selected: View? = null, selection: TextView? = null, onRange: (Int, Int) -> Unit = { _, _ -> }): String = buildString {
    segments.forEachIndexed { index, segment ->
      val active = if (selected != null && getChildAt(index) === selected) selection else null
      val part = when (segment) {
        is TextSegment -> segment.text.plainText(includeImageAlt = false, selection = active)
        is MathSegment -> segment.formula.source
        is CodeSegment -> segment.code
        is TableSegment -> segment.citationText()
      }
      if (part.isEmpty()) return@forEachIndexed
      if (isNotEmpty()) append('\n')
      if (active != null) {
        val start = Selection.getSelectionStart(part).takeIf { it >= 0 } ?: active.selectionStart
        val end = Selection.getSelectionEnd(part).takeIf { it >= 0 } ?: active.selectionEnd
        onRange(length + start, length + end)
      }
      append(part)
    }
  }

  /**
   * Text is drawn from a shared layout, which cannot hold a selection. A long press lays a
   * selectable `TextView` of the same text over that run, for as long as the selection lasts.
   */
  private fun beginSelection(host: MarkdownTextView, style: MarkdownStyle, x: Float, y: Float) {
    endSelection()
    if (host.parent !== this || host.width <= 0) return
    val view = TextView(context)
    view.includeFontPadding = false
    view.breakStrategy = Layout.BREAK_STRATEGY_SIMPLE
    view.hyphenationFrequency = Layout.HYPHENATION_FREQUENCY_NONE
    view.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.bodyFontSize)
    view.setTextColor(style.bodyColor)
    view.setLinkTextColor(style.linkColor)
    view.highlightColor = withAlpha(style.linkColor, 0x55)
    view.setTextIsSelectable(true)
    // A scroll to reveal the focused run would move the text under a still finger, which reads as a drag.
    view.revealOnFocusHint = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      view.textSelectHandleLeft?.mutate()?.let { it.setTint(style.linkColor); view.setTextSelectHandleLeft(it) }
      view.textSelectHandleRight?.mutate()?.let { it.setTint(style.linkColor); view.setTextSelectHandleRight(it) }
    }
    val drawn = host.renderedLayout ?: return
    val content = drawn.text as Spanned
    val line = drawn.getLineForVertical(y.toInt())
    val formulaSpan = content.getSpans(drawn.getLineStart(line), drawn.getLineEnd(line), FormulaSpan::class.java)
      .firstOrNull {
        // At a soft wrap the end offset belongs to the next line. Clip Android's selection
        // to this line's text so the trailing selection margin isn't a formula hit either.
        val path = Path()
        drawn.getSelectionPath(content.getSpanStart(it), content.getSpanEnd(it), path)
        val clip = Region(
          drawn.getLineLeft(line).roundToInt(), drawn.getLineTop(line),
          drawn.getLineRight(line).roundToInt(), drawn.getLineBottom(line),
        )
        val selection = Region()
        selection.setPath(path, clip)
        selection.contains(x.toInt(), y.toInt())
      }
    view.setText(content, TextView.BufferType.SPANNABLE)
    view.customSelectionActionModeCallback = object : ActionMode.Callback {
      override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        if (formulaSpan != null) {
          menu.add(Menu.NONE, Menu.NONE, (menu.findItem(android.R.id.copy)?.order ?: Menu.NONE) + 1, style.copyMarkdownLabel)
            .setOnMenuItemClickListener {
              if (view.hasSelection()) {
                val start = min(view.selectionStart, view.selectionEnd)
                val end = max(view.selectionStart, view.selectionEnd)
                val text = if (start == content.getSpanStart(formulaSpan) && end == content.getSpanEnd(formulaSpan)) {
                  formulaSpan.formula.source
                } else {
                  view.text.subSequence(start, end).toString()
                }
                copyWithHaptic(view, style.copyMarkdownLabel, text)
              }
              mode.finish()
              true
            }
        }
        if (callbacks.onCite != null) {
          val copyOrder = menu.findItem(android.R.id.copy)?.order ?: Menu.NONE
          menu.add(Menu.NONE, Menu.NONE, copyOrder + 1, callbacks.citeLabel).setOnMenuItemClickListener {
            if (view.hasSelection()) {
              var start = -1
              var end = -1
              val text = citationText(host, view) { from, to ->
                start = from
                end = to
              }
              if (start != end) callbacks.onCite?.invoke(text, start, end)
            }
            mode.finish()
            true
          }
        }
        return true
      }

      override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean = false

      override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean = false

      override fun onDestroyActionMode(mode: ActionMode) {
        post { if (selectionView === view && !view.hasSelection()) endSelection() }
      }
    }
    selectionView = view
    selectionHost = host
    addViewInLayout(view, -1, generateDefaultLayoutParams(), true)
    view.measure(
      MeasureSpec.makeMeasureSpec(host.width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    view.layout(host.left, host.top, host.left + view.measuredWidth, host.top + view.measuredHeight)
    host.covered = true
    // The text view selects the word under its last touch on a long press, and shows the handles
    // and the toolbar when that touch lifts. The finger still belongs to the run below, which
    // passes the rest of the touch on.
    val now = SystemClock.uptimeMillis()
    val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0)
    view.dispatchTouchEvent(down)
    down.recycle()
    if (!view.performLongClick() || !view.hasSelection()) {
      endSelection()
      return
    }
    if (formulaSpan != null) {
      Selection.setSelection(view.text as Spannable, content.getSpanStart(formulaSpan), content.getSpanEnd(formulaSpan))
    }
    // RecyclerView ignores revealOnFocusHint, so stop the scroll that focus started.
    var ancestor = parent
    while (ancestor != null && ancestor !is RecyclerView) ancestor = ancestor.parent
    (ancestor as? RecyclerView)?.stopScroll()
    host.touchForward = view
  }

  private fun endSelection() {
    val view = selectionView ?: return
    selectionView = null
    selectionHost?.let {
      it.covered = false
      it.touchForward = null
    }
    selectionHost = null
    removeViewInLayout(view)
    invalidate()
  }

  override fun onDetachedFromWindow() {
    endSelection()
    super.onDetachedFromWindow()
  }

  /** `keepUnchanged` leaves a view alone whose segment reads as before, as all but the last do while streaming. */
  fun setDocument(document: RenderedDocument, style: MarkdownStyle, keepUnchanged: Boolean) {
    endSelection()
    val next = document.segments
    val sameStyle = shownStyle === style
    shownStyle = style
    for (index in next.indices) {
      val segment = next[index]
      // A streaming delta can see cached formulas before the worker's queued bind runs.
      // Identical source can then replace fallback text in either a paragraph or a table.
      val refreshMath = shownDocument.needsMath && (segment is TextSegment || segment is TableSegment)
      var child: View? = getChildAt(index)
      if (child != null && !matches(child, segment)) {
        // Everything from here on is another kind of block: start over from this index.
        for (stale in childCount - 1 downTo index) recycle(stale)
        child = null
      }
      if (child == null) {
        child = obtain(segment)
        addViewInLayout(child, index, generateDefaultLayoutParams(), true)
      } else if (
        keepUnchanged && sameStyle && !refreshMath &&
          segment.linkStamp == segments[index].linkStamp && segment.sameContent(segments[index])
      ) {
        continue
      }
      when (segment) {
        is TextSegment -> (child as MarkdownTextView).bind(segment, style, callbacks)
        is MathSegment -> (child as MathBlockView).bind(segment.formula, style, callbacks.mathScrollKey)
        is CodeSegment -> (child as CodeBlockView).bind(segment, style)
        is TableSegment -> (child as TableView).bind(segment, style, callbacks)
      }
    }
    for (stale in childCount - 1 downTo next.size) recycle(stale)
    shownDocument = document
    barPaint.color = style.blockquoteBorder
    invalidateMeasureCache()
    requestLayout()
    invalidate()
  }

  private fun matches(view: View, segment: MarkdownSegment): Boolean =
    when (segment) {
      is TextSegment -> view is MarkdownTextView
      is MathSegment -> view is MathBlockView
      is CodeSegment -> view is CodeBlockView
      is TableSegment -> view is TableView
    }

  private fun obtain(segment: MarkdownSegment): View =
    when (segment) {
      is TextSegment -> textPool.removeLastOrNull() ?: MarkdownTextView(context)
      is MathSegment -> MathBlockView(context)
      is CodeSegment -> codePool.removeLastOrNull() ?: CodeBlockView(context)
      is TableSegment -> tablePool.removeLastOrNull() ?: TableView(context)
    }

  private fun recycle(index: Int) {
    val view = getChildAt(index)
    removeViewInLayout(view)
    when (view) {
      is MarkdownTextView -> if (textPool.size < POOL_LIMIT) {
        view.unbind()
        textPool.addLast(view)
      }
      is CodeBlockView -> if (codePool.size < POOL_LIMIT) codePool.addLast(view)
      is TableView -> if (tablePool.size < POOL_LIMIT) {
        view.unbind()
        tablePool.addLast(view)
      }
    }
  }

  fun invalidateMeasureCache() {
    cachedWidth = Float.NaN
    cachedWidthMode = -1
  }

  /** The layout node's measure: `width` in dp, the result packed as two floats of dp. */
  fun measureForLayout(width: Float, widthMode: Int): Long {
    val normalizedW = if (widthMode == 0 || !width.isFinite()) -1f else width
    if (cachedWidth == normalizedW && cachedWidthMode == widthMode) return cachedPacked
    val widthSpec = when (widthMode) {
      0 -> MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
      1 -> MeasureSpec.makeMeasureSpec(ceil(width * density).toInt().coerceAtLeast(0), MeasureSpec.EXACTLY)
      else -> MeasureSpec.makeMeasureSpec(
        if (width.isFinite()) ceil(width * density).toInt().coerceAtLeast(0) else Int.MAX_VALUE / 2,
        MeasureSpec.AT_MOST,
      )
    }
    measure(widthSpec, MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
    val rawW = measuredWidth
    val paddedW = if (widthMode != 1 && rawW > 0) rawW + 1 else rawW
    var wDp = paddedW / density
    if (widthMode == 2 && width.isFinite() && wDp > width) wDp = width
    val hDp = measuredHeight / density
    val packed = (wDp.toRawBits().toLong() shl 32) or (hDp.toRawBits().toLong() and 0xffffffffL)
    cachedWidth = normalizedW
    cachedWidthMode = widthMode
    cachedPacked = packed
    return packed
  }

  private fun insetOf(segment: MarkdownSegment): Int = segment.quoteDepth * quoteIndent

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val mode = MeasureSpec.getMode(widthMeasureSpec)
    val available = MeasureSpec.getSize(widthMeasureSpec)
    val unbounded = MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
    var height = 0
    var widest = 0
    for (index in segments.indices) {
      val segment = segments[index]
      val child = getChildAt(index) ?: continue
      val inset = insetOf(segment)
      val spec = if (mode == MeasureSpec.UNSPECIFIED) {
        widthMeasureSpec
      } else {
        MeasureSpec.makeMeasureSpec((available - inset).coerceAtLeast(0), mode)
      }
      child.measure(spec, unbounded)
      height += segment.marginTop + child.measuredHeight
      widest = max(widest, child.measuredWidth + inset)
    }
    val width = if (mode == MeasureSpec.EXACTLY) available else widest
    selectionHost?.let { host ->
      selectionView?.measure(MeasureSpec.makeMeasureSpec(host.measuredWidth, MeasureSpec.EXACTLY), unbounded)
    }
    if (mode != MeasureSpec.EXACTLY) {
      // A code block fills the message, however wide the text beside it made that.
      for (index in segments.indices) {
        val child = getChildAt(index)
        if (child !is CodeBlockView && child !is MathBlockView) continue
        val fill = (width - insetOf(segments[index])).coerceAtLeast(0)
        if (child.measuredWidth != fill) {
          child.measure(MeasureSpec.makeMeasureSpec(fill, MeasureSpec.EXACTLY), unbounded)
        }
      }
    }
    val exactHeight = MeasureSpec.getMode(heightMeasureSpec) == MeasureSpec.EXACTLY
    setMeasuredDimension(width, if (exactHeight) MeasureSpec.getSize(heightMeasureSpec) else height)
  }

  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    var y = 0
    for (index in segments.indices) {
      val segment = segments[index]
      val child = getChildAt(index) ?: continue
      val inset = insetOf(segment)
      y += segment.marginTop
      child.layout(inset, y, inset + child.measuredWidth, y + child.measuredHeight)
      y += child.measuredHeight
    }
    val host = selectionHost ?: return
    selectionView?.let { it.layout(host.left, host.top, host.left + it.measuredWidth, host.top + it.measuredHeight) }
  }

  // The bars of the quotes around a code block or a table, and across the gaps between segments;
  // text draws the bars beside its own lines.
  override fun dispatchDraw(canvas: Canvas) {
    for (index in segments.indices) {
      val segment = segments[index]
      val child = getChildAt(index) ?: continue
      for (level in 0 until max(segment.barsAbove, segment.quoteDepth)) {
        val top = if (level < segment.barsAbove) child.top - segment.marginTop else child.top
        val bottom = if (level < segment.quoteDepth) child.bottom else child.top
        if (bottom <= top) continue
        val left = (level * quoteIndent).toFloat()
        canvas.drawRect(left, top.toFloat(), left + quoteBar, bottom.toFloat(), barPaint)
      }
    }
    super.dispatchDraw(canvas)
  }

  companion object {
    private const val POOL_LIMIT = 8

    // Views are made, bound and recycled on the main thread only.
    private val textPool = ArrayDeque<MarkdownTextView>()
    private val codePool = ArrayDeque<CodeBlockView>()
    private val tablePool = ArrayDeque<TableView>()
  }
}
