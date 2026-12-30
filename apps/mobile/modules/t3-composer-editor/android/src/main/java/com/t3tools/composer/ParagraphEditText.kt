package com.t3tools.composer

import android.content.Context
import android.graphics.Rect
import android.os.Build
import android.text.Editable
import android.text.GetChars
import android.text.Spanned
import android.text.TextDirectionHeuristic
import android.text.TextDirectionHeuristics
import android.text.TextUtils
import android.text.TextWatcher
import android.text.method.TransformationMethod
import android.view.View
import android.widget.EditText
import java.util.TreeMap
import org.json.JSONArray

open class ParagraphEditText(context: Context) : EditText(context) {
  private enum class Direction { LTR, RTL, BLOCK, BLOCK_END }

  private fun Direction?.isBlock() = this == Direction.BLOCK || this == Direction.BLOCK_END

  private var directions = TreeMap<Int, Direction>()
  private var heuristic: TextDirectionHeuristic? = null
  private var copiedChars: CharArray? = null
  private var copiedStart = 0

  override fun getTextDirectionHeuristic(): TextDirectionHeuristic =
    heuristic ?: platformDirection()

  private fun platformDirection(): TextDirectionHeuristic =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      super.getTextDirectionHeuristic()
    } else if (layoutDirection == View.LAYOUT_DIRECTION_RTL) {
      TextDirectionHeuristics.FIRSTSTRONG_RTL
    } else {
      TextDirectionHeuristics.FIRSTSTRONG_LTR
    }

  fun installParagraphLayout() {
    addTextChangedListener(object : TextWatcher {
      override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {
        // DynamicLayout measures before onTextChanged. Move unaffected paragraph starts ahead
        // of that pass and let the first letter in an empty paragraph choose its own direction.
        val paragraph = directions.floorKey(start) ?: return
        val end = start + count
        val beforeBlock = count == 0 && after > 1 && isBlockStart(start)
        if (!beforeBlock) updateEditedParagraph(s, paragraph, start, end, after)
        val following = directions.tailMap(start, beforeBlock)
        if (following.isEmpty()) return
        val shifted = TreeMap(following.tailMap(end, beforeBlock))
        following.clear()
        for ((offset, direction) in shifted) directions[offset + after - count] = direction
      }

      override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) = Unit

      override fun afterTextChanged(s: Editable) = Unit
    })
    transformationMethod = object : TransformationMethod {
      override fun getTransformation(source: CharSequence, view: View): CharSequence =
        if (source is Spanned) DisplayText(source) else source

      override fun onFocusChanged(
        view: View,
        source: CharSequence,
        focused: Boolean,
        direction: Int,
        previous: Rect?
      ) = Unit
    }
  }

  // Android splits on LF only. Preserve the Editable and its UTF-16 offsets for IMEs and copying.
  private inner class DisplayText(private val source: Spanned) : Spanned by source, GetChars {
    override fun get(index: Int): Char = when (val char = source[index]) {
      '\u2029' -> '\n'
      '\r' -> if (source.getOrNull(index + 1) == '\n') char else '\n'
      else -> char
    }

    override fun getChars(start: Int, end: Int, dest: CharArray, off: Int) {
      TextUtils.getChars(source, start, end, dest, off)
      for (i in start until end) {
        val index = off + i - start
        if (dest[index] == '\u2029' || dest[index] == '\r') dest[index] = get(i)
      }
      // MeasuredParagraph passes its scratch buffer to isRtl without the source offset.
      copiedChars = dest
      copiedStart = start - off
    }

    override fun toString(): String = TextUtils.substring(this, 0, length)
  }

  private fun isBlockStart(start: Int) =
    directions[start].isBlock() && directions.lowerEntry(start)?.value != Direction.BLOCK

  private fun updateEditedParagraph(
    draft: CharSequence,
    paragraph: Int,
    start: Int,
    end: Int,
    inserted: Int
  ) {
    val joined = directions[end]
    if (start == paragraph && inserted == 0 && joined != null) {
      directions[paragraph] = joined
      return
    }
    if (directions[paragraph].isBlock()) return
    val beforeNeutral = end == draft.length || !draft[end].isLetter()
    val mayChangeDirection = beforeNeutral || end > start || inserted > 1
    if (mayChangeDirection && (paragraph until start).none { draft[it].isLetter() }) {
      directions.remove(paragraph)
    }
  }

  // Layout visits pasted paragraphs in order. Keep the provisional result for neutral lines
  // that follow, then let the authoritative JS ranges replace it on the next echo.
  private inline fun directionAt(
    start: Int,
    resolve: (TextDirectionHeuristic) -> Boolean
  ): Boolean =
    directions.getOrPut(start) {
      var previous = directions.lowerEntry(start)
      if (previous?.value == Direction.BLOCK) return@getOrPut Direction.BLOCK
      while (previous != null &&
        previous.value.isBlock()
      ) {
        previous = directions.lowerEntry(previous.key)
      }
      val inherited = if (previous?.value == Direction.RTL) {
        TextDirectionHeuristics.FIRSTSTRONG_RTL
      } else {
        TextDirectionHeuristics.FIRSTSTRONG_LTR
      }
      if (resolve(inherited)) Direction.RTL else Direction.LTR
    } == Direction.RTL

  private fun blockDirection(block: String) = when (block) {
    "body" -> Direction.BLOCK
    "end" -> Direction.BLOCK_END
    else -> Direction.LTR
  }

  fun setParagraphDirections(ranges: JSONArray?) {
    val length = length()
    val next = TreeMap<Int, Direction>().apply {
      repeat(ranges?.length() ?: 0) { index ->
        val paragraph = ranges?.optJSONObject(index) ?: return@repeat
        val start = paragraph.optInt("start", -1)
        val end = paragraph.optInt("end", -1)
        if (start < 0 || end < start || end > length) return@repeat
        when (paragraph.optString("direction")) {
          "rtl" -> put(start, Direction.RTL)
          "ltr" -> put(start, blockDirection(paragraph.optString("block")))
        }
      }
    }
    if (next == directions && (heuristic == null) == next.isEmpty()) return
    directions = next
    heuristic = if (next.isEmpty()) {
      null
    } else {
      object : TextDirectionHeuristic {
        override fun isRtl(chars: CharSequence, start: Int, count: Int): Boolean =
          directionAt(start) { it.isRtl(chars, start, count) }

        override fun isRtl(chars: CharArray, start: Int, count: Int): Boolean {
          val offset = if (chars === copiedChars) copiedStart + start else start
          return directionAt(offset) { it.isRtl(chars, start, count) }
        }
      }
    }
    onRtlPropertiesChanged(layoutDirection)
  }
}
