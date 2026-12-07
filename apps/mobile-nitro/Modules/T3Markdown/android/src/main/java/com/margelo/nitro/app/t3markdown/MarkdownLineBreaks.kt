package com.margelo.nitro.app.t3markdown

/** A paragraph or list item line as it is drawn: without its hard-break marker. */
internal class MarkdownLine(val text: String, val hardBreak: Boolean)

/**
 * CommonMark's hard break: two trailing spaces, or a backslash that no backslash before it
 * escapes (an odd run). Only a line its block `continues` after can break, so the last line of a
 * paragraph or list item keeps its backslash as text.
 */
internal fun markdownLine(line: String, continues: Boolean): MarkdownLine {
  val text = line.trim()
  if (!continues) return MarkdownLine(text, false)
  val backslashes = line.length - line.trimEnd('\\').length
  if (backslashes % 2 == 1) return MarkdownLine(text.dropLast(1), true)
  return MarkdownLine(text, line.endsWith("  "))
}
