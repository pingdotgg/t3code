package com.margelo.nitro.app.t3terminal

import java.util.ArrayDeque

private const val REPLAY_LIMIT = 512 * 1024
private const val REPLAY_CHUNK_SIZE = 16 * 1024
private const val MAX_UNFINISHED_SEQUENCE = 256

// The modes this view draws from: the cursor's visibility and the alternate screen. Input modes
// have no effect here, because the view sends no mouse reports or application cursor keys.
private val DRAWN_MODES = setOf("25", "47", "1047", "1049")
private val MODE_SEQUENCE = Regex("\u001b(?:c|\\[\\?([0-9;]*)([hl]))")
private val UNFINISHED_MODE_SEQUENCE = Regex("\u001b(?:\\[(?:\\?[0-9;]*)?)?")

internal class TerminalOutputBuffer {
  private val chunks = ArrayDeque<ByteArray>()
  private var firstOffset = 0
  private var tailSize = 0
  private var size = 0

  // Drawn modes set by discarded output, in the order they last changed, and its unfinished end.
  private val modes = LinkedHashMap<String, String>()
  private var unfinished = ""

  // How far into the first chunk they were read. Discarded bytes stay in it until it is dropped.
  private var recordedOffset = 0

  val data: ByteArray
    get() {
      recordDiscardedModes()
      // An unfinished sequence goes on in the retained bytes.
      val prefix =
        (modes.entries.joinToString("") { (mode, change) -> "\u001b[?$mode$change" } + unfinished)
          .toByteArray(Charsets.ISO_8859_1)
      val result = prefix.copyOf(prefix.size + size)
      var destination = prefix.size
      var start = firstOffset
      for (chunk in chunks) {
        val end = if (chunk === chunks.last) tailSize else chunk.size
        chunk.copyInto(result, destination, start, end)
        destination += end - start
        start = 0
      }
      return result
    }

  fun write(incoming: ByteArray, reset: Boolean) {
    if (reset || incoming.size >= REPLAY_LIMIT) clear()
    var start = maxOf(0, incoming.size - REPLAY_LIMIT)
    while (start < incoming.size && incoming[start].toInt() and 0xC0 == 0x80) start += 1
    while (start < incoming.size) {
      if (chunks.isEmpty() || tailSize == REPLAY_CHUNK_SIZE) {
        chunks.addLast(ByteArray(REPLAY_CHUNK_SIZE))
        tailSize = 0
      }
      val count = minOf(incoming.size - start, REPLAY_CHUNK_SIZE - tailSize)
      incoming.copyInto(chunks.last, tailSize, start, start + count)
      start += count
      tailSize += count
      size += count
    }
    discardPrefix(maxOf(0, size - REPLAY_LIMIT))
    while (size > 0 && chunks.first[firstOffset].toInt() and 0xC0 == 0x80) discardPrefix(1)
  }

  private fun discardPrefix(count: Int) {
    var remaining = count
    while (remaining > 0) {
      val end = if (chunks.size == 1) tailSize else chunks.first.size
      val discarded = minOf(remaining, end - firstOffset)
      firstOffset += discarded
      remaining -= discarded
      size -= discarded
      if (firstOffset == end) {
        recordDiscardedModes()
        chunks.removeFirst()
        firstOffset = 0
        recordedOffset = 0
        if (chunks.isEmpty()) tailSize = 0
      }
    }
  }

  private fun recordDiscardedModes() {
    if (recordedOffset == firstOffset) return
    val count = firstOffset - recordedOffset
    val text = unfinished + String(chunks.first, recordedOffset, count, Charsets.ISO_8859_1)
    recordedOffset = firstOffset
    for (match in MODE_SEQUENCE.findAll(text)) {
      if (match.value == "\u001bc") modes.clear()
      for (mode in match.groupValues[1].split(";")) {
        if (mode !in DRAWN_MODES) continue
        modes.remove(mode)
        modes[mode] = match.groupValues[2]
      }
    }
    val escape = text.lastIndexOf('\u001b')
    unfinished = if (escape < 0 || text.length - escape > MAX_UNFINISHED_SEQUENCE) "" else text.substring(escape)
    if (!UNFINISHED_MODE_SEQUENCE.matches(unfinished)) unfinished = ""
  }

  private fun clear() {
    modes.clear()
    unfinished = ""
    recordedOffset = 0
    chunks.clear()
    firstOffset = 0
    tailSize = 0
    size = 0
  }
}
