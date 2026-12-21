package com.margelo.nitro.app.t3markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Canvas
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.text.Layout
import android.text.Selection
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextDirectionHeuristics
import android.text.TextPaint
import android.text.TextUtils
import android.text.style.BackgroundColorSpan
import android.util.TypedValue
import android.view.ActionMode
import android.view.Gravity
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.widget.Button
import android.widget.HorizontalScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.customview.widget.ExploreByTouchHelper
import com.margelo.nitro.renderer.AndroidHost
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
) : MarkdownSegment() {
  @Volatile private var cachedLayout: StaticLayout? = null
  @Volatile private var cachedWidthPx = -1
  @Volatile private var cachedTextSizePx = -1f
  @Volatile private var cachedColor = 0
  @Volatile private var cachedLinkColor = 0
  @Volatile private var cachedTypeface: Typeface? = null
  @Volatile private var cachedMeasuredWidth = 0

  fun layoutFor(
    availablePx: Int,
    textSizePx: Float,
    color: Int,
    linkColor: Int,
    typeface: Typeface,
    density: Float,
    exact: Boolean,
  ): StaticLayout {
    val keyWidth = if (availablePx > 0) availablePx else 0
    val existing = cachedLayout
    if (
      existing != null &&
      cachedWidthPx == keyWidth &&
      cachedTextSizePx == textSizePx &&
      cachedColor == color &&
      cachedLinkColor == linkColor &&
      cachedTypeface === typeface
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
        cachedLinkColor == linkColor &&
        cachedTypeface === typeface
      ) {
        return recheck
      }
      if (blockImages.isNotEmpty()) {
        for (image in blockImages) image.availablePx = availablePx
      }
      val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
      paint.density = density
      paint.typeface = typeface
      paint.textSize = textSizePx
      paint.color = color
      paint.linkColor = linkColor
      val layoutWidth = if (availablePx > 0) {
        availablePx
      } else {
        ceil(Layout.getDesiredWidth(text, paint)).toInt().coerceAtLeast(1)
      }
      var built = StaticLayout.Builder.obtain(text, 0, text.length, paint, layoutWidth)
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
        built = StaticLayout.Builder.obtain(text, 0, text.length, paint, measuredW)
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
      cachedTypeface = typeface
      cachedLayout = built
      return built
    }
  }

  fun measuredWidthFor(layout: StaticLayout, exact: Boolean, availablePx: Int): Int =
    if (exact) availablePx else if (cachedLayout === layout) cachedMeasuredWidth else layout.width

  fun hasCachedLayout(widthPx: Int): Boolean = cachedLayout != null && cachedWidthPx == widthPx

  override fun sameContent(other: MarkdownSegment): Boolean =
    other is TextSegment && TextUtils.equals(text, other.text)
}

