package expo.modules.t3voicetranscription

import android.content.Context
import android.content.res.Resources
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import androidx.annotation.RequiresApi
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.modules.ModuleDefinitionBuilder
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class T3VoiceTranscriptionModule : Module() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val lock = Any()
  private var operation: Pair<Int, Job>? = null
  private val recorders = ConcurrentHashMap<String, LiveVoiceRecorder>()
  private var mediaPause: AudioFocusRequest? = null

  override fun definition() = ModuleDefinition {
    Name("T3VoiceTranscription")

    defineDecodeRecording()

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Function("pauseMedia") { pauseMedia() }
      Function("resumeMedia") { resumeMedia() }
    }

    AsyncFunction("checkAvailability").Coroutine<Boolean> {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
        false
      } else {
        withContext(Dispatchers.IO) {
          val context = requireNotNull(appContext.reactContext)
          val locale = speechLocale(Resources.getSystem().configuration.locales[0])
          isGoogleVoiceTranscriptionSupported { MlKitSpeechClient(context, locale, it) }
        }
      }
    }

    AsyncFunction("prepare") { id: Int, promise: Promise ->
      runOperation(id, promise, "preparation-failed") {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
          throw VoiceTranscriptionException(
            "unavailable",
            "Voice transcription requires Android 12 or later."
          )
        }
        val context = requireNotNull(appContext.reactContext)
        val locale = speechLocale(Resources.getSystem().configuration.locales[0])
        val mode = prepareGoogleVoiceTranscription { MlKitSpeechClient(context, locale, it) }
        mapOf("locale" to locale.toLanguageTag(), "mode" to mode)
      }
    }

    AsyncFunction("transcribe") {
        id: Int,
        uri: String,
        language: String,
        mode: Int,
        promise: Promise
      ->
      runOperation(id, promise, "transcription-failed") {
        val context = requireNotNull(appContext.reactContext)
        MlKitSpeechClient(context, Locale.forLanguageTag(language), mode).use { it.transcribe(uri) }
      }
    }

    AsyncFunction("startLive") {
        id: Int,
        uri: String,
        language: String,
        mode: Int,
        promise: Promise
      ->
      runOperation(id, promise, "transcription-failed") {
        val recorder = recorders.values.firstOrNull { it.uri == uri }
          ?: error("The voice recording is no longer available.")
        val context = requireNotNull(appContext.reactContext)
        MlKitSpeechClient(context, Locale.forLanguageTag(language), mode).use {
          recorder.transcribe(uri, it)
        }
      }
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      defineLiveRecorder()
    }

    AsyncFunction("cancel") { id: Int, promise: Promise ->
      scope.launch {
        val job = synchronized(lock) { operation?.takeIf { it.first == id }?.second }
        job?.cancelAndJoin()
        promise.resolve(null)
      }
    }

    OnDestroy {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) resumeMedia()
      recorders.values.toList().forEach { it.sharedObjectDidRelease() }
      scope.cancel()
    }
  }

  private fun audioManager() =
    appContext.reactContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

  /** Players pause for transient focus and get it back, so they can resume, once it is abandoned. */
  @RequiresApi(Build.VERSION_CODES.O)
  @Synchronized
  private fun pauseMedia() {
    if (mediaPause != null) return
    val request =
      AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE).build()
    if (audioManager()?.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
      mediaPause = request
    }
  }

  @RequiresApi(Build.VERSION_CODES.O)
  @Synchronized
  private fun resumeMedia() {
    mediaPause?.let { audioManager()?.abandonAudioFocusRequest(it) }
    mediaPause = null
  }

  private fun ModuleDefinitionBuilder.defineDecodeRecording() {
    AsyncFunction("decodeRecording").Coroutine { uri: String ->
      val context = requireNotNull(appContext.reactContext)
      withContext(Dispatchers.IO) {
        require(android.net.Uri.parse(uri).scheme == "file") { "Expected a local recording." }
        withRecordedPcm(context, uri) { pcm -> pcm.readBytes() }
      }
    }
  }

  private fun ModuleDefinitionBuilder.defineLiveRecorder() {
    Class(LiveVoiceRecorder::class) {
      Constructor {
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        LiveVoiceRecorder(requireNotNull(appContext.reactContext), appContext, scope) {
          recorders.remove(it)
        }.also { recorders[it.id] = it }
      }
      Property("uri") { recorder -> recorder.uri }
      AsyncFunction("prepareToRecordAsync") Coroutine { recorder: LiveVoiceRecorder ->
        withContext(Dispatchers.IO) { recorder.prepare() }
      }
      Function("record") { recorder: LiveVoiceRecorder -> recorder.record() }
      AsyncFunction("stop") Coroutine { recorder: LiveVoiceRecorder -> recorder.stop() }
      Function("getStatus") { recorder: LiveVoiceRecorder -> recorder.status() }
      Function("getAvailableInputs") { recorder: LiveVoiceRecorder -> recorder.inputs() }
      AsyncFunction("setInput") Coroutine { recorder: LiveVoiceRecorder, uid: String ->
        recorder.setInput(uid)
      }
      Function("cancelInputSelection") { recorder: LiveVoiceRecorder ->
        recorder.cancelInputSelection()
      }
    }
  }

  private fun runOperation(
    id: Int,
    promise: Promise,
    errorCode: String,
    block: suspend () -> Any?
  ) {
    var result: Result<Any?>? = null
    val job = scope.launch(start = CoroutineStart.LAZY) {
      result = runCatching { block() }
    }
    synchronized(lock) {
      if (operation != null) {
        job.cancel()
        promise.reject("busy", "Another voice transcription is already active.", null)
        return
      }
      operation = id to job
    }
    job.invokeOnCompletion { cause ->
      synchronized(lock) { if (operation?.first == id) operation = null }
      val outcome = cause?.let { Result.failure<Any?>(it) } ?: result
        ?: Result.failure(CancellationException("Voice transcription was cancelled."))
      outcome.fold(
        onSuccess = { promise.resolve(it) },
        onFailure = { error ->
          val code = voiceTranscriptionErrorCode(error, errorCode)
          promise.reject(code, error.message, error)
        }
      )
    }
    job.start()
  }
}
