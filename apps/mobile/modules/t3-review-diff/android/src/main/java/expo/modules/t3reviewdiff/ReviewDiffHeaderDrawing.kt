package expo.modules.t3reviewdiff

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

internal fun ReviewDiffCanvasDrawing.drawDisclosureChevron(
  canvas: Canvas,
  rect: RectF,
  color: Int,
  collapsed: Boolean
) {
  borderPaint.style = Paint.Style.STROKE
  borderPaint.color = color
  borderPaint.strokeWidth = 2f * density
  borderPaint.strokeCap = Paint.Cap.ROUND
  borderPaint.strokeJoin = Paint.Join.ROUND
  val path = Path()
  if (collapsed) {
    path.moveTo(rect.left + rect.width() * 0.4f, rect.top + rect.height() * 0.28f)
    path.lineTo(rect.left + rect.width() * 0.6f, rect.centerY())
    path.lineTo(rect.left + rect.width() * 0.4f, rect.bottom - rect.height() * 0.28f)
  } else {
    path.moveTo(rect.left + rect.width() * 0.28f, rect.top + rect.height() * 0.42f)
    path.lineTo(rect.centerX(), rect.top + rect.height() * 0.62f)
    path.lineTo(rect.right - rect.width() * 0.28f, rect.top + rect.height() * 0.42f)
  }
  canvas.drawPath(path, borderPaint)
  borderPaint.style = Paint.Style.FILL
}

internal fun ReviewDiffCanvasDrawing.drawFileIcon(canvas: Canvas, rect: RectF, changeType: String) {
  val color = when (changeType) {
    "new" -> theme.addText
    "deleted" -> theme.deleteText
    else -> theme.hunkText
  }
  borderPaint.style = Paint.Style.STROKE
  borderPaint.color = color
  borderPaint.strokeWidth = 2f * density
  canvas.drawRoundRect(rect, 6f * density, 6f * density, borderPaint)

  if (changeType == "rename-pure" || changeType == "rename-changed" || changeType == "renamed") {
    drawRenameChevronIcon(canvas, rect, color)
  } else {
    backgroundPaint.color = color
    canvas.drawCircle(rect.centerX(), rect.centerY(), 3f * density, backgroundPaint)
  }
  borderPaint.style = Paint.Style.FILL
}

internal fun ReviewDiffCanvasDrawing.drawViewedCheckbox(
  canvas: Canvas,
  rect: RectF,
  checked: Boolean
) {
  if (checked) {
    backgroundPaint.color = theme.hunkText
    canvas.drawRoundRect(rect, 6f * density, 6f * density, backgroundPaint)
  }
  borderPaint.style = Paint.Style.STROKE
  borderPaint.color = if (checked) theme.hunkText else theme.mutedText
  borderPaint.strokeWidth = 1.8f * density
  canvas.drawRoundRect(rect, 6f * density, 6f * density, borderPaint)
  if (checked) {
    borderPaint.color = theme.background
    borderPaint.strokeWidth = 2f * density
    borderPaint.strokeCap = Paint.Cap.ROUND
    borderPaint.strokeJoin = Paint.Join.ROUND
    val path = Path().apply {
      moveTo(rect.left + rect.width() * 0.28f, rect.centerY())
      lineTo(rect.left + rect.width() * 0.44f, rect.bottom - rect.height() * 0.3f)
      lineTo(rect.right - rect.width() * 0.25f, rect.top + rect.height() * 0.3f)
    }
    canvas.drawPath(path, borderPaint)
  }
  borderPaint.style = Paint.Style.FILL
}

internal fun ReviewDiffCanvasDrawing.drawNoticeIcon(canvas: Canvas, rect: RectF, color: Int) {
  borderPaint.style = Paint.Style.STROKE
  borderPaint.color = color
  borderPaint.strokeWidth = 1.7f * density
  borderPaint.strokeCap = Paint.Cap.ROUND
  canvas.drawOval(rect, borderPaint)
  canvas.drawLine(
    rect.centerX(),
    rect.top + rect.height() * 0.3f,
    rect.centerX(),
    rect.top + rect.height() * 0.58f,
    borderPaint,
  )
  borderPaint.style = Paint.Style.FILL
  canvas.drawCircle(rect.centerX(), rect.bottom - rect.height() * 0.24f, density, borderPaint)
}

