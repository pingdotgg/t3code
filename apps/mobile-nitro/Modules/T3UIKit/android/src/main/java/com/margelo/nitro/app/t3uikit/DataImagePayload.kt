package com.margelo.nitro.app.t3uikit

import android.net.Uri
import android.util.Base64

internal fun decodeDataImage(url: String): ByteArray? {
  val comma = url.indexOf(',')
  if (comma < 5) return null
  val meta = url.substring(5, comma)
  val base64 = meta.endsWith(";base64", ignoreCase = true)
  val literalPercent = !base64 && meta.substringBefore(';').equals("image/svg+xml", ignoreCase = true)
  val raw = url.substring(comma + 1)
  val markupEnd = if (literalPercent) maxOf(raw.lastIndexOf('>'), raw.lowercase().lastIndexOf("%3e"), 0) else 0
  val fragment = raw.indexOf('#', markupEnd)
  val payload = if (fragment >= 0) raw.substring(0, fragment) else raw
  if (base64) {
    return Base64.decode(Uri.decode(payload), Base64.DEFAULT)
  }
  val encoded = payload.toByteArray(Charsets.UTF_8)
  val decoded = ByteArray(encoded.size)
  var read = 0
  var written = 0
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
      decoded[written++] = encoded[read++]
    }
  }
  return decoded.copyOf(written)
}
