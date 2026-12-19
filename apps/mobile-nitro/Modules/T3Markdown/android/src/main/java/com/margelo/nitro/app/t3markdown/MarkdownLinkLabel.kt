package com.margelo.nitro.app.t3markdown

import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ReplacementSpan

/** The visible label replaces source text only for layout; its destination remains in MarkdownLinkSpan. */
internal class MarkdownLinkLabel(val label: String, val source: String)

internal fun accessibleMarkdownLabelText(text: CharSequence): CharSequence {
  if (text !is Spanned || text.getSpans(0, text.length, MarkdownLinkLabel::class.java).isEmpty()) return text
  val result = SpannableStringBuilder(text)
  val labels = result.getSpans(0, result.length, MarkdownLinkLabel::class.java)
  for (label in labels.sortedByDescending { result.getSpanStart(it) }) {
    val start = result.getSpanStart(label)
    val end = result.getSpanEnd(label)
    val links = result.getSpans(start, end, MarkdownLinkSpan::class.java)
    result.removeSpan(label)
    for (icon in result.getSpans(start, end, ReplacementSpan::class.java)) result.removeSpan(icon)
    val spoken = if (label.label == label.source) label.label else "${label.label}, ${label.source}"
    result.replace(start, end, spoken)
    for (link in links) result.setSpan(link, start, start + spoken.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
  }
  return result
}
