package com.margelo.nitro.app.t3reviewdiff

import android.graphics.Paint
import java.text.NumberFormat
import java.util.Locale

internal class FileHeaderCounts(
  val additions: String?,
  val additionsWidth: Float,
  val deletions: String?,
  val deletionsWidth: Float,
  val width: Float,
)

/** Header counts depend only on the row and header style, and draw every frame, so each row is measured once. */
internal class FileHeaderCountCache(private val gapPx: Float) {
  private val countsByRowId = HashMap<String, FileHeaderCounts>()
  private var format = NumberFormat.getIntegerInstance()

  fun clear() = countsByRowId.clear()

  /** An empty tag is a JS bundle that does not send one; it keeps the device locale. */
  fun setLocale(tag: String) {
    format = NumberFormat.getIntegerInstance(
      if (tag.isEmpty()) Locale.getDefault() else Locale.forLanguageTag(tag),
    )
    clear()
  }

  /** [paint] must already be configured for the header counts. */
  fun get(row: DiffRow, paint: Paint): FileHeaderCounts = countsByRowId.getOrPut(row.id) {
    val additions = if (row.additions > 0) "+${format.format(row.additions.toLong())}" else null
    val deletions = if (row.deletions > 0) "−${format.format(row.deletions.toLong())}" else null
    val additionsWidth = additions?.let(paint::measureText) ?: 0f
    val deletionsWidth = deletions?.let(paint::measureText) ?: 0f
    val gap = if (additions != null && deletions != null) gapPx else 0f
    FileHeaderCounts(
      additions,
      additionsWidth,
      deletions,
      deletionsWidth,
      additionsWidth + gap + deletionsWidth,
    )
  }
}
