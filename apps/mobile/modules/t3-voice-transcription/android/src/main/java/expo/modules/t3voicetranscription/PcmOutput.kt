package expo.modules.t3voicetranscription

import com.google.mlkit.genai.speechrecognition.SpeechRecognizerResponse
import java.io.File
import java.io.InputStream
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.time.TimeSource
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.FlowCollector
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

internal interface PcmOutput : AutoCloseable {
  suspend fun write(buffer: ByteArray, count: Int)

  fun finish()

  fun verifyConsumed()
}

private suspend fun replayPcm(file: File, output: PcmOutput) {
  val expected = file.length()
  var sent = 0L
  file.inputStream().use { input ->
    val buffer = ByteArray(3200)
    while (true) {
      val count = input.read(buffer)
      if (count == -1) break
      requireCompleteAudio(count > 0 && count % 2 == 0) {
        "Recorded PCM contains an incomplete audio frame."
      }
      // STREAMING requires real-time delivery, including the final short buffer.
      delay((count * 1000L + 31999) / 32000)
      output.write(buffer, count)
      sent += count
    }
  }
  requireCompleteAudio(sent == expected && file.length() == expected) {
    "The recording changed while speech recognition was reading it. No transcript was added."
  }
}

private suspend fun streamLivePcm(
  capture: LivePcmCapture,
  output: PcmOutput,
  clock: TimeSource
) {
  var snapshot = capture.progress.first { it.bytes > 0 || it.finished }
  if (snapshot.finished) capture.awaitFinished()
  val started = clock.markNow()
  val buffer = ByteArray(3200)
  var sent = 0L
  var deadline = 0L
  capture.file.inputStream().use { input ->
    while (true) {
      while (sent < snapshot.bytes) {
        currentCoroutineContext().ensureActive()
        val toRead = minOf(buffer.size.toLong(), snapshot.bytes - sent).toInt()
        val count = readExact(input, buffer, toRead)
        requireCompleteAudio(count == toRead && count % 2 == 0) {
          "Recorded PCM contains an incomplete audio frame."
        }
        deadline = maxOf(
          deadline + (count * 1000L + 31999) / 32000,
          started.elapsedNow().inWholeMilliseconds
        )
        delay((deadline - started.elapsedNow().inWholeMilliseconds).coerceAtLeast(0))
        output.write(buffer, count)
        deadline = started.elapsedNow().inWholeMilliseconds
        sent += count
      }
      if (snapshot.finished) break
      snapshot = capture.progress.first { it.bytes > sent || it.finished }
      if (snapshot.finished) capture.awaitFinished()
    }
  }
  capture.awaitFinished()
  requireCompleteAudio(sent == capture.bytes && capture.file.length() == sent) {
    "Speech recognition did not receive all captured audio."
  }
}

private fun readExact(input: InputStream, buffer: ByteArray, length: Int): Int {
  var total = 0
  while (total < length) {
    val read = input.read(buffer, total, length - total)
    if (read <= 0) break
    total += read
  }
  return total
}

internal fun pacedRecordedResponses(
  file: File,
  output: PcmOutput,
  responses: () -> Flow<SpeechRecognizerResponse>
): Flow<SpeechRecognizerResponse> = flow {
  coroutineScope {
    val exhausted = AtomicBoolean()
    val sender = async {
      replayPcm(file, output)
      exhausted.set(true)
      output.finish()
    }
    try {
      withTimeout(file.length() / 32 + 30000) {
        responses().collect { emit(it) }
        requireCompleteAudio(exhausted.get()) {
          "Speech recognition ended before receiving the complete recording. " +
            "No transcript was added. Retry dictation."
        }
        sender.await()
        output.verifyConsumed()
      }
    } catch (e: TimeoutCancellationException) {
      throw VoiceTranscriptionException(
        "incomplete-audio",
        "Speech recognition did not finish the complete recording. No transcript was added. Retry dictation.",
        e
      )
    } finally {
      sender.cancel()
      try {
        withContext(NonCancellable) { sender.join() }
      } finally {
        output.finish()
      }
    }
  }
}

internal fun livePcmResponses(
  capture: LivePcmCapture,
  output: PcmOutput,
  clock: TimeSource = TimeSource.Monotonic,
  responses: () -> Flow<SpeechRecognizerResponse>
): Flow<SpeechRecognizerResponse> = flow {
  emitLivePcmResponses(capture, output, clock, responses)
}

private suspend fun FlowCollector<SpeechRecognizerResponse>.emitLivePcmResponses(
  capture: LivePcmCapture,
  output: PcmOutput,
  clock: TimeSource,
  responses: () -> Flow<SpeechRecognizerResponse>
) = coroutineScope {
  val exhausted = AtomicBoolean()
  val sender = async {
    streamLivePcm(capture, output, clock)
    exhausted.set(true)
    output.finish()
  }
  try {
    coroutineScope {
      // Recordings have no length limit, and the basic-mode fallback replays one in real time after
      // the microphone stops, so only the time after all audio is sent is bounded.
      val watchdog = launch {
        sender.join()
        delay(30000)
        throw VoiceTranscriptionException(
          "incomplete-audio",
          "Speech recognition did not finish the complete recording. No transcript was added. Retry dictation."
        )
      }
      responses().collect { emit(it) }
      requireCompleteAudio(exhausted.get()) {
        "Speech recognition ended before receiving the complete recording."
      }
      sender.await()
      output.verifyConsumed()
      watchdog.cancel()
    }
  } finally {
    sender.cancel()
    try {
      withContext(NonCancellable) { sender.join() }
    } finally {
      output.finish()
    }
  }
}

internal inline fun requireCompleteAudio(condition: Boolean, message: () -> String) {
  if (!condition) throw VoiceTranscriptionException("incomplete-audio", message())
}
