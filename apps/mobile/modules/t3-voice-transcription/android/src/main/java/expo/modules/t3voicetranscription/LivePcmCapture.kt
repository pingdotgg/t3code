package expo.modules.t3voicetranscription

import java.io.File
import kotlin.math.abs
import kotlin.math.log10
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TimeMark
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

private val ZERO_READ_RETRY_DELAY = 10.milliseconds
private val ZERO_READ_STALL_TIMEOUT = 2500.milliseconds

internal interface PcmCaptureSource {
  val capacityBytes: Int
  val isActive: Boolean get() = true

  fun start()

  suspend fun read(buffer: ByteArray, blocking: Boolean): Int

  fun stop()

  fun release()
}

internal data class CaptureProgress(val bytes: Long = 0L, val finished: Boolean = false)

internal class LivePcmCapture(
  private val source: PcmCaptureSource,
  val file: File,
  private val clock: TimeSource = TimeSource.Monotonic
) {
  @Volatile private var worker: Job? = null
  private val completion = CompletableDeferred<Result<Unit>>()
  private val microphoneStopped = CompletableDeferred<Result<Unit>>()
  private val _progress = MutableStateFlow(CaptureProgress())
  val progress: StateFlow<CaptureProgress> = _progress

  @Volatile private var stopping = false

  @Volatile private var aborted = false
  private var sourceStopped = false
  private var sourceReleased = false

  @Volatile var bytes = 0L
    private set

  @Volatile var metering = -160.0
    private set
  val isFinished get() = completion.isCompleted
  val hasStarted get() = worker != null
  val isRecording get() = hasStarted && !microphoneStopped.isCompleted

  fun start(scope: CoroutineScope, seconds: Double, onFinished: (Throwable?) -> Unit) {
    check(worker == null && !sourceReleased) { "The microphone is not prepared." }
    worker = scope.launch {
      var result = runCatching {
        startSource()
        captureChunks(seconds)
        requireCompleteAudio(bytes > 0 && file.length() == bytes) {
          "The microphone did not finish its captured audio."
        }
      }
      result = finishSource(result)
      if (aborted && result.exceptionOrNull() !is CancellationException) {
        result = Result.failure(CancellationException("Capture was cancelled."))
      }
      val notified = microphoneStopped.complete(result)
      completion.complete(result)
      _progress.value = CaptureProgress(bytes, finished = true)
      if (notified && !aborted && result.exceptionOrNull() !is CancellationException) {
        onFinished(result.exceptionOrNull())
      }
    }.also { job ->
      job.invokeOnCompletion { error ->
        if (!completion.isCompleted) {
          val result =
            finishSource(Result.failure(error ?: CancellationException("Capture stopped.")))
          microphoneStopped.complete(result)
          completion.complete(result)
          _progress.value = CaptureProgress(bytes, finished = true)
        }
      }
    }
  }

  private suspend fun captureChunks(seconds: Double) {
    val buffer = ByteArray(3200)
    var drained = 0
    var stalledSince: TimeMark? = null
    file.outputStream().use { stream ->
      while (true) {
        currentCoroutineContext().ensureActive()
        val draining = stopping || bytes >= seconds * 32000
        val count = source.read(buffer, !draining)
        // A blocking AudioRecord.read interrupted by abort()/stop() returns 0; check cancellation first.
        currentCoroutineContext().ensureActive()
        if (aborted) throw CancellationException("Capture was cancelled.")
        requireCompleteAudio(count in 0..buffer.size && count % 2 == 0) {
          "The microphone returned incomplete audio."
        }
        if (count == 0) {
          if (draining || stopping) break
          // Android blocking AudioRecord.read() can return 0 transiently during route setup or
          // audio-focus/HAL hiccups; retry briefly while the AudioRecord remains active.
          val since = stalledSince ?: clock.markNow().also { stalledSince = it }
          requireCompleteAudio(source.isActive && since.elapsedNow() < ZERO_READ_STALL_TIMEOUT) {
            "The microphone stopped supplying audio."
          }
          delay(ZERO_READ_RETRY_DELAY)
          continue
        }
        stalledSince = null
        if (draining) {
          drained += count
          requireCompleteAudio(drained <= source.capacityBytes + buffer.size) {
            "The microphone audio queue did not drain."
          }
        }
        stream.write(buffer, 0, count)
        bytes += count
        _progress.value = CaptureProgress(bytes, finished = false)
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
      val outcome = finishSource(Result.success(Unit))
      val result: Result<Unit> = outcome.fold(
        onSuccess = {
          Result.failure(
            VoiceTranscriptionException(
              "incomplete-audio",
              "The microphone did not finish its captured audio."
            )
          )
        },
        onFailure = { Result.failure(it) }
      )
      microphoneStopped.complete(outcome)
      completion.complete(result)
      _progress.value = CaptureProgress(bytes, finished = true)
      outcome.getOrThrow()
      return
    }
    try {
      val result = withTimeout(2000) { microphoneStopped.await() }
      // Recognition already failed or was cancelled, and its error is the one to report.
      if (!aborted) result.getOrThrow()
    } catch (error: TimeoutCancellationException) {
      cancel()
      throw VoiceTranscriptionException("incomplete-audio", "The microphone did not stop.", error)
    }
  }

  suspend fun awaitFinished() = completion.await().getOrThrow()

  fun abort() {
    aborted = true
    stopping = true
    worker?.cancel()
    runCatching { stopSource() }
    if (worker == null) {
      val result = finishSource(Result.failure(CancellationException("Capture was cancelled.")))
      microphoneStopped.complete(result)
      completion.complete(result)
      _progress.value = CaptureProgress(bytes, finished = true)
    }
  }

  suspend fun cancel() = withContext(NonCancellable) {
    abort()
    worker?.join()
    finishSource(Result.success(Unit))
  }

  @Synchronized private fun startSource() {
    if (aborted || sourceStopped || sourceReleased) {
      throw CancellationException("Capture was cancelled.")
    }
    source.start()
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