/** A code block. Its lines never wrap, so the layout is built once and shared by every view of it. */
internal class CodeSegment(
  val code: String,
  val language: String,
  private val text: CharSequence,
  override val quoteDepth: Int,
  private val fontSizePx: Float,
  private val color: Int,
  private val typeface: Typeface,
) : MarkdownSegment() {
  val layout: StaticLayout by lazy {
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
    paint.typeface = typeface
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
  private val padV: Int,
  private val baseline: Int,
) {
  val width = columnWidths.sum() + border
  val height = rowHeights.sum() + border

  /** Where a cell's text starts below the top of its row. Smaller code sits on the row's baseline. */
  fun textTop(layout: StaticLayout) = padV + baselineShift(layout, baseline)

  class Row(val label: String, val bounds: Rect)

  /** A cell with text, and where that text is drawn in the grid. */
  class Cell(val row: Int, val column: Int, val layout: StaticLayout, val left: Int, val top: Int)

  fun cellAt(x: Float, y: Float): Cell? {
    var top = 0
    for (row in rowHeights.indices) {
      val bottom = top + rowHeights[row]
      if (y < bottom) {
        var left = 0
        for (column in columnWidths.indices) {
          val right = left + columnWidths[column]
          if (x < right) {
            val layout = cells[row][column] ?: return null
            return Cell(row, column, layout, left + border / 2 + padH, top + border / 2 + textTop(layout))
          }
          left = right
        }
        return null
      }
      top = bottom
    }
    return null
  }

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

private fun baselineShift(layout: StaticLayout, baseline: Int) = max(0, baseline - layout.getLineBaseline(0))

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
  private val citedCells by lazy {
    rows.flatMapIndexed { row, cells ->
      cells.take(alignments.size).mapIndexedNotNull { column, cell ->
        cell.cellLabel(includeImageAlt = false)?.let { Triple(row, column, it) }
      }
    }
  }

  fun citationText(): String = citedCells.joinToString("\n") { it.third }

  /** The range of [citationText] that `selection` covers of the cell it was laid over, if any. */
  fun citedRange(cell: TableGrid.Cell, selection: TextView): IntRange? {
    var start = 0
    for ((row, column, label) in citedCells) {
      if (row != cell.row || column != cell.column) {
        start += label.length + 1
        continue
      }
      val part = cell.layout.text.plainText(includeImageAlt = false, selection = selection)
      val trimmed = part.length - part.trimStart().length
      val from = (Selection.getSelectionStart(part).takeIf { it >= 0 } ?: selection.selectionStart) - trimmed
      val to = (Selection.getSelectionEnd(part).takeIf { it >= 0 } ?: selection.selectionEnd) - trimmed
      val range = start + from.coerceIn(0, label.length) until start + to.coerceIn(0, label.length)
      return range.takeUnless { it.isEmpty() }
    }
    return null
  }

  val grid: TableGrid by lazy {
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG)
    paint.typeface = tableStyle.fonts.text
    paint.textSize = textPx(tableStyle.bodyFontSize)
    paint.color = tableStyle.bodyColor
    val padH = (tableStyle.tableCellPaddingH * density).roundToInt()
    val padV = (tableStyle.tableCellPaddingV * density).roundToInt()
    val minColumn = (TABLE_MIN_COLUMN_DP * density).roundToInt()
    val maxText = (TABLE_MAX_COLUMN_DP * density).roundToInt()
    val columns = alignments.size
    val widths = IntArray(columns)
    for (column in 0 until columns) {
      var widest = 0
      for (row in rows) {
        val cell = row.getOrNull(column) ?: continue
        if (cell.isEmpty()) continue
        widest = max(widest, ceil(Layout.getDesiredWidth(cell, paint)).toInt())
      }
      widths[column] = max(minColumn, min(widest, maxText) + padH * 2)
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
        tallest = max(tallest, layout.height + baselineShift(layout, -metrics.ascent))
      }
      heights[rowIndex] = tallest + padV * 2
      layouts
    }
    val border = max(1, (tableStyle.blockBorderWidth * density).roundToInt())
    TableGrid(widths, heights, cells, border, padH, padV, -metrics.ascent)
  }

  override fun sameContent(other: MarkdownSegment): Boolean =
    other is TableSegment && source == other.source
}

// The enriched-markdown renderer's column limits, which iOS and the React Native app share.
private const val TABLE_MIN_COLUMN_DP = 60f
private const val TABLE_MAX_COLUMN_DP = 300f
private const val BLOCK_RADIUS_DP = 8f
private const val MIN_TOUCH_TARGET_DP = 48f
private const val HEADER_LABEL_SCALE = 0.85f
private const val HEADER_ICON_SCALE = 1.08f
// How long the copy button shows its checkmark, as apps/mobile's CopyTextButton does.
private const val COPIED_MS = 1200L

/** `missingImages`: drawn with a placeholder for an image that was not loaded yet. */
internal class RenderedDocument(val segments: List<MarkdownSegment>, val missingImages: Boolean)

/** What a document's views tell the hybrid view; one instance per document view. */
internal class MarkdownCallbacks {
  var citeLabel = ""
  var onCite: ((String, Int, Int) -> Unit)? = null
  var onLinkClick: ((String) -> Unit)? = null
  var onLinkLongClick: ((url: String, anchor: View, x: Float, y: Float) -> Unit)? = null
  var onImageClick: ((String) -> Unit)? = null
  var onTextLongClick: ((view: MarkdownTextView, segment: TextSegment, style: MarkdownStyle, x: Float, y: Float) -> Unit)? =
    null
  var onCellLongClick: ((table: TableView, cell: TableGrid.Cell, x: Float, y: Float) -> Unit)? = null

  /** The tapped checkbox's index among the document's task items. */
  var onTaskClick: ((index: Int, checked: Boolean, text: String) -> Unit)? = null
}

