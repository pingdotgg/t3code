package com.margelo.nitro.app.t3reviewdiff

import android.graphics.Paint
import android.text.StaticLayout
import android.text.TextPaint
import android.text.TextUtils
import kotlin.math.max
import kotlin.math.min

private const val COMMENT_MAX_LINES = 3

/** Comment cards draw every frame while scrolling, so each row's text is laid out once per width and style. */
internal class CommentLayoutCache(private val lineSpacingPx: Float) {
  private val layoutsByRowId = HashMap<String, StaticLayout>()

  fun clear() = layoutsByRowId.clear()

  /** [paint] must already be configured for the comment text. */
  fun get(row: DiffRow, paint: Paint, width: Float): StaticLayout =
    layoutsByRowId.getOrPut(row.id) {
      val text = row.commentText.trim().ifEmpty { "Comment" }
      val end = surrogateSafeEnd(text, min(text.length, ELLIPSIZE_MAX_CHARS * COMMENT_MAX_LINES))
      StaticLayout.Builder.obtain(text, 0, end, TextPaint(paint), max(1, width.toInt()))
        .setIncludePad(false)
        .setLineSpacing(lineSpacingPx, 1f)
        .setMaxLines(COMMENT_MAX_LINES)
        .setEllipsize(TextUtils.TruncateAt.END)
        .build()
    }
}
