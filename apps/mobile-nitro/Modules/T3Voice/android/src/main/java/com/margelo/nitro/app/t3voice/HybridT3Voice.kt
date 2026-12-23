package com.margelo.nitro.app.t3voice

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.LocaleList
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.speech.ModelDownloadListener
import android.speech.RecognitionListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.view.WindowManager
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.log10
import kotlin.math.sqrt
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull

class HybridT3Voice : HybridT3VoiceSpec() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val speechExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "t3-voice-speech").apply { isDaemon = true }
  }
  private val recording = AtomicBoolean(false)
  private val bytesWritten = AtomicLong(0L)
  @Volatile private var latestMeteringDb: Double = -160.0
  @Volatile private var preparedFile: File? = null
  @Volatile private var preferredInputUid: String = ""
  @Volatile private var allowBluetooth: Boolean = true
  @Volatile private var audioRecord: AudioRecord? = null
  @Volatile private var captureThread: Thread? = null
  @Volatile private var askedPermission = false
  private var mediaPause: AudioFocusRequest? = null

  private fun currentActivity() = runCatching { AndroidHost.activity }.getOrNull()

  override fun microphonePermission(): String {
    val activity = currentActivity() ?: return "undetermined"
    val granted = ContextCompat.checkSelfPermission(
      activity,
      Manifest.permission.RECORD_AUDIO,
    ) == PackageManager.PERMISSION_GRANTED
    if (granted) return "granted"
    if (askedPermission && !ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.RECORD_AUDIO)) {
      return "denied"
    }
    return "undetermined"
  }

  override fun requestMicrophonePermission(): Promise<Boolean> = Promise.async {
    suspendCancellableCoroutine { cont ->
      mainHandler.post {
        val activity = currentActivity()
        if (activity == null) {
          if (cont.isActive) cont.resume(false)
          return@post
        }
        val alreadyGranted = ContextCompat.checkSelfPermission(
          activity,
          Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED
        if (alreadyGranted) {
          if (cont.isActive) cont.resume(true)
          return@post
        }
        askedPermission = true
        val key = "t3-voice-mic-${permissionSeq.incrementAndGet()}"
        var launcher: ActivityResultLauncher<String>? = null
        launcher = activity.activityResultRegistry.register(
          key,
          ActivityResultContracts.RequestPermission(),
        ) { granted ->
          launcher?.unregister()
          if (cont.isActive) cont.resume(granted)
        }
        cont.invokeOnCancellation { mainHandler.post { launcher?.unregister() } }
        launcher.launch(Manifest.permission.RECORD_AUDIO)
      }
    }
  }

  override fun configureRecordingSession(
    allowBluetooth: Boolean,
    pauseMedia: Boolean,
  ): Promise<Unit> {
    this.allowBluetooth = allowBluetooth
    if (pauseMedia) pauseMedia()
    return Promise.resolved(Unit)
  }

  private fun audioManager() =
    AndroidHost.context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

  /** Players pause for transient focus and get it back, so they can resume, once it is abandoned. */
  @Synchronized
  private fun pauseMedia() {
    if (mediaPause != null) return
    val request =
      AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE).build()
    if (audioManager()?.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      mediaPause = request
    }
  }

  @Synchronized
  private fun resumeMedia() {
    mediaPause?.let { audioManager()?.abandonAudioFocusRequest(it) }
    mediaPause = null
  }

  override fun availableInputs(): Array<VoiceAudioInput> {
    val activity = currentActivity() ?: return emptyArray()
    val manager = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      ?: return emptyArray()
    val devices = manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
    val result = ArrayList<VoiceAudioInput>(devices.size)
    for (device in devices) {
      val type = portTypeFor(device.type) ?: continue
      val name = device.productName?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
        ?: defaultNameFor(type)
      result.add(VoiceAudioInput(uid = device.id.toString(), name = name, type = type))
    }
    return result.toTypedArray()
  }

  override fun setPreferredInput(uid: String): Promise<Unit> {
    preferredInputUid = uid
    val activity = currentActivity() ?: return Promise.resolved(Unit)
    val manager = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      ?: return Promise.resolved(Unit)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      if (uid.isEmpty()) {
        runCatching { manager.clearCommunicationDevice() }
      } else {
        val targetId = uid.toIntOrNull()
        val commDevice = manager.availableCommunicationDevices.firstOrNull { it.id == targetId }
        if (commDevice != null && allowBluetooth) {
          runCatching { manager.setCommunicationDevice(commDevice) }
        }
      }
    }
    return Promise.resolved(Unit)
  }

  override fun setKeepAwake(enabled: Boolean) {
    mainHandler.post {
      val window = currentActivity()?.window ?: return@post
      if (enabled) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }

  override fun prepareRecording(): Promise<String> = Promise.async {
    val activity = currentActivity() ?: throw IllegalStateException("No active Android activity")
    val file = File(activity.cacheDir, "dictation-${UUID.randomUUID()}.pcm")
    preparedFile = file
    bytesWritten.set(0L)
    latestMeteringDb = -160.0
    file.absolutePath
  }

  @SuppressLint("MissingPermission")
  override fun startRecording() {
    val activity = currentActivity() ?: throw IllegalStateException("No active Android activity")
    val file = preparedFile ?: throw IllegalStateException("No recording is prepared")
    val minBuffer = AudioRecord.getMinBufferSize(
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
    )
    val bufferSize = maxOf(minBuffer, SAMPLE_RATE * 2 / 4)
    val recorder = AudioRecord(
      MediaRecorder.AudioSource.VOICE_RECOGNITION,
      SAMPLE_RATE,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT,
      bufferSize,
    )
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
      recorder.release()
      throw IllegalStateException("Could not initialize the microphone")
    }
    val preferredId = preferredInputUid.toIntOrNull()
    if (preferredId != null) {
      val manager = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      val device = manager?.getDevices(AudioManager.GET_DEVICES_INPUTS)
        ?.firstOrNull { it.id == preferredId }
      if (device != null) {
        recorder.preferredDevice = device
      }
    }
    audioRecord = recorder
    recording.set(true)
    bytesWritten.set(0L)
    latestMeteringDb = -160.0
    recorder.startRecording()

    val thread = Thread({
      val buffer = ByteArray(bufferSize)
      try {
        FileOutputStream(file).use { output ->
          while (recording.get()) {
            val read = recorder.read(buffer, 0, buffer.size)
            if (read <= 0) {
              if (read < 0) break
              continue
            }
            output.write(buffer, 0, read)
            bytesWritten.addAndGet(read.toLong())
            latestMeteringDb = computeDecibels(buffer, read)
          }
        }
      } catch (_: Throwable) {
        recording.set(false)
      } finally {
        runCatching { recorder.stop() }
        runCatching { recorder.release() }
        if (audioRecord === recorder) audioRecord = null
      }
    }, "t3-voice-capture")
    captureThread = thread
    thread.start()
  }

  override fun stopRecording(): Promise<Unit> = Promise.async {
    recording.set(false)
    runCatching { audioRecord?.stop() }
    val thread = captureThread
    captureThread = null
    if (thread != null && thread !== Thread.currentThread()) {
      runCatching { thread.join(2_000) }
    }
  }

  override fun sampleRecording(): VoiceRecordingSample? {
    if (!recording.get()) return null
    val durationMillis = (bytesWritten.get().toDouble() / BYTES_PER_SECOND) * 1_000.0
    return VoiceRecordingSample(durationMillis = durationMillis, metering = latestMeteringDb)
  }

  override fun releaseRecording(): Promise<Unit> = Promise.async {
    recording.set(false)
    resumeMedia()
    val activity = currentActivity()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && activity != null) {
      val manager = activity.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      runCatching { manager?.clearCommunicationDevice() }
    }
  }

  override fun deleteRecording(path: String) {
    runCatching { File(path).delete() }
  }

  override fun decodeRecording(path: String): Promise<ArrayBuffer> = readRecording(path)

  override fun readRecording(path: String): Promise<ArrayBuffer> = Promise.async {
    val file = File(path)
    if (!file.exists()) throw IllegalArgumentException("Recording file does not exist")
    val bytes = file.readBytes()
    if (bytes.isEmpty()) throw IllegalStateException("Recording is empty")
    ArrayBuffer.copy(ByteBuffer.wrap(bytes))
  }

  override fun isAppleSpeechAvailable(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return false
    return runCatching {
      SpeechRecognizer.isOnDeviceRecognitionAvailable(AndroidHost.context)
    }.getOrDefault(false)
  }

  override fun hasOnDeviceSpeech(): Promise<Boolean> = Promise.async {
    if (!isAppleSpeechAvailable() || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return@async false
    }
    val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }
    // A speech service that fails to bind answers neither callback, so the probe has a deadline.
    withTimeoutOrNull(HAS_SPEECH_TIMEOUT_MS) { probeOnDeviceSpeech(intent) } ?: false
  }

  private suspend fun probeOnDeviceSpeech(intent: Intent): Boolean =
    suspendCancellableCoroutine { cont ->
      mainHandler.post {
        val recognizer = runCatching {
          SpeechRecognizer.createOnDeviceSpeechRecognizer(AndroidHost.context)
        }.getOrNull()
        if (recognizer == null) {
          if (cont.isActive) cont.resume(false)
          return@post
        }
        cont.invokeOnCancellation { mainHandler.post { runCatching { recognizer.destroy() } } }

        fun finish(result: Boolean) {
          mainHandler.post { runCatching { recognizer.destroy() } }
          if (cont.isActive) cont.resume(result)
        }

        recognizer.checkRecognitionSupport(
          intent,
          speechExecutor,
          object : RecognitionSupportCallback {
            override fun onSupportResult(support: RecognitionSupport) =
              finish(
                support.installedOnDeviceLanguages.isNotEmpty() ||
                  support.supportedOnDeviceLanguages.isNotEmpty(),
              )

            override fun onError(error: Int) = finish(false)
          },
        )
      }
    }

  override fun preferredLocales(): Array<String> {
    val locales = LocaleList.getDefault()
    return Array(locales.size()) { index -> locales[index].toLanguageTag() }
  }

  override fun prepareAppleSpeech(locale: String): Promise<String?> = Promise.async {
    if (!isAppleSpeechAvailable() || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
      return@async null
    }
    val requested = locale.trim().ifEmpty { Locale.getDefault().toLanguageTag() }
    val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_LANGUAGE, requested)
      putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    }

    suspendCancellableCoroutine { cont ->
      mainHandler.post {
        val recognizer = runCatching {
          SpeechRecognizer.createOnDeviceSpeechRecognizer(AndroidHost.context)
        }.getOrNull()
        if (recognizer == null) {
          if (cont.isActive) cont.resume(null)
          return@post
        }

        fun finish(result: String?) {
          mainHandler.post { runCatching { recognizer.destroy() } }
          if (cont.isActive) cont.resume(result)
        }

        recognizer.checkRecognitionSupport(
          intent,
          speechExecutor,
          object : RecognitionSupportCallback {
            override fun onSupportResult(support: RecognitionSupport) {
              val installed = support.installedOnDeviceLanguages
              val matchedInstalled = matchLocale(requested, installed)
              if (matchedInstalled != null) {
                finish(matchedInstalled)
                return
              }
              val supported = support.supportedOnDeviceLanguages
              val matchedSupported = matchLocale(requested, supported)
              if (matchedSupported == null) {
                finish(installed.firstOrNull())
                return
              }
              val downloadIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, matchedSupported)
                putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
              }
              if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                recognizer.triggerModelDownload(
                  downloadIntent,
                  speechExecutor,
                  object : ModelDownloadListener {
                    override fun onProgress(completedPercent: Int) = Unit
                    override fun onSuccess() = finish(matchedSupported)
                    override fun onScheduled() = finish(null)
                    override fun onError(error: Int) = finish(null)
                  },
                )
              } else {
                recognizer.triggerModelDownload(downloadIntent)
                finish(matchedSupported)
              }
            }

            override fun onError(error: Int) {
              finish(null)
            }
          },
        )
      }
    }
  }

  override fun transcribeWithAppleSpeech(path: String, locale: String): Promise<String> = Promise.async {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || !isAppleSpeechAvailable()) {
      throw UnsupportedOperationException("On-device speech recognition requires Android 13 or later")
    }
    val file = File(path)
    if (!file.exists() || file.length() == 0L) {
      throw IllegalArgumentException("Recording file is empty or missing")
    }

    val pipe = ParcelFileDescriptor.createPipe()
    val readEnd = pipe[0]
    val writeEnd = pipe[1]
    val requested = locale.trim().ifEmpty { Locale.getDefault().toLanguageTag() }

    val feeder = Thread({
      try {
        FileInputStream(file).use { input ->
          ParcelFileDescriptor.AutoCloseOutputStream(writeEnd).use { output ->
            val header = ByteArray(4)
            val readHeader = input.read(header)
            if (readHeader == 4 && header[0] == 'R'.code.toByte() && header[1] == 'I'.code.toByte() &&
              header[2] == 'F'.code.toByte() && header[3] == 'F'.code.toByte()
            ) {
              // Skip the remaining 40 bytes of a 44-byte WAV header if present.
              var remaining = 40L
              while (remaining > 0) {
                val skipped = input.skip(remaining)
                if (skipped <= 0) break
                remaining -= skipped
              }
            } else if (readHeader > 0) {
              output.write(header, 0, readHeader)
            }
            input.copyTo(output, bufferSize = 8192)
            output.flush()
          }
        }
      } catch (_: Throwable) {
        runCatching { writeEnd.close() }
      }
    }, "t3-voice-pcm-feeder")

    suspendCancellableCoroutine { cont ->
      mainHandler.post {
        val recognizer = runCatching {
          SpeechRecognizer.createOnDeviceSpeechRecognizer(AndroidHost.context)
        }.getOrNull()
        if (recognizer == null) {
          runCatching { readEnd.close() }
          runCatching { writeEnd.close() }
          if (cont.isActive) {
            cont.resumeWithException(IllegalStateException("On-device SpeechRecognizer unavailable"))
          }
          return@post
        }

        val settled = AtomicBoolean(false)
        val segments = StringBuilder()

        fun cleanup() {
          mainHandler.post { runCatching { recognizer.destroy() } }
          runCatching { readEnd.close() }
        }

        fun succeed(text: String) {
          if (!settled.compareAndSet(false, true)) return
          cleanup()
          if (cont.isActive) cont.resume(text.trim())
        }

        fun fail(err: Throwable) {
          if (!settled.compareAndSet(false, true)) return
          cleanup()
          if (cont.isActive) cont.resumeWithException(err)
        }

        val timeoutRunnable = Runnable {
          fail(IllegalStateException("Speech transcription timed out"))
        }
        mainHandler.postDelayed(timeoutRunnable, 60_000L)

        recognizer.setRecognitionListener(object : RecognitionListener {
          override fun onReadyForSpeech(params: Bundle?) = Unit
          override fun onBeginningOfSpeech() = Unit
          override fun onRmsChanged(rmsdB: Float) = Unit
          override fun onBufferReceived(buffer: ByteArray?) = Unit
          override fun onEndOfSpeech() = Unit
          override fun onEvent(eventType: Int, params: Bundle?) = Unit
          override fun onPartialResults(partialResults: Bundle?) = Unit

          override fun onSegmentResults(segmentResults: Bundle) {
            val best = segmentResults
              .getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
              ?.firstOrNull()
              ?.trim()
            if (!best.isNullOrEmpty()) {
              if (segments.isNotEmpty()) segments.append(' ')
              segments.append(best)
            }
          }

          override fun onEndOfSegmentedSession() {
            mainHandler.removeCallbacks(timeoutRunnable)
            succeed(segments.toString())
          }

          override fun onResults(results: Bundle?) {
            mainHandler.removeCallbacks(timeoutRunnable)
            val best = results
              ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
              ?.firstOrNull()
              ?.trim()
            if (!best.isNullOrEmpty()) {
              if (segments.isNotEmpty()) segments.append(' ')
              segments.append(best)
            }
            succeed(segments.toString())
          }

          override fun onError(error: Int) {
            mainHandler.removeCallbacks(timeoutRunnable)
            if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) {
              succeed(segments.toString())
            } else {
              fail(IllegalStateException("On-device speech recognition failed (code $error)"))
            }
          }
        })

        cont.invokeOnCancellation {
          mainHandler.removeCallbacks(timeoutRunnable)
          cleanup()
        }

        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
          putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
          putExtra(RecognizerIntent.EXTRA_LANGUAGE, requested)
          putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, readEnd)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
          putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, SAMPLE_RATE)
          putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
        }
        feeder.start()
        try {
          recognizer.startListening(intent)
        } catch (err: Throwable) {
          mainHandler.removeCallbacks(timeoutRunnable)
          fail(err)
        }
      }
    }
  }

  private fun matchLocale(requested: String, candidates: List<String>): String? {
    if (candidates.isEmpty()) return null
    val normalized = requested.replace('_', '-').lowercase(Locale.ROOT)
    candidates.firstOrNull { it.replace('_', '-').lowercase(Locale.ROOT) == normalized }?.let { return it }
    val primary = normalized.substringBefore('-')
    return candidates.firstOrNull {
      it.replace('_', '-').lowercase(Locale.ROOT).substringBefore('-') == primary
    }
  }

  private fun computeDecibels(pcm: ByteArray, length: Int): Double {
    val sampleCount = length / 2
    if (sampleCount == 0) return -160.0
    var sumSquares = 0.0
    var offset = 0
    while (offset + 1 < length) {
      val lo = pcm[offset].toInt() and 0xff
      val hi = pcm[offset + 1].toInt()
      val sample = ((hi shl 8) or lo).toShort().toDouble()
      sumSquares += sample * sample
      offset += 2
    }
    val rms = sqrt(sumSquares / sampleCount) / 32768.0
    return if (rms <= 1e-8) -160.0 else (20.0 * log10(rms)).coerceIn(-160.0, 0.0)
  }

  private fun portTypeFor(deviceType: Int): String? = when (deviceType) {
    AudioDeviceInfo.TYPE_WIRED_HEADSET -> "MicrophoneWired"
    AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE -> "USBAudio"
    AudioDeviceInfo.TYPE_LINE_ANALOG, AudioDeviceInfo.TYPE_LINE_DIGITAL -> "LineIn"
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "BluetoothSCO"
    AudioDeviceInfo.TYPE_BLE_HEADSET -> "BluetoothLE"
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> "MicrophoneBuiltIn"
    else -> null
  }

  private fun defaultNameFor(type: String): String = when (type) {
    "MicrophoneWired" -> "Wired microphone"
    "USBAudio" -> "USB microphone"
    "LineIn" -> "Line in"
    "BluetoothSCO", "BluetoothLE" -> "Bluetooth microphone"
    "MicrophoneBuiltIn" -> "Built-in microphone"
    else -> "Microphone"
  }

  companion object : HybridT3VoiceSpec.Companion {
    private const val SAMPLE_RATE = 16_000
    private const val HAS_SPEECH_TIMEOUT_MS = 3_000L
    private const val BYTES_PER_SECOND = SAMPLE_RATE * 2
    private val permissionSeq = AtomicInteger(0)

    override fun constructor() = HybridT3Voice()
  }
}
