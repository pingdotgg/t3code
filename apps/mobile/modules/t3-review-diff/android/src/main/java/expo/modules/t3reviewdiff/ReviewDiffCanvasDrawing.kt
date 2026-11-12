package expo.modules.t3reviewdiff

import android.content.Context
import android.content.res.AssetManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.text.TextPaint
import com.facebook.react.common.assets.ReactFontManager
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

internal class ReviewDiffCanvasDrawing(context: Context) {
  val density = context.resources.displayMetrics.density
  val headerCounts = FileHeaderCountCache(4f * density)
  var theme: DiffTheme = DiffTheme.fallback("light")

  val backgroundPaint = Paint()
  val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    hinting = Paint.HINTING_ON
    isSubpixelText = false
    clearShadowLayer()
  }
  val uiPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    hinting = Paint.HINTING_ON
    isSubpixelText = false
    clearShadowLayer()
  }

  private val assets = context.assets
  private var typefaces = ReviewDiffTypefaces(assets, "monospace", "sans-serif", "sans-serif")

  init {
    textPaint.typeface = typefaces.regular
    uiPaint.typeface = typefaces.uiBold
  }

  fun applyFonts(style: DiffStyle) {
    if (typefaces.matches(style)) return
    typefaces = ReviewDiffTypefaces(
      assets,
      style.codeFontFamily,
      style.uiFontFamily,
      style.uiBoldFontFamily,
    )
    textPaint.typeface = typefaces.regular
  }

  fun fileHeaderChevronRect(top: Int, bottom: Int, style: DiffStyle): RectF {
    val centerY = (top + bottom) / 2f
    val left = style.fileHeaderHorizontalPaddingPx
    return RectF(left, centerY - 10f * density, left + 20f * density, centerY + 10f * density)
  }

  fun fileHeaderIconRect(top: Int, bottom: Int, style: DiffStyle): RectF {
    val chevron = fileHeaderChevronRect(top, bottom, style)
    return RectF(
      chevron.right + 8f * density,
      chevron.top,
      chevron.right + 28f * density,
      chevron.bottom,
    )
  }

  fun fileHeaderCheckboxRect(top: Int, bottom: Int, width: Int, style: DiffStyle): RectF {
    val centerY = (top + bottom) / 2f
    val right = width - style.fileHeaderHorizontalPaddingPx
    return RectF(
      right - 20f * density,
      centerY - 10f * density,
      right,
      centerY + 10f * density,
    )
  }

  fun fileHeaderCheckboxHitRect(top: Int, bottom: Int, width: Int, style: DiffStyle): RectF {
    val checkbox = fileHeaderCheckboxRect(top, bottom, width, style)
    return RectF(checkbox.left - 14f * density, top.toFloat(), width.toFloat(), bottom.toFloat())
  }

  fun drawFileHeader(
    canvas: Canvas,
    row: DiffRow,
    rect: RectF,
    style: DiffStyle,
    state: FileHeaderDrawingState
  ) {
    val top = rect.top.toInt()
    val bottom = rect.bottom.toInt()
    val width = rect.width().toInt()
    backgroundPaint.color = theme.headerBackground
    canvas.drawRect(rect, backgroundPaint)

    val chevronRect = fileHeaderChevronRect(top, bottom, style)
    val iconRect = fileHeaderIconRect(top, bottom, style)
    val checkboxRect = fileHeaderCheckboxRect(top, bottom, width, style)
    drawDisclosureChevron(
      canvas,
      chevronRect,
      theme.mutedText,
      collapsed = state.collapsed,
    )
    drawFileIcon(canvas, iconRect, row.changeType)
    if (state.showViewedCheckbox) {
      val saved = canvas.saveLayerAlpha(checkboxRect, if (state.viewedCheckboxEnabled) 255 else 102)
      drawViewedCheckbox(
        canvas,
        checkboxRect,
        state.viewed,
      )
      canvas.restoreToCount(saved)
    }

    configureUiPaint(
      paint = uiPaint,
      color = theme.deleteText,
      size = style.fileHeaderMetaFontSizePx,
      weight = style.fileHeaderMetaFontWeight,
    )
    val counts = headerCounts.get(row, uiPaint)
    val countGap = 4f * density
    val countsRight = if (row.fileAction != null) {
      width - 110f * density
    } else if (state.showViewedCheckbox) {
      checkboxRect.left - 10f * density
    } else {
      width - 16f * density
    }
    val countsX = countsRight - counts.width
    val baseline = centeredBaseline(top, bottom, uiPaint)
    var countX = countsX
    counts.additions?.let { text ->
      uiPaint.color = theme.addText
      canvas.drawText(text, countX, baseline, uiPaint)
      countX += counts.additionsWidth + countGap
    }
    counts.deletions?.let { text ->
      uiPaint.color = theme.deleteText
      canvas.drawText(text, countX, baseline, uiPaint)
    }

    val pathLayout = fileHeaderPathLayout(row, iconRect, countsX, style)
    val maxPathOffset = maxHeaderPathOffset(pathLayout)
    val pathOffset = state.pathOffset
      .coerceIn(0, maxPathOffset)
    drawFileHeaderPath(canvas, row, pathLayout, pathOffset, maxPathOffset)
    drawFileHeaderAction(canvas, row, rect)
    borderPaint.color = theme.border
    borderPaint.strokeWidth = density
    canvas.drawLine(0f, bottom - density / 2f, width.toFloat(), bottom - density / 2f, borderPaint)
  }

  private fun drawFileHeaderPath(
    canvas: Canvas,
    row: DiffRow,
    pathLayout: FileHeaderPathLayout,
    pathOffset: Int,
    maxPathOffset: Int
  ) {
    canvas.save()
    canvas.clipRect(pathLayout.rect)
    val metrics = uiPaint.fontMetrics
    val baseline = pathLayout.rect.centerY() - (metrics.ascent + metrics.descent) / 2f
    if (row.renameSegments.isNotEmpty()) {
      drawRenamePath(canvas, row, pathLayout, pathOffset, baseline)
    } else {
      canvas.drawText(pathLayout.displayPath, pathLayout.rect.left - pathOffset, baseline, uiPaint)
    }
    canvas.restore()
    drawFileHeaderPathScrollFades(canvas, pathLayout.rect, pathOffset, maxPathOffset)
  }

  private fun drawRenamePath(
    canvas: Canvas,
    row: DiffRow,
    pathLayout: FileHeaderPathLayout,
    pathOffset: Int,
    baseline: Float
  ) {
    var x = pathLayout.rect.left - pathOffset
    for (segment in row.renameSegments) {
      val segmentWidth = uiPaint.measureText(segment.text)
      if (segment.kind == "removed" || segment.kind == "added") {
        backgroundPaint.color =
          if (segment.kind == "removed") theme.deleteBackground else theme.addBackground
        canvas.drawRect(
          x,
          pathLayout.rect.top,
          x + segmentWidth,
          pathLayout.rect.bottom,
          backgroundPaint
        )
      }
      uiPaint.color = if (segment.kind == "context") theme.mutedText else theme.text
      canvas.drawText(segment.text, x, baseline, uiPaint)
      x += segmentWidth
    }
  }

  private fun drawFileHeaderAction(canvas: Canvas, row: DiffRow, rect: RectF) {
    val top = rect.top.toInt()
    val bottom = rect.bottom.toInt()
    val width = rect.width().toInt()
    row.fileAction?.let { label ->
      val rect = RectF(
        width - 96 * density,
        top + 7 * density,
        width - 10 * density,
        bottom - 7 * density
      )
      backgroundPaint.color = theme.border
      backgroundPaint.style = Paint.Style.STROKE
      backgroundPaint.strokeWidth = density
      canvas.drawRoundRect(rect, 6 * density, 6 * density, backgroundPaint)
      backgroundPaint.style = Paint.Style.FILL
      configureUiPaint(
        uiPaint,
        if (row.fileActionDisabled) theme.mutedText else theme.hunkText,
        12 * density,
        "semibold"
      )
      canvas.drawText(
        label,
        rect.centerX() - uiPaint.measureText(label) / 2,
        centeredBaseline(top, bottom, uiPaint),
        uiPaint
      )
    }
  }

  fun fileHeaderPathLayout(
    row: DiffRow,
    iconRect: RectF,
    countsX: Float,
    style: DiffStyle
  ): FileHeaderPathLayout {
    configureUiPaint(
      paint = uiPaint,
      color = theme.text,
      size = style.fileHeaderFontSizePx,
      weight = style.fileHeaderFontWeight,
    )
    val pathX = iconRect.right + 10f * density
    val pathWidth = max(24f * density, countsX - pathX - 12f * density)
    val centerY = iconRect.centerY()
    val displayPath = if (row.renameSegments.isNotEmpty()) {
      row.renameSegments.joinToString("") { it.text }
    } else {
      row.filePath
    }
    return FileHeaderPathLayout(
      displayPath = displayPath,
      rect = RectF(pathX, centerY - 10f * density, pathX + pathWidth, centerY + 10f * density),
    )
  }

  private fun maxHeaderPathOffset(layout: FileHeaderPathLayout): Int = max(
    0,
    ceil(uiPaint.measureText(layout.displayPath) - layout.rect.width()).toInt(),
  )

  private fun centeredBaseline(top: Int, bottom: Int, paint: Paint): Float {
    val metrics = paint.fontMetrics
    return (top + bottom) / 2f - (metrics.ascent + metrics.descent) / 2f
  }

  fun configureUiPaint(paint: Paint, color: Int, size: Float, weight: String) {
    paint.typeface = if (isBoldFontWeight(weight)) typefaces.uiBold else typefaces.ui
    configureTextPaint(paint, color, size)
  }

  fun configureMonospacePaint(color: Int, size: Float, weight: String) {
    textPaint.typeface = typefaces.forWeight(weight)
    configureTextPaint(textPaint, color, size)
  }

  fun configureCodePaint(color: Int, fontStyle: Int, style: DiffStyle) {
    val tokenBold = fontStyle and 2 != 0
    val italic = fontStyle and 1 != 0
    applyFonts(style)
    textPaint.typeface = when {
      tokenBold && italic -> typefaces.boldItalic
      tokenBold -> typefaces.bold
      italic -> typefaces.italic
      else -> typefaces.forWeight(style.codeFontWeight)
    }
    configureTextPaint(textPaint, color, style.codeFontSizePx)
    textPaint.isUnderlineText = fontStyle and 4 != 0
  }

  var codeLayouts = CodeLayoutCache()

  /** Capture paint on the UI thread; the decode worker owns the new cache until publication. */
  fun prepareRows(
    tokens: Map<String, List<DiffToken>>,
    style: DiffStyle,
    width: Int,
    isCancelled: () -> Boolean = { false }
  ): (List<DiffRow>) -> CodeLayoutCache {
    configureCodePaint(theme.text, 0, style)
    val paint = TextPaint(textPaint)
    val colors = theme
    val cache = codeLayouts.copyForPreparation()
    val availableWidth = (
      width - style.changeBarWidthPx - style.gutterWidthPx -
        style.codePaddingPx * 2f
      ).toInt()
    return { rows ->
      cache.apply { layout(rows, tokens, paint, style, colors, availableWidth, isCancelled) }
    }
  }

  fun codeWrapLayout(
    rows: List<DiffRow>,
    tokens: Map<String, List<DiffToken>>,
    style: DiffStyle,
    width: Int
  ): CodeWrapLayout {
    configureCodePaint(theme.text, 0, style)
    val availableWidth = width - style.changeBarWidthPx - style.gutterWidthPx -
      style.codePaddingPx * 2f
    return codeLayouts.layout(rows, tokens, textPaint, style, theme, availableWidth.toInt())
  }

  private data class WidthEntry(val row: DiffRow, val tokens: List<DiffToken>?, val width: Float)

  private var widthEntries = emptyMap<String, WidthEntry>()
  private var widthRows: List<DiffRow>? = null
  private var widthTokens: Map<String, List<DiffToken>>? = null
  private var widthStyle: DiffStyle? = null
  private var measuredContentWidth = 0
  private var asciiCharacterWidth = 0f
  private var asciiFixedPitch = false
  private var wordDiffLefts = FloatArray(0)

  fun tokensChangeWidth(
    previous: Map<String, List<DiffToken>>,
    next: Map<String, List<DiffToken>>,
    style: DiffStyle
  ): Boolean {
    if (widthStyle != style) return true

    fun changed(id: String): Boolean {
      val before = previous[id]
      val after = next[id]
      if (before == after) return false
      return if (widthEntries.containsKey(id) ||
        before.orEmpty().any { it.fontStyle and 3 != 0 } ||
        after.orEmpty().any { it.fontStyle and 3 != 0 }
      ) {
        // Native run boundaries and fallback fonts can change advances, including ASCII italics.
        before?.size != after?.size || before.orEmpty().indices.any { index ->
          val old = before.orEmpty()[index]
          val new = after.orEmpty()[index]
          old.content != new.content || old.fontStyle and 3 != new.fontStyle and 3
        }
      } else {
        before != null && after != null &&
          before.sumOf { it.content.length } != after.sumOf { it.content.length }
      }
    }
    val changed = next.keys.any(::changed) || previous.keys.any { it !in next && changed(it) }
    // Paint-only patches must not make the next comment/viewport update remeasure rows.
    if (!changed) widthTokens = next
    return changed
  }

  fun contentWidth(
    rows: List<DiffRow>,
    tokens: Map<String, List<DiffToken>>,
    style: DiffStyle
  ): Int {
    if (style.wordWrap) {
      widthEntries = emptyMap()
      widthRows = null
      widthTokens = null
      widthStyle = null
      return 0
    }
    // Comment heights and viewport resizing do not change unwrapped text widths.
    if (widthRows !== rows || widthTokens !== tokens || widthStyle != style) {
      if (widthStyle != style) {
        widthEntries = emptyMap()
        configureCodePaint(theme.text, 0, style)
        asciiCharacterWidth = textPaint.measureText("M")
        // Some system font weights resolve to proportional fallbacks even for "monospace".
        val glyphs = CharArray(95) { (' '.code + it).toChar() }.concatToString()
        val advances = FloatArray(glyphs.length)
        textPaint.getTextWidths(glyphs, advances)
        asciiFixedPitch = advances.all { it == asciiCharacterWidth }
      }
      val next = HashMap<String, WidthEntry>()
      var widest = 0f
      for (row in rows) {
        if (row.kind != "line" && row.kind != "hunk") continue
        val rowTokens = if (row.kind == "line") tokens[row.id] else null
        val asciiWidth = asciiRowWidth(row, rowTokens)
        val measured = if (asciiWidth >= 0f) {
          asciiWidth
        } else {
          val entry = widthEntry(row, rowTokens, style)
          next[row.id] = entry
          entry.width
        }
        widest = max(widest, measured)
      }
      widthEntries = next
      widthRows = rows
      widthTokens = tokens
      widthStyle = style
      measuredContentWidth = ceil(
        style.changeBarWidthPx + style.gutterWidthPx + style.codePaddingPx * 2f + widest,
      ).toInt()
    }
    return measuredContentWidth
  }

  private fun widthEntry(row: DiffRow, tokens: List<DiffToken>?, style: DiffStyle): WidthEntry {
    val cached = widthEntries[row.id]
    return if (cached?.row == row && cached.tokens == tokens) {
      cached
    } else {
      WidthEntry(row, tokens, measureRowWidth(row, tokens, style))
    }
  }

  private fun asciiRowWidth(row: DiffRow, tokens: List<DiffToken>?): Float {
    val fixedPitch = asciiFixedPitch && row.kind == "line" && row.isPlainAscii
    if (!fixedPitch || tokens.orEmpty().any { it.fontStyle and 3 != 0 }) {
      return -1f
    }
    val length = if (tokens.isNullOrEmpty()) {
      row.content.length
    } else {
      tokens.sumOf {
        it.content.length
      }
    }
    return length * asciiCharacterWidth
  }

  private fun measureRowWidth(row: DiffRow, tokens: List<DiffToken>?, style: DiffStyle): Float {
    if (row.kind == "hunk") {
      configureMonospacePaint(theme.hunkText, style.hunkFontSizePx, style.hunkFontWeight)
      return textPaint.measureText(row.text.ifEmpty { row.content })
    }
    val lines = CodeWrapLayout.NONE.lines(row)
    return forEachCodePiece(row, tokens, style, lines) { text, start, end, _, _, _, _ ->
      textPaint.measureText(text, start, end)
    }
  }

  /** Row width, highlights and drawCode share these drawText pieces so their positions agree. */
  private inline fun forEachCodePiece(
    row: DiffRow,
    tokens: List<DiffToken>?,
    style: DiffStyle,
    lines: CodeLines,
    piece: (
      text: String,
      start: Int,
      end: Int,
      tokenStart: Int,
      x: Float,
      line: Int,
      note: Boolean
    ) -> Float
  ): Float {
    val noteStart = row.noteStart ?: Int.MAX_VALUE
    var line = 0
    var x = 0f
    var tokenStart = 0
    val runCount = if (tokens.isNullOrEmpty()) 1 else tokens.size
    for (index in 0 until runCount) {
      val run = tokens?.getOrNull(index)
      val text = run?.content ?: row.content
      var start = 0
      while (start < text.length) {
        while (line + 1 < lines.starts.size && lines.starts[line + 1] <= tokenStart + start) {
          line += 1
          x = 0f
        }
        val note = tokenStart + start >= noteStart
        var end = min(text.length, lines.end(line, Int.MAX_VALUE) - tokenStart)
        if (!note) end = min(end, noteStart - tokenStart)
        if (start == 0 || tokenStart + start == noteStart) {
          configureCodePaint(
            if (note) theme.warningText else run?.color ?: theme.text,
            run?.fontStyle ?: 0,
            style,
          )
        }
        x += piece(text, start, end, tokenStart, x, line, note)
        start = end
      }
      tokenStart += text.length
    }
    return x
  }

  fun lineNumberColor(change: String): Int = when (change) {
    "add" -> theme.addText
    "delete" -> theme.deleteText
    else -> theme.mutedText
  }

  fun drawDeleteStripes(
    canvas: Canvas,
    top: Int,
    bottom: Int,
    width: Float,
    color: Int
  ) {
    backgroundPaint.color = color
    var y = top.toFloat()
    while (y < bottom) {
      canvas.drawRect(0f, y, width, min(bottom.toFloat(), y + density), backgroundPaint)
      y += 2f * density
    }
  }

  /** Highlights word diffs; [top]..[bottom] is the row's first visual line. */
  @Suppress("LongParameterList")
  fun drawWordDiffRanges(
    canvas: Canvas,
    row: DiffRow,
    tokens: List<DiffToken>?,
    codeX: Float,
    top: Int,
    bottom: Int,
    lines: CodeLines,
    style: DiffStyle
  ) {
    val changed = row.change == "add" || row.change == "delete"
    if (lines.nativeLayout != null || row.wordDiffRanges.isEmpty() || !changed) return
    val color = if (row.change == "add") theme.addBar else theme.deleteBar
    backgroundPaint.color = withAlpha(color, 71)
    configureCodePaint(theme.text, 0, style)
    val fontHeight = textPaint.fontMetrics.run { descent - ascent }
    val highlightHeight = max(4f * density, min(bottom - top - 4f * density, fontHeight))
    val highlightTop = (top + bottom - highlightHeight) / 2f
    if (wordDiffLefts.size < row.wordDiffRanges.size) {
      wordDiffLefts = FloatArray(row.wordDiffRanges.size)
    }
    val lefts = wordDiffLefts
    val lastEnd = row.wordDiffRanges.maxOf { it.end }
    forEachCodePiece(row, tokens, style, lines) { text, start, end, tokenStart, x, line, _ ->
      val pieceX = codeX + x
      val advance = textPaint.measureText(text, start, end)

      // Inside a piece an edge keeps its kerning and clusters, as drawText shapes the whole piece;
      // the piece's end is where drawCode starts the next one.
      fun edge(at: Int) = if (at == end) {
        pieceX + advance
      } else {
        pieceX + textPaint.getRunAdvance(text, start, end, start, end, false, at)
      }
      row.wordDiffRanges.forEachIndexed { index, range ->
        val left = max(range.start, lines.starts[line]) - tokenStart
        val right = min(range.end, lines.end(line, Int.MAX_VALUE)) - tokenStart
        if (right <= left) return@forEachIndexed
        if (left in start until end) lefts[index] = edge(left)
        if (right in start + 1..end) {
          val lineTop = highlightTop + line * lines.height
          val rightX = max(lefts[index] + 2f * density, edge(right))
          canvas.drawRoundRect(
            RectF(lefts[index], lineTop, rightX, lineTop + highlightHeight),
            3f * density,
            3f * density,
            backgroundPaint,
          )
        }
      }
      if (tokenStart + end >= lastEnd) return
      advance
    }
  }

  @Suppress("LongParameterList")
  fun drawCode(
    canvas: Canvas,
    row: DiffRow,
    tokens: List<DiffToken>?,
    codeX: Float,
    baseline: Float,
    style: DiffStyle,
    lines: CodeLines
  ) {
    val nativeLayout = lines.nativeLayout
    if (nativeLayout != null) {
      canvas.save()
      canvas.translate(codeX, baseline - nativeLayout.getLineBaseline(0))
      nativeLayout.draw(canvas)
      canvas.restore()
      return
    }
    forEachCodePiece(row, tokens, style, lines) { text, start, end, _, x, line, note ->
      val lineBaseline = baseline + line * lines.height
      if (lineBaseline + textPaint.fontMetrics.descent >= canvas.clipBounds.top &&
        lineBaseline + textPaint.fontMetrics.ascent <= canvas.clipBounds.bottom
      ) {
        val left = codeX + x
        val segmentWidth = textPaint.measureText(text, start, end)
        fillNote(canvas, note, left, left + segmentWidth, lineBaseline)
        canvas.drawText(text, start, end, left, lineBaseline, textPaint)
        segmentWidth
      } else {
        0f
      }
    }
  }

  fun noticeColor(row: DiffRow): Int =
    if (row.tone == "warning") theme.warningText else theme.mutedText

  fun noticeFill(row: DiffRow): Int =
    if (row.tone == "warning") theme.warningBackground else theme.background

  /** Fills behind a segment of a cut line's note; other segments are left alone. */
  private fun fillNote(canvas: Canvas, note: Boolean, left: Float, right: Float, baseline: Float) {
    if (!note) return
    backgroundPaint.color = theme.warningBackground
    val metrics = textPaint.fontMetrics
    val top = baseline + metrics.ascent
    canvas.drawRect(left, top, right, baseline + metrics.descent, backgroundPaint)
  }

  fun drawFileHeaderPathScrollFades(
    canvas: Canvas,
    pathRect: RectF,
    horizontalOffset: Int,
    maxOffset: Int
  ) {
    if (maxOffset <= 0 || pathRect.width() <= 0f) return
    val fadeWidth = min(28f * density, pathRect.width() / 3f)
    if (horizontalOffset > 0) {
      drawHorizontalFade(
        canvas,
        RectF(pathRect.left, pathRect.top, pathRect.left + fadeWidth, pathRect.bottom),
        fadesToRight = false,
      )
    }
    if (horizontalOffset < maxOffset) {
      drawHorizontalFade(
        canvas,
        RectF(pathRect.right - fadeWidth, pathRect.top, pathRect.right, pathRect.bottom),
        fadesToRight = true,
      )
    }
  }

  private fun configureTextPaint(paint: Paint, color: Int, size: Float) {
    paint.textSize = size
    paint.color = color
    paint.style = Paint.Style.FILL
    paint.textAlign = Paint.Align.LEFT
    paint.isUnderlineText = false
    paint.isFakeBoldText = false
    paint.clearShadowLayer()
  }

  private fun drawHorizontalFade(canvas: Canvas, rect: RectF, fadesToRight: Boolean) {
    val opaque = theme.headerBackground
    val transparent = Color.argb(0, Color.red(opaque), Color.green(opaque), Color.blue(opaque))
    backgroundPaint.shader = LinearGradient(
      rect.left,
      rect.centerY(),
      rect.right,
      rect.centerY(),
      if (fadesToRight) transparent else opaque,
      if (fadesToRight) opaque else transparent,
      Shader.TileMode.CLAMP,
    )
    canvas.drawRect(rect, backgroundPaint)
    backgroundPaint.shader = null
  }

  private fun isBoldFontWeight(weight: String): Boolean = when (weight.lowercase()) {
    "medium", "semibold", "semi-bold", "bold", "heavy", "black" -> true
    else -> false
  }

  private fun withAlpha(color: Int, alpha: Int): Int =
    Color.argb(alpha, Color.red(color), Color.green(color), Color.blue(color))
}

