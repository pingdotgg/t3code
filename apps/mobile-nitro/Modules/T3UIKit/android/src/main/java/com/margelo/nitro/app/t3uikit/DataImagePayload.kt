package com.margelo.nitro.app.t3uikit

import android.net.Uri
import android.util.Base64

internal fun decodeDataImage(url: String): ByteArray? {
  val comma = url.indexOf(',')
  if (comma < 5) return null
  val meta = url.substring(5, comma)
  val payload = url.substring(comma + 1).substringBefore('#')
  if (meta.endsWith(";base64", ignoreCase = true)) {
    return Base64.decode(Uri.decode(payload), Base64.DEFAULT)
  }
  val encoded = payload.toByteArray(Charsets.UTF_8)
  val decoded = ByteArray(encoded.size)
  var read = 0
  var written = 0
  while (read < encoded.size) {
    if (encoded[read] == '%'.code.toByte()) {
      if (read + 2 >= encoded.size) return null
      val high = encoded[read + 1].toInt().toChar().digitToIntOrNull(16) ?: return null
      val low = encoded[read + 2].toInt().toChar().digitToIntOrNull(16) ?: return null
      decoded[written++] = ((high shl 4) or low).toByte()
      read += 3
    } else {
      decoded[written++] = encoded[read++]
    }
  }
  return decoded.copyOf(written)
}
