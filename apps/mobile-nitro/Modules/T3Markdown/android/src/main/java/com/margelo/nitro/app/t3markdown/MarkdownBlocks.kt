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
import android.os.Bundle
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextDirectionHeuristics
import android.text.TextPaint
import android.text.TextUtils
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.accessibility.AccessibilityEvent
import android.widget.PopupMenu
import android.widget.HorizontalScrollView
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.customview.widget.ExploreByTouchHelper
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
  open val listIndent: Int get() = 0

  abstract fun sameContent(other: MarkdownSegment): Boolean
}

/** `blockImages` are the images that fill their line, which need its width before they are measured. */
internal class TextSegment(
  val text: CharSequence,
  val blockImages: Array<MarkdownImageSpan>,
) : MarkdownSegment() {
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
  override val listIndent: Int = 0,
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
    other is CodeSegment && code == other.code && language == other.language && listIndent == other.listIndent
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
  val columnOffsets = IntArray(columnWidths.size + 1).also { offsets ->
    for (index in columnWidths.indices) offsets[index + 1] = offsets[index] + columnWidths[index]
  }
  val rowOffsets = IntArray(rowHeights.size + 1).also { offsets ->
    for (index in rowHeights.indices) offsets[index + 1] = offsets[index] + rowHeights[index]
  }
  val width = columnOffsets.last() + border
  val height = rowOffsets.last() + border
}

internal class TableSegment(
  private val source: String,
  private val rows: List<List<CharSequence>>,
  private val alignments: List<Layout.Alignment>,
  override val quoteDepth: Int,
  private val tableStyle: MarkdownStyle,
  private val density: Float,
  override val listIndent: Int = 0,
) : MarkdownSegment() {
  private val imageState = rows.flatten().flatMap { cell ->
    (cell as? Spanned)?.getSpans(0, cell.length, MarkdownImageSpan::class.java)
      ?.map { it.bitmap }.orEmpty()
  }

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
        tallest = max(tallest, layout.height)
      }
      heights[rowIndex] = tallest + padV * 2
      layouts
    }
    val border = max(1, (tableStyle.blockBorderWidth * density).roundToInt())
    TableGrid(widths, heights, cells, border, padH, padV)
  }

  override fun sameContent(other: MarkdownSegment): Boolean =
    other is TableSegment && source == other.source && imageState == other.imageState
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
internal class RenderedDocument(
  val segments: List<MarkdownSegment>,
  val missingImages: Boolean,
  val taskSourceLines: List<Int> = emptyList(),
)

/** What a document's views tell the hybrid view; one instance per document view. */
internal class MarkdownCallbacks {
  var onLinkClick: ((String) -> Unit)? = null
  var onLinkLongClick: ((url: String, anchor: View, x: Float, y: Float) -> Unit)? = null
  var onImageClick: ((String) -> Unit)? = null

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

internal fun imageAt(layout: Layout, x: Int, y: Int): String? {
  val spanned = layout.text as? Spanned ?: return null
  if (y < 0 || y > layout.height) return null
  val line = layout.getLineForVertical(y)
  if (x < layout.getLineLeft(line) || x > layout.getLineRight(line)) return null
  val offset = layout.getOffsetForHorizontal(line, x.toFloat())
  fun containsPoint(image: MarkdownImageSpan): Boolean {
    val selection = Path()
    layout.getSelectionPath(spanned.getSpanStart(image), spanned.getSpanEnd(image), selection)
    val bounds = RectF()
    selection.computeBounds(bounds, true)
    return bounds.contains(x.toFloat(), y.toFloat())
  }
  val image = spanned.getSpans(offset, offset, MarkdownImageSpan::class.java).firstOrNull(::containsPoint)
    ?: if (offset > 0) spanned.getSpans(offset - 1, offset, MarkdownImageSpan::class.java).firstOrNull(::containsPoint) else null
  return image?.url
}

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

private const val CELL_ACTION_START = 0x01000000

/** Draws a table's shared grid and handles image and link taps in its cells. */

internal class TableGridView(context: Context) : View(context) {
  private data class CellTarget(val url: String, val image: Boolean, val destination: String = url)
  private data class CellAction(val label: String, val target: CellTarget)

