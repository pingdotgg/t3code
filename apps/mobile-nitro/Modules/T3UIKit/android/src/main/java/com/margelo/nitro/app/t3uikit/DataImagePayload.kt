package com.margelo.nitro.app.t3uikit

import android.net.Uri
import android.util.Base64

private fun svgDocumentEnd(markup: String): Int? {
  var cursor = 0
  var depth = 0
  while (cursor < markup.length) {
    val start = markup.indexOf('<', cursor)
    if (start < 0) return null
    val terminator = when {
      markup.startsWith("<!--", start) -> "-->"
      markup.startsWith("<![CDATA[", start) -> "]]>"
      markup.startsWith("<?", start) -> "?>"
      else -> null
    }
    if (terminator != null) {
      val end = markup.indexOf(terminator, start + 2)
      if (end < 0) return null
      cursor = end + terminator.length
      continue
    }
    val declaration = markup.getOrNull(start + 1) == '!'
    var end = start + 1
    var quote: Char? = null
    var brackets = 0
    while (end < markup.length) {
      val char = markup[end]
      if (quote != null) {
        if (char == quote) quote = null
      } else if (char == '"' || char == '\'') quote = char
      else if (declaration && markup.startsWith("<!--", end)) {
        val close = markup.indexOf("-->", end + 4)
        if (close < 0) return null
        end = close + 3
        continue
      } else if (declaration && markup.startsWith("<?", end)) {
        val close = markup.indexOf("?>", end + 2)
        if (close < 0) return null
        end = close + 2
        continue
      } else if (declaration && char == '[') brackets++
      else if (declaration && char == ']') brackets--
      else if (char == '>' && brackets == 0) break
      else if (char == '<' && brackets == 0) return null
      end++
    }
    if (end == markup.length) return null
    cursor = end + 1
    if (declaration) continue
    if (markup.getOrNull(start + 1) == '/') depth--
    else if (markup.getOrNull(end - 1) != '/') depth++
    if (depth < 0) return null
    if (depth == 0) {
      while (cursor < markup.length) {
        while (cursor < markup.length && markup[cursor] in " \t\r\n") cursor++
        val close = when {
          markup.startsWith("<!--", cursor) -> "-->"
          markup.startsWith("<?", cursor) -> "?>"
          else -> return cursor
        }
        val end = markup.indexOf(close, cursor + 2)
        if (end < 0) return null
        cursor = end + close.length
      }
      return cursor
    }
  }
  return null
}

internal fun decodeDataImage(url: String): ByteArray? {
  val comma = url.indexOf(',')
  if (comma < 5) return null
  val meta = url.substring(5, comma)
  val base64 = meta.split(';').any { it.equals("base64", ignoreCase = true) }
  val literalPercent = !base64 && meta.substringBefore(';').equals("image/svg+xml", ignoreCase = true)
  val raw = url.substring(comma + 1)
  val payload = if (literalPercent) raw else raw.substringBefore('#')
  if (base64) {
    return Base64.decode(Uri.decode(payload).replace('-', '+').replace('_', '/'), Base64.DEFAULT)
  }
  val encoded = payload.toByteArray(Charsets.UTF_8)
  val decoded = ByteArray(encoded.size)
  var read = 0
  var written = 0
  val literalHashes = if (literalPercent) ArrayList<Int>() else null
  while (read < encoded.size) {
    if (encoded[read] == '%'.code.toByte()) {
      val high = encoded.getOrNull(read + 1)?.toInt()?.toChar()?.digitToIntOrNull(16)
      val low = encoded.getOrNull(read + 2)?.toInt()?.toChar()?.digitToIntOrNull(16)
      if (high == null || low == null) {
        if (!literalPercent) return null
        decoded[written++] = encoded[read++]
      } else {
        decoded[written++] = ((high shl 4) or low).toByte()
        read += 3
      }
    } else {
      if (encoded[read] == '#'.code.toByte()) literalHashes?.add(written)
      decoded[written++] = encoded[read++]
    }
  }
  if (!literalHashes.isNullOrEmpty()) {
    // Byte-aligned text locates raw URI hashes after the XML root, excluding quoted markup and comments.
    val markup = String(decoded, 0, written, Charsets.ISO_8859_1)
    val rootEnd = svgDocumentEnd(markup)
    if (rootEnd != null) written = literalHashes.firstOrNull { it >= rootEnd } ?: written
  }
  return decoded.copyOf(written)
}