/** The link under a point of `layout`, in the layout's own coordinates. */
internal fun linkAt(layout: Layout, x: Int, y: Int): String? {
  val spanned = layout.text as? Spanned ?: return null
  if (y < 0 || y > layout.height) return null
  val line = layout.getLineForVertical(y)
  if (x < layout.getLineLeft(line) || x > layout.getLineRight(line)) return null
  val offset = layout.getOffsetForHorizontal(line, x.toFloat())
  val pill = spanned.getSpans(offset, offset, MarkdownPillLinkSpan::class.java).firstOrNull()
    ?: if (offset > 0) spanned.getSpans(offset - 1, offset, MarkdownPillLinkSpan::class.java).firstOrNull() else null
  if (pill != null) return pill.url
  return spanned.getSpans(offset, offset, MarkdownLinkSpan::class.java).firstOrNull()?.url
}

/** A text size in pixels at the size the person set for the whole phone. */
internal fun textPx(size: Float): Float =
  TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, size, AndroidHost.context.resources.displayMetrics)

private fun withAlpha(color: Int, alpha: Int): Int = (color and 0x00FFFFFF) or (alpha shl 24)

/** The sideways scroller of a block wider than the message. */
private class BlockScrollView(context: Context) : HorizontalScrollView(context) {
  init {
    overScrollMode = View.OVER_SCROLL_NEVER
    isHorizontalScrollBarEnabled = false
    layoutDirection = View.LAYOUT_DIRECTION_LTR
  }
}

private class RoundedOutline(private val radius: Float) : ViewOutlineProvider() {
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
  override fun getAccessibilityClassName(): CharSequence = Button::class.java.name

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
      val fontSize = textPx(style.codeBlockFontSize)
      label.typeface = style.fonts.medium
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
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    try {
      clipboard.setPrimaryClip(ClipData.newPlainText("Code", shown.code))
    } catch (_: Throwable) {
      return
    }
    showCopied(true)
    removeCallbacks(clearCopied)
    postDelayed(clearCopied, COPIED_MS)
  }
}

/**
 * Draws a table's shared grid and takes the touches on its cells: a tap on a link, or a long press
 * that selects text. The selection is a child, so it scrolls sideways with the table.
 */
private class TableGridView(context: Context) : ViewGroup(context) {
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
  private var activeUrl: String? = null
  private var pressedCell: TableGrid.Cell? = null
  var onCellLongClick: ((cell: TableGrid.Cell, x: Float, y: Float) -> Unit)? = null

  /** The cell a selection is laid over. The selection draws its text instead. */
  private var selectedCell: TableGrid.Cell? = null
  private var selection: TextView? = null

  /** The selection a long press here started, until that touch ends. */
  private var touchForward: View? = null
  private val longPress = Runnable {
    val cell = pressedCell ?: return@Runnable
    pressedCell = null
    onCellLongClick?.invoke(cell, downX, downY)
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
    val view = selection ?: return
    val cell = selectedCell ?: return
    view.layout(cell.left, cell.top, cell.left + view.measuredWidth, cell.top + view.measuredHeight)
  }

  fun showSelection(view: TextView, cell: TableGrid.Cell) {
    selection = view
    selectedCell = cell
    addViewInLayout(view, -1, generateDefaultLayoutParams(), true)
    view.measure(
      MeasureSpec.makeMeasureSpec(cell.layout.width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    view.layout(cell.left, cell.top, cell.left + view.measuredWidth, cell.top + view.measuredHeight)
    invalidate()
  }

  /** Passes the rest of the touch that started a selection on to it. */
  fun forwardTouch(view: View) {
    touchForward = view
    parent?.requestDisallowInterceptTouchEvent(true)
  }

  fun hideSelection() {
    val view = selection ?: return
    selection = null
    selectedCell = null
    touchForward = null
    removeViewInLayout(view)
    invalidate()
  }

  override fun dispatchHoverEvent(event: MotionEvent): Boolean =
    rows.dispatchHoverEvent(event) || super.dispatchHoverEvent(event)

  init {
    setWillNotDraw(false)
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
        if (cell != null && cell !== selectedCell?.layout) {
          val dx = x + half + shown.padH
          val dy = y + half + shown.textTop(cell)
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

  private fun urlAt(x: Float, y: Float): String? {
    val cell = grid?.cellAt(x, y) ?: return null
    return linkAt(cell.layout, x.toInt() - cell.left, y.toInt() - cell.top)
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    val forward = touchForward
    if (forward != null && event.actionMasked != MotionEvent.ACTION_DOWN) {
      if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
        touchForward = null
      }
      val moved = MotionEvent.obtain(event)
      moved.offsetLocation(-forward.left.toFloat(), -forward.top.toFloat())
      forward.dispatchTouchEvent(moved)
      moved.recycle()
      return true
    }
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        activeUrl = urlAt(event.x, event.y)
        removeCallbacks(longPress)
        pressedCell = if (activeUrl == null && onCellLongClick != null) grid?.cellAt(event.x, event.y) else null
        if (pressedCell != null) postDelayed(longPress, ViewConfiguration.getLongPressTimeout().toLong())
        return activeUrl != null || pressedCell != null
      }
      MotionEvent.ACTION_MOVE -> {
        if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) clearPress()
        return activeUrl != null || pressedCell != null
      }
      MotionEvent.ACTION_UP -> {
        val url = activeUrl
        clearPress()
        if (url == null) return false
        callbacks?.onLinkClick?.invoke(url)
        return true
      }
      MotionEvent.ACTION_CANCEL -> clearPress()
    }
    return false
  }