private fun ReviewDiffCanvasDrawing.drawRenameChevronIcon(canvas: Canvas, rect: RectF, color: Int) {
  borderPaint.style = Paint.Style.STROKE
  borderPaint.color = color
  borderPaint.strokeWidth = 1.8f * density
  borderPaint.strokeCap = Paint.Cap.ROUND
  borderPaint.strokeJoin = Paint.Join.ROUND
  val chevronWidth = 3.6f * density
  val chevronHeight = 8f * density
  val gap = 2.4f * density
  val startX = rect.centerX() - (chevronWidth * 2f + gap) / 2f
  val path = Path()
  for (x in listOf(startX, startX + chevronWidth + gap)) {
    path.moveTo(x, rect.centerY() - chevronHeight / 2f)
    path.lineTo(x + chevronWidth, rect.centerY())
    path.lineTo(x, rect.centerY() + chevronHeight / 2f)
  }
  canvas.drawPath(path, borderPaint)
}

internal fun ReviewDiffCanvasDrawing.fileHeaderChevronRect(
  top: Int,
  bottom: Int,
  style: DiffStyle,
): RectF {
  val centerY = (top + bottom) / 2f
  val left = style.fileHeaderHorizontalPaddingPx
  return RectF(left, centerY - 10f * density, left + 20f * density, centerY + 10f * density)
}

internal fun ReviewDiffCanvasDrawing.fileHeaderIconRect(
  top: Int,
  bottom: Int,
  style: DiffStyle,
): RectF {
  val chevron = fileHeaderChevronRect(top, bottom, style)
  return RectF(
    chevron.right + 8f * density,
    chevron.top,
    chevron.right + 28f * density,
    chevron.bottom,
  )
}

internal fun ReviewDiffCanvasDrawing.fileHeaderCheckboxRect(
  top: Int,
  bottom: Int,
  width: Int,
  style: DiffStyle,
): RectF {
  val centerY = (top + bottom) / 2f
  val right = width - style.fileHeaderHorizontalPaddingPx
  return RectF(
    right - 20f * density,
    centerY - 10f * density,
    right,
    centerY + 10f * density,
  )
}

internal fun ReviewDiffCanvasDrawing.fileHeaderCheckboxHitRect(
  top: Int,
  bottom: Int,
  width: Int,
  style: DiffStyle,
): RectF {
  val checkbox = fileHeaderCheckboxRect(top, bottom, width, style)
  return RectF(checkbox.left - 14f * density, top.toFloat(), width.toFloat(), bottom.toFloat())
}

internal fun ReviewDiffCanvasDrawing.drawFileHeader(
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
  val deleteText = "-${row.deletions}"
  val deleteWidth = uiPaint.measureText(deleteText)
  val addText = "+${row.additions}"
  val addWidth = uiPaint.measureText(addText)
  val countGap = 4f * density
  val countsRight = if (row.fileAction != null) {
    width - 110f * density
  } else if (state.showViewedCheckbox) {
    checkboxRect.left - 10f * density
  } else {
    width - 16f * density
  }
  val countsX = countsRight - deleteWidth - countGap - addWidth
  val baseline = centeredBaseline(top, bottom, uiPaint)
  canvas.drawText(deleteText, countsX, baseline, uiPaint)
  uiPaint.color = theme.addText
  canvas.drawText(addText, countsX + deleteWidth + countGap, baseline, uiPaint)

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

private fun ReviewDiffCanvasDrawing.drawFileHeaderPath(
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

private fun ReviewDiffCanvasDrawing.drawRenamePath(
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

private fun ReviewDiffCanvasDrawing.drawFileHeaderAction(
  canvas: Canvas,
  row: DiffRow,
  rect: RectF,
) {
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

internal fun ReviewDiffCanvasDrawing.fileHeaderPathLayout(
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

private fun ReviewDiffCanvasDrawing.maxHeaderPathOffset(layout: FileHeaderPathLayout): Int = max(
  0,
  ceil(uiPaint.measureText(layout.displayPath) - layout.rect.width()).toInt(),
)

private fun ReviewDiffCanvasDrawing.centeredBaseline(top: Int, bottom: Int, paint: Paint): Float {
  val metrics = paint.fontMetrics
  return (top + bottom) / 2f - (metrics.ascent + metrics.descent) / 2f
}

internal fun ReviewDiffCanvasDrawing.drawFileHeaderPathScrollFades(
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

private fun ReviewDiffCanvasDrawing.drawHorizontalFade(
  canvas: Canvas,
  rect: RectF,
  fadesToRight: Boolean,
) {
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
