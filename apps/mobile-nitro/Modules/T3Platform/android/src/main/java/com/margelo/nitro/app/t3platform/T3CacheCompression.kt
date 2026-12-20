package com.margelo.nitro.app.t3platform

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.zip.Deflater
import java.util.zip.Inflater

/** Framed raw-deflate compression for client cache files (`T3C` + `0x01`). */
internal object T3CacheCompression {
  private val HEADER = byteArrayOf(0x54, 0x33, 0x43, 0x01)
  private const val MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024

  fun compressUtf8(text: String): ByteArray {
    val input = text.toByteArray(Charsets.UTF_8)
    require(input.size <= MAX_DECOMPRESSED_BYTES) { "Cache payload is too large." }
    val deflater = Deflater(Deflater.BEST_SPEED, true)
    try {
      deflater.setInput(input)
      deflater.finish()
      val out = ByteArrayOutputStream(HEADER.size + (input.size / 3).coerceAtLeast(64))
      out.write(HEADER)
      val buffer = ByteArray(16 * 1024)
      while (!deflater.finished()) {
        val count = deflater.deflate(buffer)
        if (count > 0) out.write(buffer, 0, count)
      }
      return out.toByteArray()
    } finally {
      deflater.end()
    }
  }

  fun decompressUtf8(data: ByteArray): String {
    require(data.size >= HEADER.size && data.copyOf(HEADER.size).contentEquals(HEADER)) {
      "Invalid compressed cache header."
    }
    val inflater = Inflater(true)
    try {
      inflater.setInput(data, HEADER.size, data.size - HEADER.size)
      val bytes = inflate(inflater, data.size)
      val decoder = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
      return decoder.decode(ByteBuffer.wrap(bytes)).toString()
    } finally {
      inflater.end()
    }
  }

  private fun inflate(inflater: Inflater, size: Int): ByteArray {
    val out = ByteArrayOutputStream(size.coerceAtMost(MAX_DECOMPRESSED_BYTES / 3) * 3)
    val buffer = ByteArray(16 * 1024)
    while (!inflater.finished()) {
      val count = inflater.inflate(buffer)
      require(count > 0 || inflater.finished()) { "Truncated compressed cache payload." }
      require(out.size() + count <= MAX_DECOMPRESSED_BYTES) {
        "Compressed cache payload exceeds maximum decompressed size."
      }
      out.write(buffer, 0, count)
    }
    require(inflater.remaining == 0) { "Trailing compressed cache data." }
    return out.toByteArray()
  }
}