  private var virtualIdBase = 0
  var grid: TableGrid? = null
    set(value) {
      if (field === value) return
      clearPress()
      linkChooser?.dismiss()
      val focused = accessibility.keyboardFocusedVirtualViewId
      val previous = field
      val focusedCell = focused - virtualIdBase
      val restoreFocus = focused != ExploreByTouchHelper.INVALID_ID && previous != null && value != null &&
        focusedCell in 0 until previous.rowHeights.size * previous.columnWidths.size && sameCells(previous, value)
      if (focused != ExploreByTouchHelper.INVALID_ID) accessibility.clearKeyboardFocusForVirtualView(focused)
      setOnCreateContextMenuListener(null)
      virtualIdBase += field?.let { it.rowHeights.size * it.columnWidths.size } ?: 0
      field = value
      accessibility.invalidateRoot()
      if (restoreFocus) accessibility.requestKeyboardFocusForVirtualView(virtualIdBase + focusedCell)
    }
  private var linkChooser: PopupMenu? = null
  var tableStyle: MarkdownStyle? = null
  var callbacks: MarkdownCallbacks? = null
  private val radius = BLOCK_RADIUS_DP * resources.displayMetrics.density
  private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
  private val stroke = Paint(Paint.ANTI_ALIAS_FLAG)
  private val box = RectF()
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var activeTarget: CellTarget? = null
  private var handledLongPress = false
  private val linkLongPress = Runnable {
    val target = activeTarget?.takeUnless { it.image } ?: return@Runnable
    val showMenu = callbacks?.onLinkLongClick ?: return@Runnable
    activeTarget = null
    handledLongPress = true
    showMenu(target.url, this, downX, downY)
  }

  private fun clearPress() {
    removeCallbacks(linkLongPress)
    activeTarget = null
    handledLongPress = false
  }

  override fun onDetachedFromWindow() {
    linkChooser?.dismiss()
    clearPress()
    setOnCreateContextMenuListener(null)
    super.onDetachedFromWindow()
  }

  private val accessibility = object : ExploreByTouchHelper(this) {
    override fun getVirtualViewAt(x: Float, y: Float): Int {
      val shown = grid ?: return INVALID_ID
      val half = shown.border / 2f
      if (x < half || y < half || x >= shown.width - half || y >= shown.height - half) return INVALID_ID
      var top = half
      for (row in shown.rowHeights.indices) {
        top += shown.rowHeights[row]
        if (y >= top) continue
        var left = half
        for (column in shown.columnWidths.indices) {
          left += shown.columnWidths[column]
          if (x < left) return virtualIdBase + row * shown.columnWidths.size + column
        }
      }
      return INVALID_ID
    }

    override fun getVisibleVirtualViews(ids: MutableList<Int>) {
      val shown = grid ?: return
      for (id in 0 until shown.rowHeights.size * shown.columnWidths.size) ids.add(virtualIdBase + id)
    }

    override fun onPopulateNodeForHost(node: AccessibilityNodeInfoCompat) {
      super.onPopulateNodeForHost(node)
      val shown = grid ?: return
      node.setCollectionInfo(AccessibilityNodeInfoCompat.CollectionInfoCompat.obtain(
        shown.rowHeights.size, shown.columnWidths.size, false,
      ))
    }

    override fun onPopulateNodeForVirtualView(id: Int, node: AccessibilityNodeInfoCompat) {
      val shown = grid
      val columns = shown?.columnWidths?.size ?: 0
      val cellId = id - virtualIdBase
      if (shown == null || columns == 0 || cellId !in 0 until shown.rowHeights.size * columns) {
        node.text = ""
        node.setBoundsInParent(Rect(0, 0, 1, 1))
        node.isEnabled = false
        return
      }
      val row = cellId / columns
      val column = cellId % columns
      val cell = shown.cells[row][column]
      node.text = cellText(cell?.text ?: "")
      node.className = "android.widget.TextView"
      node.setCollectionItemInfo(AccessibilityNodeInfoCompat.CollectionItemInfoCompat.obtain(
        row, 1, column, 1, row == 0,
      ))
      node.isHeading = row == 0
      node.setBoundsInParent(cellBounds(shown, row, column))
      val actions = cellActions(id)
      if (actions.isNotEmpty()) {
        node.isClickable = true
        node.addAction(AccessibilityNodeInfoCompat.ACTION_CLICK)
      }
      for ((index, action) in actions.withIndex()) {
        node.addAction(AccessibilityNodeInfoCompat.AccessibilityActionCompat(CELL_ACTION_START + index, action.label))
      }
    }

    override fun onVirtualViewKeyboardFocusChanged(id: Int, hasFocus: Boolean) {
      if (!hasFocus) return
      revealKeyboardFocus()
    }

    override fun onPerformActionForVirtualView(id: Int, action: Int, arguments: Bundle?): Boolean {
      val actions = cellActions(id)
      if (action == AccessibilityNodeInfoCompat.ACTION_CLICK && actions.size > 1) return showCellActions(actions)
      val target = if (action == AccessibilityNodeInfoCompat.ACTION_CLICK) {
        actions.singleOrNull()?.target
      } else actions.getOrNull(action - CELL_ACTION_START)?.target
      if (target == null) return false
      activate(target)
      sendEventForVirtualView(id, AccessibilityEvent.TYPE_VIEW_CLICKED)
      return true
    }
  }