/** Family names come from React Native; `monospace` and `sans-serif` select the platform fonts. */
private class ReviewDiffTypefaces(
  assets: AssetManager,
  private val codeFamily: String,
  private val uiFamily: String,
  private val uiBoldFamily: String
) {
  private val fonts = ReactFontManager.getInstance()
  val regular: Typeface = fonts.getTypeface(codeFamily, Typeface.NORMAL, assets)
  private val medium: Typeface =
    if (codeFamily == "monospace") Typeface.create("monospace-medium", Typeface.NORMAL) else regular
  val bold: Typeface = fonts.getTypeface(codeFamily, Typeface.BOLD, assets)
  val italic: Typeface = fonts.getTypeface(codeFamily, Typeface.ITALIC, assets)
  val boldItalic: Typeface = fonts.getTypeface(codeFamily, Typeface.BOLD_ITALIC, assets)
  val ui: Typeface = fonts.getTypeface(uiFamily, Typeface.NORMAL, assets)
  val uiBold: Typeface = fonts.getTypeface(uiBoldFamily, Typeface.BOLD, assets)

  fun matches(style: DiffStyle): Boolean =
    style.codeFontFamily == codeFamily &&
      style.uiFontFamily == uiFamily &&
      style.uiBoldFontFamily == uiBoldFamily

  fun forWeight(weight: String): Typeface = when (weight.lowercase()) {
    "medium", "semibold", "semi-bold" -> medium
    "bold", "heavy", "black" -> bold
    else -> regular
  }
}

internal data class FileHeaderDrawingState(
  val collapsed: Boolean,
  val viewed: Boolean,
  val showViewedCheckbox: Boolean,
  val viewedCheckboxEnabled: Boolean,
  val pathOffset: Int
)

internal data class FileHeaderPathLayout(
  val displayPath: String,
  val rect: RectF
)
