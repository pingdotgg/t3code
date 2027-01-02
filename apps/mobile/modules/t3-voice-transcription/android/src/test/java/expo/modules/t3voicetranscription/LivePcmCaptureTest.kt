package expo.modules.t3voicetranscription

import com.google.mlkit.genai.common.GenAiException
import com.google.mlkit.genai.speechrecognition.SpeechRecognizerOptions
import com.google.mlkit.genai.speechrecognition.SpeechRecognizerResponse
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LivePcmCaptureTest {
  private class Source : PcmCaptureSource {
    override val capacityBytes = 32000
    override var isActive = true
    val chunks = Channel<ByteArray>(Channel.UNLIMITED)
    val reading = Channel<Unit>(Channel.UNLIMITED)
    var released = false

    override fun start() = Unit

    override suspend fun read(buffer: ByteArray, blocking: Boolean): Int {
      reading.send(Unit)
      val chunk = if (blocking) chunks.receive() else chunks.tryReceive().getOrNull() ?: return 0
      chunk.copyInto(buffer)
      return chunk.size
    }

    override fun stop() = Unit

    override fun release() {
      released = true
    }
  }

  private class Output(private val gate: CompletableDeferred<Unit>? = null) : PcmOutput {
    val bytes = ByteArrayOutputStream()
    val first = CompletableDeferred<Unit>()
    val writing = CompletableDeferred<Unit>()
    val ended = CompletableDeferred<Unit>()
    var unread = false

    override suspend fun write(buffer: ByteArray, count: Int) {
      writing.complete(Unit)
      gate?.await()
      bytes.write(buffer, 0, count)
      first.complete(Unit)
    }

    override fun finish() {
      ended.complete(Unit)
    }

    override fun verifyConsumed() = requireCompleteAudio(!unread) { "Unread captured audio." }

    override fun close() = Unit
  }

  @Test fun transcribesDuringCaptureAndDrainsTheShortTailAfterStop() = runTest {
    val source = Source()
    val output = Output()
    val file = File.createTempFile("live-capture-test-", ".pcm")
    val first = ByteArray(3200) { (it % 251).toByte() }
    val tail = byteArrayOf(1, 2, 3, 4, 5, 6)
    val capture = LivePcmCapture(source, file)
    try {
      capture.start(this, 300.0) {}
      val transcript = async {
        collectGoogleVoiceTranscript(
          livePcmResponses(capture, output, testScheduler.timeSource) {
            flow {
              output.ended.await()
              emit(
                SpeechRecognizerResponse.FinalTextResponse("Opening. Repeat. Repeat.", emptyList())
              )
              emit(SpeechRecognizerResponse.FinalTextResponse(" 中間。", emptyList()))
              emit(SpeechRecognizerResponse.PartialTextResponse(" An unfinished ending"))
              emit(SpeechRecognizerResponse.PartialTextResponse(" End."))
              emit(SpeechRecognizerResponse.CompletedResponse)
            }
          }
        )
      }
      source.chunks.send(first)
      output.first.await()
      assertTrue(capture.isRecording)
      assertFalse(output.ended.isCompleted)
      assertArrayEquals(first, output.bytes.toByteArray())
      source.reading.receive()
      source.reading.receive()

      val stopped = async(start = CoroutineStart.UNDISPATCHED) { capture.stop() }
      source.chunks.send(tail)
      stopped.await()
      assertTrue(source.released)
      assertFalse(capture.isRecording)
      assertEquals("Opening. Repeat. Repeat. 中間。 End.", transcript.await())
      assertArrayEquals(first + tail, output.bytes.toByteArray())
      assertArrayEquals(first + tail, file.readBytes())
    } finally {
      capture.cancel()
      file.delete()
    }
  }

  @Test fun rejectsIncompleteRecognitionAndUnreadCapturedAudio() = runTest {
    for (failure in listOf("early", "unread", "timeout")) {
      val early = failure == "early"
      val source = Source()
      val output = Output().apply { unread = failure == "unread" }
      val file = File.createTempFile("live-capture-test-", ".pcm")
      val capture = LivePcmCapture(source, file)
      try {
        capture.start(this, if (early) 300.0 else 0.1) {}
        source.chunks.send(ByteArray(3200))
        val result = runCatching {
          collectGoogleVoiceTranscript(
            livePcmResponses(capture, output, testScheduler.timeSource) {
              flow {
                if (!early) output.ended.await()
                if (failure == "timeout") awaitCancellation()
                emit(SpeechRecognizerResponse.FinalTextResponse("Incomplete.", emptyList()))
                emit(SpeechRecognizerResponse.CompletedResponse)
              }
            }
          )
        }
        assertEquals(
          "incomplete-audio",
          (result.exceptionOrNull() as VoiceTranscriptionException).code
        )
        if (!early) assertTrue(source.released)
      } finally {
        capture.cancel()
        file.delete()
      }
    }
  }

  @Test fun durationLimitDrainsQueuedPcmBeforeReleasingTheMicrophone() = runTest {
    val source = Source()
    val output = Output()
    val file = File.createTempFile("live-capture-test-", ".pcm")
    val expected = ByteArray(6400) { (it % 251).toByte() } + byteArrayOf(42, 0)
    val capture = LivePcmCapture(source, file)
    val stopped = CompletableDeferred<Unit>()
    try {
      source.chunks.send(expected.copyOfRange(0, 3200))
      source.chunks.send(expected.copyOfRange(3200, 6400))
      source.chunks.send(expected.copyOfRange(6400, expected.size))
      capture.start(this, 0.1) { stopped.complete(Unit) }
      stopped.await()
      assertTrue(source.released)
      assertEquals(expected.size.toLong(), file.length())
      capture.awaitFinished()
      val text = collectGoogleVoiceTranscript(
        livePcmResponses(capture, output, testScheduler.timeSource) {
          flow {
            output.ended.await()
            emit(SpeechRecognizerResponse.FinalTextResponse("Complete.", emptyList()))
            emit(SpeechRecognizerResponse.CompletedResponse)
          }
        }
      )
      assertEquals("Complete.", text)
      assertArrayEquals(expected, output.bytes.toByteArray())
    } finally {
      capture.cancel()
      file.delete()
    }
  }

  @Test fun toleratesTransientZeroReadsAndFailsOnSustainedOrInactiveStall() = runTest {
    val source = Source()
    val output = Output()
    val file = File.createTempFile("live-capture-zero-", ".pcm")
    val first = ByteArray(3200) { (it % 251).toByte() }
    val capture = LivePcmCapture(source, file, testScheduler.timeSource)
    try {
      source.chunks.send(ByteArray(0))
      source.chunks.send(ByteArray(0))
      source.chunks.send(first)
      capture.start(this, 300.0) {}
      val transcript = async {
        collectGoogleVoiceTranscript(
          livePcmResponses(capture, output, testScheduler.timeSource) {
            flow {
              output.ended.await()
              emit(SpeechRecognizerResponse.FinalTextResponse("Recovered.", emptyList()))
              emit(SpeechRecognizerResponse.CompletedResponse)
            }
          }
        )
      }
      output.first.await()
      assertTrue(capture.isRecording)
      assertArrayEquals(first, output.bytes.toByteArray())
      // Wait for capture to enter the next read, advance virtual time past the 2.5s stall window,
      // then verify a later zero-byte read does not inherit the earlier stall start time.
      repeat(4) { source.reading.receive() }
      delay(2600)
      val second = ByteArray(1600) { (it % 199).toByte() }
      source.chunks.send(ByteArray(0))
      source.chunks.send(second)
      repeat(2) { source.reading.receive() }
      assertTrue(capture.isRecording)
      val tail = byteArrayOf(1, 2, 3, 4)
      val stopped = async(start = CoroutineStart.UNDISPATCHED) { capture.stop() }
      source.chunks.send(tail)
      stopped.await()
      capture.awaitFinished()
      assertEquals("Recovered.", transcript.await())
      assertArrayEquals(first + second + tail, output.bytes.toByteArray())
      assertArrayEquals(first + second + tail, file.readBytes())
    } finally {
      capture.cancel()
      file.delete()
    }

    val stalledSource = object : PcmCaptureSource {
      override val capacityBytes = 32000
      override fun start() = Unit
      override suspend fun read(buffer: ByteArray, blocking: Boolean) = 0
      override fun stop() = Unit
      override fun release() = Unit
    }
    val stalledFile = File.createTempFile("live-capture-stall-", ".pcm")
    val stalledCapture = LivePcmCapture(stalledSource, stalledFile, testScheduler.timeSource)
    try {
      val stallStart = testScheduler.timeSource.markNow()
      stalledCapture.start(this, 300.0) {}
      val failure = runCatching { stalledCapture.awaitFinished() }.exceptionOrNull()
      assertEquals("incomplete-audio", (failure as VoiceTranscriptionException).code)
      assertEquals("The microphone stopped supplying audio.", failure.message)
      assertEquals(2500L, stallStart.elapsedNow().inWholeMilliseconds)
    } finally {
      stalledCapture.cancel()
      stalledFile.delete()
    }

    val inactiveSource = object : PcmCaptureSource {
      override val capacityBytes = 32000
      override val isActive = false
      override fun start() = Unit
      override suspend fun read(buffer: ByteArray, blocking: Boolean) = 0
      override fun stop() = Unit
      override fun release() = Unit
    }
    val inactiveFile = File.createTempFile("live-capture-inactive-", ".pcm")
    val inactiveCapture = LivePcmCapture(inactiveSource, inactiveFile, testScheduler.timeSource)
    try {
      val inactiveStart = testScheduler.timeSource.markNow()
      inactiveCapture.start(this, 300.0) {}
      val failure = runCatching { inactiveCapture.awaitFinished() }.exceptionOrNull()
      assertEquals("incomplete-audio", (failure as VoiceTranscriptionException).code)
      assertEquals("The microphone stopped supplying audio.", failure.message)
      assertEquals(0L, inactiveStart.elapsedNow().inWholeMilliseconds)
    } finally {
      inactiveCapture.cancel()
      inactiveFile.delete()
    }
  }

  @Test fun cancellationWaitsForCaptureAndFeederCleanup() = runTest {
    for (phase in listOf("prepared", "reading", "writing")) {
      val source = Source()
      val output = Output(if (phase == "writing") CompletableDeferred() else null)
      val file = File.createTempFile("live-capture-test-", ".pcm")
      val capture = LivePcmCapture(source, file)
      try {
        val recognition = if (phase == "writing") {
          async {
            collectGoogleVoiceTranscript(
              livePcmResponses(capture, output, testScheduler.timeSource) {
                flow { awaitCancellation() }
              }
            )
          }
        } else {
          null
        }
        if (phase != "prepared") {
          capture.start(this, 300.0) {}
          source.reading.receive()
          if (phase == "writing") {
            source.chunks.send(ByteArray(3200))
            output.writing.await()
          }
        }
        recognition?.cancel()
        capture.cancel()
        recognition?.join()
        assertTrue(source.released)
        if (phase == "writing") assertTrue(output.ended.isCompleted)
        assertTrue(capture.isFinished)
        assertTrue(runCatching { capture.awaitFinished() }.isFailure)
      } finally {
        file.delete()
      }
    }
  }

  @Test fun abortDuringBlockingReadDoesNotReportMicrophoneError() = runBlocking(
    Dispatchers.IO
  ) {
    val enteredRead = CountDownLatch(1)
    val unblocked = CountDownLatch(1)
    val source = object : PcmCaptureSource {
      override val capacityBytes = 32000

      override fun start() = Unit

      override suspend fun read(buffer: ByteArray, blocking: Boolean): Int {
        enteredRead.countDown()
        // Models AOSP AudioRecord.read(READ_BLOCKING) returning 0 when interrupted by stop().
        assertTrue(unblocked.await(5, TimeUnit.SECONDS))
        return 0
      }

      override fun stop() {
        unblocked.countDown()
      }

      override fun release() = Unit
    }
    val output = Output()
    val file = File.createTempFile("live-capture-abort-test-", ".pcm")
    val capture = LivePcmCapture(source, file)
    val callbacks = mutableListOf<Throwable?>()
    val recognizerError = GenAiException(
      "Speech recognition engine is closed due to internal error: ERROR_TYPE_AICORE_NOT_ENABLED_RUNTIME_LIMITS",
      null,
      GenAiException.ErrorCode.UNKNOWN
    )
    try {
      capture.start(this, 300.0) { callbacks.add(it) }
      assertTrue(enteredRead.await(5, TimeUnit.SECONDS))
      val result = runCatching {
        try {
          collectGoogleVoiceTranscript(
            livePcmResponses(capture, output) {
              flow { emit(SpeechRecognizerResponse.ErrorResponse(recognizerError)) }
            }
          )
        } finally {
          capture.cancel()
        }
      }
      assertEquals(recognizerError, result.exceptionOrNull())
      assertEquals(emptyList<Throwable?>(), callbacks)
      capture.stop()
    } finally {
      capture.cancel()
      file.delete()
    }
  }

  @Test fun basicFallbackReplaysAllLiveAudio() = runTest {
    val source = Source()
    val outputs = mapOf(
      SpeechRecognizerOptions.Mode.MODE_ADVANCED to Output(),
      SpeechRecognizerOptions.Mode.MODE_BASIC to Output()
    )
    val file = File.createTempFile("live-capture-fallback-test-", ".pcm")
    val first = ByteArray(3200) { (it % 251).toByte() }
    val second = ByteArray(3200) { ((it + 17) % 251).toByte() }
    val tail = byteArrayOf(7, 8, 9, 10)
    val capture = LivePcmCapture(source, file)
    val callbacks = mutableListOf<Throwable?>()
    val attemptedModes = mutableListOf<Int>()
    val aiCoreError = GenAiException(
      "Speech recognition engine is closed due to internal error: ERROR_TYPE_AICORE_NOT_ENABLED_RUNTIME_LIMITS",
      null,
      GenAiException.ErrorCode.UNKNOWN
    )
    try {
      capture.start(this, 300.0) { callbacks.add(it) }
      val transcript = async {
        try {
          transcribeWithModeFallback(
            mode = SpeechRecognizerOptions.Mode.MODE_ADVANCED,
            runMode = { activeMode ->
              attemptedModes.add(activeMode)
              val output = requireNotNull(outputs[activeMode])
              collectGoogleVoiceTranscript(
                livePcmResponses(capture, output, testScheduler.timeSource) {
                  flow {
                    if (activeMode == SpeechRecognizerOptions.Mode.MODE_ADVANCED) {
                      output.first.await()
                      emit(SpeechRecognizerResponse.ErrorResponse(aiCoreError))
                    } else {
                      output.ended.await()
                      emit(
                        SpeechRecognizerResponse.FinalTextResponse(
                          "Recovered on basic.",
                          emptyList()
                        )
                      )
                      emit(SpeechRecognizerResponse.CompletedResponse)
                    }
                  }
                }
              )
            },
            prepareFallback = { true }
          )
        } finally {
          capture.cancel()
        }
      }

      source.chunks.send(first)
      requireNotNull(outputs[SpeechRecognizerOptions.Mode.MODE_BASIC]).first.await()
      assertTrue(capture.isRecording)
      assertFalse(source.released)
      source.chunks.send(second)
      repeat(3) { source.reading.receive() }

      val stopped = async(start = CoroutineStart.UNDISPATCHED) { capture.stop() }
      source.chunks.send(tail)
      stopped.await()

      assertEquals("Recovered on basic.", transcript.await())
      assertEquals(
        listOf(SpeechRecognizerOptions.Mode.MODE_ADVANCED, SpeechRecognizerOptions.Mode.MODE_BASIC),
        attemptedModes
      )
      assertArrayEquals(
        first + second + tail,
        requireNotNull(outputs[SpeechRecognizerOptions.Mode.MODE_BASIC]).bytes.toByteArray()
      )
      assertEquals(listOf<Throwable?>(null), callbacks)
    } finally {
      capture.cancel()
      file.delete()
    }
  }
}
