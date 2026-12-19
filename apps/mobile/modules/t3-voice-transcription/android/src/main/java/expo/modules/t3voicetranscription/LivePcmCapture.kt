package expo.modules.t3voicetranscription

import java.io.File
import kotlin.math.abs
import kotlin.math.log10
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

internal interface PcmCaptureSource {
  val capacityBytes: Int

  fun start()

  suspend fun read(buffer: ByteArray, blocking: Boolean): Int

  fun stop()

  fun release()
}

internal class LivePcmCapture(
  private val source: PcmCaptureSource,
  val file: File,
  private val output: PcmOutput,
  private val clock: TimeSource = TimeSource.Monotonic
) {
  @Volatile private var worker: Job? = null
  private val completion = CompletableDeferred<Result<Unit>>()
  private val microphoneStopped = CompletableDeferred<Result<Unit>>()

  @Volatile private var stopping = false
  private var sourceStopped = false
  private var sourceReleased = false

  @Volatile var bytes = 0L
    private set

  @Volatile private var sent = 0L
  val unsentBytes get() = bytes - sent

  @Volatile var metering = -160.0
    private set
  val isFinished get() = completion.isCompleted

  @Volatile var inputExhausted = false
    private set
  val hasStarted get() = worker != null
  val isRecording get() = hasStarted && !microphoneStopped.isCompleted

  fun start(scope: CoroutineScope, seconds: Double, onFinished: (Throwable?) -> Unit) {
    check(worker == null && !sourceReleased) { "The microphone is not prepared." }
    worker = scope.launch {
      var result = runCatching {
        source.start()
        writeCapture(seconds, onFinished)
        requireCompleteAudio(bytes > 0 && file.length() == bytes) {
          "The microphone did not finish its captured audio."
        }
      }
      result = finishSource(result)
      inputExhausted = result.isSuccess
      result = runCatching { output.finish() }.fold(
        onSuccess = { result },
        onFailure = { failure -> mergeFailure(result, failure) }
      )
      if (microphoneStopped.complete(result)) onFinished(result.exceptionOrNull())
      completion.complete(result)
    }.also { job ->
      job.invokeOnCompletion { error ->
        if (!completion.isCompleted) {
          val result =
            finishSource(Result.failure(error ?: CancellationException("Capture stopped.")))
          completion.complete(result)
          microphoneStopped.complete(result)
          runCatching { output.finish() }
        }
      }
    }
  }

  private suspend fun writeCapture(
    seconds: Double,
    onFinished: (Throwable?) -> Unit
  ) = coroutineScope {
    val started = clock.markNow()
    // Unbounded because on-device speech can run slower than real time. The backlog (about 1.9 MB
    // per minute of waiting audio) is transcribed after capture ends.
    val chunks = Channel<ByteArray>(Channel.UNLIMITED)
    val sender = launch {
      var lastSend = 0L
      for (chunk in chunks) {
        val chunkMs = (chunk.size * 1000L + 31999) / 32000
        // Due when the chunk's audio would have finished playing live, measured from the start of
        // capture so write time and timer overshoot can't accumulate. After a slow write, catch up
        // at no more than 4/3 real time.
        val due = maxOf((sent + chunk.size) * 1000L / 32000, lastSend + chunkMs * 3 / 4)
        delay((due - started.elapsedNow().inWholeMilliseconds).coerceAtLeast(0))
        lastSend = started.elapsedNow().inWholeMilliseconds
        output.write(chunk, chunk.size)
        sent += chunk.size
      }
    }
    val result = finishSource(runCatching { captureChunks(seconds, chunks) })
    microphoneStopped.complete(result)
    if (result.exceptionOrNull() !is CancellationException) onFinished(result.exceptionOrNull())
    chunks.close()
    result.getOrThrow()
    sender.join()
    requireCompleteAudio(sent == bytes) { "Speech recognition did not receive all captured audio." }
  }

  private suspend fun captureChunks(seconds: Double, chunks: Channel<ByteArray>) {
    val buffer = ByteArray(3200)
    var drained = 0
    file.outputStream().use { stream ->
      while (true) {
        currentCoroutineContext().ensureActive()
        val draining = stopping || bytes >= seconds * 32000
        val count = source.read(buffer, !draining)
        requireCompleteAudio(count in 0..buffer.size && count % 2 == 0) {
          "The microphone returned incomplete audio."
        }
        if (count == 0) {
          requireCompleteAudio(draining) { "The microphone stopped supplying audio." }
          break
        }
        if (draining) {
          drained += count
          requireCompleteAudio(drained <= source.capacityBytes + buffer.size) {
            "The microphone audio queue did not drain."
          }
        }
        stream.write(buffer, 0, count)
        // Keep draining the microphone while inference starts or applies backpressure.
        if (!chunks.trySend(buffer.copyOf(count)).isSuccess) {
          throw VoiceTranscriptionException(
            "audio-overflow",
            "Speech recognition fell behind capture."
          )
        }
        bytes += count
        var peak = 0
        for (i in 0 until count step 2) {
          val sample = ((buffer[i].toInt() and 255) or (buffer[i + 1].toInt() shl 8)).toShort()
          peak = maxOf(peak, abs(sample.toInt()))
        }
        metering = if (peak == 0) -160.0 else 20 * log10(peak / 32768.0)
      }
    }
  }

  suspend fun stop() {
    stopping = true
    if (worker == null) {
      finishSource(Result.success(Unit)).getOrThrow()
      output.finish()
      return
    }
    try {
      withTimeout(2000) { microphoneStopped.await().getOrThrow() }
    } catch (error: TimeoutCancellationException) {
      cancel()
      throw VoiceTranscriptionException("incomplete-audio", "The microphone did not stop.", error)
    }
  }

  suspend fun awaitFinished() = completion.await().getOrThrow()

  suspend fun awaitMicrophoneStopped() {
    microphoneStopped.await()
  }

  fun abort() {
    stopping = true
    worker?.cancel()
    runCatching { stopSource() }
    runCatching { output.finish() }
    if (worker == null) {
      val result = finishSource(Result.failure(CancellationException("Capture was cancelled.")))
      completion.complete(result)
      microphoneStopped.complete(result)
    }
  }

  suspend fun cancel() = withContext(NonCancellable) {
    abort()
    worker?.join()
    finishSource(Result.success(Unit))
  }

  @Synchronized private fun stopSource() {
    if (sourceStopped) return
    sourceStopped = true
    source.stop()
  }

  @Synchronized private fun finishSource(result: Result<Unit>): Result<Unit> {
    if (sourceReleased) return result
    sourceReleased = true
    var outcome = runCatching { stopSource() }.fold(
      onSuccess = { result },
      onFailure = { mergeFailure(result, it) }
    )
    outcome = runCatching { source.release() }.fold(
      onSuccess = { outcome },
      onFailure = { mergeFailure(outcome, it) }
    )
    return outcome
  }
}

private fun mergeFailure(result: Result<Unit>, failure: Throwable): Result<Unit> {
  val original = result.exceptionOrNull() ?: return Result.failure(failure)
  if (original !== failure) original.addSuppressed(failure)
  return result
}