  fun keyboardFocusBounds(): Rect? {
    val shown = grid ?: return null
    val columns = shown.columnWidths.size
    val cellId = accessibility.keyboardFocusedVirtualViewId - virtualIdBase
    if (columns == 0 || cellId !in 0 until shown.rowHeights.size * columns) return null
    return cellBounds(shown, cellId / columns, cellId % columns)
  }

  fun revealKeyboardFocus() {
    keyboardFocusBounds()?.let { requestRectangleOnScreen(it, true) }
  }

  private fun cellBounds(shown: TableGrid, row: Int, column: Int): Rect {
    val half = shown.border / 2f
    return Rect((shown.columnOffsets[column] + half).roundToInt(), (shown.rowOffsets[row] + half).roundToInt(),
      (shown.columnOffsets[column + 1] + half).roundToInt(), (shown.rowOffsets[row + 1] + half).roundToInt())
  }

  private fun cellText(source: CharSequence): String {
    val text = SpannableStringBuilder(source)
    val images = text.getSpans(0, text.length, MarkdownImageSpan::class.java)
    for (image in images.sortedByDescending { text.getSpanStart(it) }) {
      text.replace(text.getSpanStart(image), text.getSpanEnd(image), image.alt)
    }
    return text.toString()
  }

  private fun cellActions(id: Int): List<CellAction> {
    val shown = grid ?: return emptyList()
    val columns = shown.columnWidths.size
    val cellId = id - virtualIdBase
    if (columns == 0 || cellId !in 0 until shown.rowHeights.size * columns) return emptyList()
    return cellActions(shown, cellId)
  }

  private fun cellActions(shown: TableGrid, cellId: Int): List<CellAction> {
    val columns = shown.columnWidths.size
    val text = shown.cells[cellId / columns][cellId % columns]?.text as? Spanned ?: return emptyList()
    return text.getSpans(0, text.length, Any::class.java)
      .sortedBy { text.getSpanStart(it) }
      .mapNotNull { span ->
        val target = when (span) {
          is MarkdownImageSpan -> CellTarget(span.url, true)
          is MarkdownLinkSpan -> CellTarget(span.url, false, span.destination)
          is MarkdownPillLinkSpan -> CellTarget(span.url, false, span.destination)
          else -> null
        } ?: return@mapNotNull null
        val label = if (span is MarkdownImageSpan) span.alt else cellText(text.subSequence(text.getSpanStart(span), text.getSpanEnd(span)))
        CellAction(label.ifBlank { target.url }, target)
      }
  }

  fun sameCells(previous: TableGrid, next: TableGrid): Boolean {
    val columns = previous.columnWidths.size
    if (columns != next.columnWidths.size || previous.rowHeights.size != next.rowHeights.size) return false
    for (row in previous.rowHeights.indices) {
      for (column in 0 until columns) {
        if (cellText(previous.cells[row][column]?.text ?: "") != cellText(next.cells[row][column]?.text ?: "") ||
          cellActions(previous, row * columns + column) != cellActions(next, row * columns + column)) return false
      }
    }
    return true
  }

  private fun showCellActions(actions: List<CellAction>): Boolean {
    val expectedGrid = grid
    linkChooser?.dismiss()
    val chooser = PopupMenu(context, this)
    for ((index, action) in actions.withIndex()) chooser.menu.add(0, index, index, action.label)
    chooser.setOnMenuItemClickListener { item ->
      val target = actions.getOrNull(item.itemId)?.target
      if (grid !== expectedGrid || target == null) false else {
        activate(target)
        true
      }
    }
    chooser.setOnDismissListener { if (linkChooser === chooser) linkChooser = null }
    linkChooser = chooser
    chooser.show()
    return true
  }

  private fun activate(target: CellTarget) {
    if (target.image) callbacks?.onImageClick?.invoke(target.url) else callbacks?.onLinkClick?.invoke(target.url)
  }

