package com.t3tools.composer

import android.content.Context
import android.graphics.Rect
import android.os.Build
import android.text.GetChars
import android.text.Spanned
import android.text.TextDirectionHeuristic
import android.text.TextDirectionHeuristics
import android.text.TextUtils
import android.text.method.TransformationMethod
import android.view.View
import android.widget.EditText
import org.json.JSONArray

open class ParagraphEditText(context: Context) : EditText(context) {
  private var directions = emptyMap<Int, Boolean>()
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

  fun setParagraphDirections(ranges: JSONArray?) {
    val length = length()
    val next = buildMap {
      repeat(ranges?.length() ?: 0) { index ->
        val paragraph = ranges?.optJSONObject(index) ?: return@repeat
        val start = paragraph.optInt("start", -1)
        val end = paragraph.optInt("end", -1)
        if (start < 0 || end < start || end > length) return@repeat
        when (paragraph.optString("direction")) {
          "rtl" -> put(start, true)
          "ltr" -> put(start, false)
        }
      }
    }
    if (next == directions) return
    directions = next
    heuristic = if (next.isEmpty()) {
      null
    } else {
      object : TextDirectionHeuristic {
        override fun isRtl(chars: CharSequence, start: Int, count: Int): Boolean =
          directions[start] ?: platformDirection().isRtl(chars, start, count)

        override fun isRtl(chars: CharArray, start: Int, count: Int): Boolean {
          val offset = if (chars === copiedChars) copiedStart + start else start
          return directions[offset] ?: platformDirection().isRtl(chars, start, count)
        }
      }
    }
    onRtlPropertiesChanged(layoutDirection)
  }
}
