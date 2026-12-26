package com.t3tools.media

import android.graphics.Bitmap
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Semaphore

private const val BLOCK_BYTES = 256 * 1024
private const val MAX_BLOCKS = 16
private const val DOWNLOAD_TIMEOUT_MS = 20_000L
private const val STALL_TIMEOUT_MS = 10_000

// A chat can show many videos at once, and phones have few decoders.
private val extractions = Semaphore(2)

/**
 * Downloads only the parts of a video that the decoder reads. Given the URL instead,
 * MediaMetadataRetriever streams ahead, and a fast network delivers most of the file for one frame.
 */
private class RangedVideo(private val url: URL) : MediaDataSource() {
  private val deadline = SystemClock.elapsedRealtime() + DOWNLOAD_TIMEOUT_MS
  private val blocks = object : LinkedHashMap<Long, ByteArray>(MAX_BLOCKS, 0.75f, true) {
    override fun removeEldestEntry(eldest: Map.Entry<Long, ByteArray>) = size > MAX_BLOCKS
  }
  private var length = 0L

  init {
    block(0)
  }

  override fun getSize() = length

  @Synchronized
  override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
    if (size == 0 || position >= length) return if (size == 0) 0 else -1
    val bytes = block(position / BLOCK_BYTES)
    val start = (position % BLOCK_BYTES).toInt()
    val count = minOf(size, bytes.size - start)
    bytes.copyInto(buffer, offset, start, start + count)
    return count
  }

  override fun close() = Unit

  private fun block(index: Long) = blocks[index] ?: download(index).also { blocks[index] = it }

  private fun remainingMs(): Int {
    val remaining = deadline - SystemClock.elapsedRealtime()
    check(remaining > 0) { "The video took too long to download." }
    return remaining.toInt()
  }

  private fun download(index: Long): ByteArray {
    val from = index * BLOCK_BYTES
    val connection = url.openConnection() as HttpURLConnection
    // The deadline is only checked between reads, so a stalled one must end by itself.
    connection.connectTimeout = minOf(remainingMs(), STALL_TIMEOUT_MS)
    connection.readTimeout = minOf(remainingMs(), STALL_TIMEOUT_MS)
    connection.setRequestProperty("Range", "bytes=$from-${from + BLOCK_BYTES - 1}")
    connection.setRequestProperty("Accept-Encoding", "identity")
    var complete = false
    try {
      // Without ranges the response is the whole video, which one frame is not worth.
      check(connection.responseCode == HttpURLConnection.HTTP_PARTIAL) {
        "The server did not send part of the video: HTTP ${connection.responseCode}."
      }
      val range = connection.getHeaderField("Content-Range").orEmpty()
      length = checkNotNull(range.substringAfterLast('/').toLongOrNull()) { "Unknown video size." }
      val bytes = ByteArray(minOf(BLOCK_BYTES.toLong(), length - from).toInt())
      connection.inputStream.use { input ->
        var filled = 0
        while (filled < bytes.size) {
          remainingMs()
          val count = input.read(bytes, filled, bytes.size - filled)
          check(count >= 0) { "The video download was cut short." }
          filled += count
        }
        complete = input.read() < 0
      }
      return bytes
    } finally {
      // A connection read to its end is reused for the next block.
      if (!complete) connection.disconnect()
    }
  }
}

/** The first frame as JPEG bytes. Takes an HTTP(S) or `file://` URL; throws when there is none. */
fun videoPosterJpeg(url: String, maxEdge: Int): ByteArray {
  extractions.acquire()
  try {
    return firstFrameJpeg(url, maxEdge)
  } finally {
    extractions.release()
  }
}

private fun MediaMetadataRetriever.pixels(key: Int) =
  extractMetadata(key)?.toIntOrNull() ?: 0

private fun firstFrameJpeg(url: String, maxEdge: Int): ByteArray {
  val retriever = MediaMetadataRetriever()
  try {
    if (url.startsWith("file://")) {
      retriever.setDataSource(Uri.parse(url).path)
    } else {
      retriever.setDataSource(RangedVideo(URL(url)))
    }
    // Android enlarges a small frame up to the limits, so there the limit is the video's own size.
    val ownEdge = maxOf(
      retriever.pixels(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH),
      retriever.pixels(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT),
    )
    val edge = if (ownEdge > 0) minOf(ownEdge, maxEdge) else maxEdge
    // A scaled decode keeps a 4K frame from costing tens of MB per poster.
    val frame = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
      val closest = MediaMetadataRetriever.OPTION_CLOSEST_SYNC
      retriever.getScaledFrameAtTime(0, closest, edge, edge)
    } else {
      retriever.getFrameAtTime(0)
    }
    checkNotNull(frame) { "The video has no frame to show." }
    val scale = minOf(1.0, maxEdge.toDouble() / maxOf(frame.width, frame.height))
    val poster = if (scale < 1.0) {
      Bitmap.createScaledBitmap(
        frame,
        maxOf(1, (frame.width * scale).toInt()),
        maxOf(1, (frame.height * scale).toInt()),
        true,
      )
    } else {
      frame
    }
    try {
      return ByteArrayOutputStream()
        .also { poster.compress(Bitmap.CompressFormat.JPEG, 80, it) }
        .toByteArray()
    } finally {
      if (poster !== frame) poster.recycle()
      frame.recycle()
    }
  } finally {
    retriever.release()
  }
}