  override fun dispatchHoverEvent(event: MotionEvent): Boolean =
    accessibility.dispatchHoverEvent(event) || super.dispatchHoverEvent(event)

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    accessibility.dispatchKeyEvent(event) || super.dispatchKeyEvent(event)

  override fun onFocusChanged(gainFocus: Boolean, direction: Int, previouslyFocusedRect: Rect?) {
    super.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
    accessibility.onFocusChanged(gainFocus, direction, previouslyFocusedRect)
  }

  init {
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
    ViewCompat.setAccessibilityDelegate(this, accessibility)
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
          val saved = canvas.save()
          canvas.clipRect(dx, dy, x + half + shown.columnWidths[column] - shown.padH, y + half + shown.rowHeights[row] - shown.padV)
          canvas.translate(dx, dy)
          cell.draw(canvas)
          canvas.restoreToCount(saved)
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

  private fun targetAt(x: Float, y: Float): CellTarget? {
    val shown = grid ?: return null
    val half = shown.border / 2f
    if (x < half || y < half || x >= shown.width - half || y >= shown.height - half) return null
    val gridX = x - half
    val gridY = y - half
    var top = 0
    for (row in shown.rowHeights.indices) {
      val bottom = top + shown.rowHeights[row]
      if (gridY < bottom) {
        var left = 0
        for (column in shown.columnWidths.indices) {
          val right = left + shown.columnWidths[column]
          if (gridX < right) {
            val cell = shown.cells[row][column] ?: return null
            val cellX = gridX - left - shown.padH
            val cellY = gridY - top - shown.padV
            if (cellX < 0 || cellY < 0 || cellX >= cell.width || cellY >= cell.height) return null
            return imageAt(cell, cellX.toInt(), cellY.toInt())?.let { CellTarget(it, true) }
              ?: linkAt(cell, cellX.toInt(), cellY.toInt())?.let { CellTarget(it, false) }
          }
          left = right
        }
        return null
      }
      top = bottom
    }
    return null
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        clearPress()
        downX = event.x
        downY = event.y
        activeTarget = targetAt(event.x, event.y)
        if (activeTarget?.image == false) postDelayed(linkLongPress, ViewConfiguration.getLongPressTimeout().toLong())
        return activeTarget != null
      }
      MotionEvent.ACTION_MOVE -> {
        if (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop) {
          removeCallbacks(linkLongPress)
          activeTarget = null
        }
        return activeTarget != null || handledLongPress
      }
      MotionEvent.ACTION_UP -> {
        val target = activeTarget
        val handled = handledLongPress
        clearPress()
        if (handled) return true
        if (target == null) return false
        activate(target)
        return true
      }
      MotionEvent.ACTION_CANCEL -> clearPress()
    }
    return false
  }
}

/** A table as a grid as wide as its cells need, scrolling sideways when that is wider than the message. */
internal class TableView(context: Context) : ViewGroup(context) {
  private val gridView = TableGridView(context)
  private val scrollView = BlockScrollView(context)
  private var segment: TableSegment? = null
  private var pendingScrollX: Int? = null

  init {
    scrollView.addView(gridView, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT))
    addView(scrollView)
  }

  fun bind(next: TableSegment, style: MarkdownStyle, callbacks: MarkdownCallbacks) {
    gridView.callbacks = callbacks
    if (segment === next && gridView.tableStyle === style) return
    val previousGrid = gridView.grid
    pendingScrollX = if (previousGrid != null && gridView.sameCells(previousGrid, next.grid)) {
      pendingScrollX ?: scrollView.scrollX
    } else 0
    segment = next
    gridView.tableStyle = style
    gridView.grid = next.grid
    gridView.requestLayout()
    gridView.invalidate()
    requestLayout()
  }

  fun unbind() {
    segment = null
    pendingScrollX = 0
    gridView.grid = null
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
    pendingScrollX?.let { offset ->
      scrollView.scrollTo(offset.coerceIn(0, (gridView.width - scrollView.width).coerceAtLeast(0)), 0)
    }
    pendingScrollX = null
    gridView.revealKeyboardFocus()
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

  /** `keepUnchanged` leaves a view alone whose segment reads as before, as all but the last do while streaming. */
  fun setDocument(document: RenderedDocument, style: MarkdownStyle, keepUnchanged: Boolean) {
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

  private fun insetOf(segment: MarkdownSegment): Int = segment.quoteDepth * quoteIndent + segment.listIndent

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
