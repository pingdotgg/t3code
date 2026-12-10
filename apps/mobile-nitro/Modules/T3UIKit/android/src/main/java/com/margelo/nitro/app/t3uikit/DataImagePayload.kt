package com.margelo.nitro.app.t3uikit

import android.net.Uri
import android.util.Base64

private val SVG_DATA_TAG_RE = Regex("""<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:[^<>"']|"[^"]*"|'[^']*')*>""")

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
    var depth = 0
    for (match in SVG_DATA_TAG_RE.findAll(markup)) {
      val tag = match.value
      if (tag.startsWith("<!") || tag.startsWith("<?")) continue
      if (tag.startsWith("</")) depth-- else if (!tag.endsWith("/>")) depth++
      if (depth == 0) {
        written = literalHashes.firstOrNull { it > match.range.last } ?: written
        break
      }
    }
  }
  return decoded.copyOf(written)
}