  fun clearPress() {
    removeCallbacks(longPress)
    pressedCell = null
    activeUrl = null
  }

  override fun onDetachedFromWindow() {
    clearPress()
    super.onDetachedFromWindow()
  }
}

/** A table as a grid as wide as its cells need, scrolling sideways when that is wider than the message. */
internal class TableView(context: Context) : ViewGroup(context) {
  private val gridView = TableGridView(context)
  private val scrollView = BlockScrollView(context)
  var segment: TableSegment? = null
    private set
  val style: MarkdownStyle?
    get() = gridView.tableStyle

  init {
    scrollView.addView(gridView, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    addView(scrollView)
  }

  fun bind(next: TableSegment, style: MarkdownStyle, callbacks: MarkdownCallbacks) {
    gridView.callbacks = callbacks
    gridView.onCellLongClick = { cell, x, y -> callbacks.onCellLongClick?.invoke(this, cell, x, y) }
    if (segment === next && gridView.tableStyle === style) return
    segment = next
    gridView.tableStyle = style
    gridView.grid = next.grid
    gridView.requestLayout()
    gridView.invalidate()
    scrollView.scrollTo(0, 0)
    requestLayout()
  }

  fun unbind() {
    segment = null
    gridView.clearPress()
    gridView.grid = null
    gridView.callbacks = null
    gridView.onCellLongClick = null
  }

  fun showSelection(view: TextView, cell: TableGrid.Cell) = gridView.showSelection(view, cell)

  fun forwardTouch(view: View) = gridView.forwardTouch(view)

  fun hideSelection() = gridView.hideSelection()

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
  private var segments: List<MarkdownSegment> = emptyList()
  private var shownStyle: MarkdownStyle? = null
  private var cachedWidth = Float.NaN
  private var cachedWidthMode = -1
  private var cachedPacked = 0L

  private var selectionView: TextView? = null
  private var selectionHost: MarkdownTextView? = null
  private var selectionTable: TableView? = null

  init {
    callbacks.onTextLongClick = { view, segment, style, x, y -> beginSelection(view, segment, style, x, y) }
    callbacks.onCellLongClick = { table, cell, x, y -> beginCellSelection(table, cell, x, y) }
  }

  /** The document as plain text. `onRange` hears what `selection`, laid over `selected`, covers of it. */
  fun citationText(
    selected: View? = null,
    selection: TextView? = null,
    cell: TableGrid.Cell? = null,
    onRange: (Int, Int) -> Unit = { _, _ -> },
  ): String = buildString {
    segments.forEachIndexed { index, segment ->
      val active = if (selected != null && getChildAt(index) === selected) selection else null
      val part = when (segment) {
        is TextSegment -> segment.text.plainText(includeImageAlt = false, selection = active)
        is CodeSegment -> segment.code
        is TableSegment -> segment.citationText()
      }
      if (part.isEmpty()) return@forEachIndexed
      if (isNotEmpty()) append('\n')
      if (active != null && segment is TableSegment) {
        cell?.let { segment.citedRange(it, active) }?.let { onRange(length + it.first, length + it.last + 1) }
      } else if (active != null) {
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
  private fun beginSelection(host: MarkdownTextView, segment: TextSegment, style: MarkdownStyle, x: Float, y: Float) {
    endSelection()
    if (host.parent !== this || host.width <= 0) return
    val view = selectableText(segment.text, style) { view, onRange -> citationText(host, view, onRange = onRange) }
    view.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.bodyFontSize)
    selectionView = view
    selectionHost = host
    addViewInLayout(view, -1, generateDefaultLayoutParams(), true)
    view.measure(
      MeasureSpec.makeMeasureSpec(host.width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    view.layout(host.left, host.top, host.left + view.measuredWidth, host.top + view.measuredHeight)
    host.covered = true
    if (selectWordAt(view, x, y)) host.touchForward = view else endSelection()
  }

  /** The same for one cell of a table, so a long press picks out a value and not the whole table. */
  private fun beginCellSelection(table: TableView, cell: TableGrid.Cell, x: Float, y: Float) {
    endSelection()
    val style = table.style
    if (table.parent !== this || style == null) return
    val view = selectableText(cell.layout.text, style) { view, onRange -> citationText(table, view, cell, onRange) }
    view.setTextSize(TypedValue.COMPLEX_UNIT_PX, cell.layout.paint.textSize)
    view.gravity = when (cell.layout.alignment) {
      Layout.Alignment.ALIGN_CENTER -> Gravity.CENTER_HORIZONTAL
      Layout.Alignment.ALIGN_OPPOSITE -> Gravity.END
      else -> Gravity.START
    }
    selectionView = view
    selectionTable = table
    table.showSelection(view, cell)
    if (selectWordAt(view, x - cell.left, y - cell.top)) table.forwardTouch(view) else endSelection()
  }

  private fun selectableText(
    text: CharSequence,
    style: MarkdownStyle,
    cite: (view: TextView, onRange: (Int, Int) -> Unit) -> String,
  ): TextView {
    val view = TextView(context)
    view.includeFontPadding = false
    view.breakStrategy = Layout.BREAK_STRATEGY_SIMPLE
    view.hyphenationFrequency = Layout.HYPHENATION_FREQUENCY_NONE
    view.typeface = style.fonts.text
    view.setTextColor(style.bodyColor)
    view.setLinkTextColor(style.linkColor)
    view.highlightColor = withAlpha(style.linkColor, 0x55)
    view.setTextIsSelectable(true)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      view.textSelectHandleLeft?.mutate()?.let { it.setTint(style.linkColor); view.setTextSelectHandleLeft(it) }
      view.textSelectHandleRight?.mutate()?.let { it.setTint(style.linkColor); view.setTextSelectHandleRight(it) }
    }
    view.setText(text, TextView.BufferType.SPANNABLE)
    view.customSelectionActionModeCallback = object : ActionMode.Callback {
      override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        if (callbacks.onCite != null) {
          val copyOrder = menu.findItem(android.R.id.copy)?.order ?: Menu.NONE
          menu.add(Menu.NONE, Menu.NONE, copyOrder + 1, callbacks.citeLabel).setOnMenuItemClickListener {
            if (view.hasSelection()) {
              var start = -1
              var end = -1
              val cited = cite(view) { from, to ->
                start = from
                end = to
              }
              if (start != end) callbacks.onCite?.invoke(cited, start, end)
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
    return view
  }

  // The text view selects the word under its last touch on a long press, and shows the handles
  // and the toolbar when that touch lifts. The finger still belongs to the drawn text below, which
  // passes the rest of the touch on.
  private fun selectWordAt(view: TextView, x: Float, y: Float): Boolean {
    val now = SystemClock.uptimeMillis()
    val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0)
    view.dispatchTouchEvent(down)
    down.recycle()
    return view.performLongClick() && view.hasSelection()
  }

  private fun endSelection() {
    val view = selectionView ?: return
    selectionView = null
    selectionHost?.let {
      it.covered = false
      it.touchForward = null
    }
    selectionHost = null
    val table = selectionTable
    selectionTable = null
    if (table != null) table.hideSelection() else removeViewInLayout(view)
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
        keepUnchanged && sameStyle && segment.linkStamp == segments[index].linkStamp && segment.sameContent(segments[index])
      ) {
        continue
      }
      when (segment) {
        is TextSegment -> (child as MarkdownTextView).bind(segment, style, callbacks)
        is CodeSegment -> (child as CodeBlockView).bind(segment, style)
        is TableSegment -> (child as TableView).bind(segment, style, callbacks)
      }
    }
    for (stale in childCount - 1 downTo next.size) recycle(stale)
    segments = next
    barPaint.color = style.blockquoteBorder
    invalidateMeasureCache()
    requestLayout()
    invalidate()
  }

  private fun matches(view: View, segment: MarkdownSegment): Boolean =
    when (segment) {
      is TextSegment -> view is MarkdownTextView
      is CodeSegment -> view is CodeBlockView
      is TableSegment -> view is TableView
    }

  private fun obtain(segment: MarkdownSegment): View =
    when (segment) {
      is TextSegment -> textPool.removeLastOrNull() ?: MarkdownTextView(context)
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
        val child = getChildAt(index) as? CodeBlockView ?: continue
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
