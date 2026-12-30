package expo.modules.t3voicetranscription

import android.content.Context
import android.content.res.Resources
import android.icu.util.ULocale
import android.view.inputmethod.InputMethodManager
import com.google.mlkit.genai.common.DownloadStatus
import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.common.GenAiException
import com.google.mlkit.genai.speechrecognition.SpeechRecognition
import com.google.mlkit.genai.speechrecognition.SpeechRecognizerOptions
import com.google.mlkit.genai.speechrecognition.SpeechRecognizerResponse
import com.google.mlkit.genai.speechrecognition.speechRecognizerOptions
import com.google.mlkit.genai.speechrecognition.speechRecognizerRequest
import java.io.Closeable
import java.io.File
import java.util.Locale
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext

internal class VoiceTranscriptionException(
  val code: String,
  message: String,
  cause: Throwable? = null
) : Exception(message, cause)

// ML Kit reports every mode UNAVAILABLE for tags with Unicode extensions, which Android adds
// for regional preferences such as the temperature unit (en-US-u-mu-celsius).
internal fun speechLocale(systemLocale: Locale): Locale {
  val locale = systemLocale.stripExtensions()
  // ML Kit accepts cmn-Hans-CN for Simplified Chinese, not zh-CN or zh-Hans-CN.
  val simplifiedChinese = locale.language == "zh" &&
    (locale.script == "Hans" || (locale.script.isEmpty() && locale.country == "CN"))
  return if (simplifiedChinese) Locale.forLanguageTag("cmn-Hans-CN") else locale
}

/** The language of the keyboard the user types with, then the device language. */
internal fun speechLocales(context: Context): List<Locale> = listOfNotNull(
  keyboardLocale(context),
  Resources.getSystem().configuration.locales[0]
).map(::speechLocale).distinct()

private fun keyboardLocale(context: Context): Locale? {
  val subtype = context.getSystemService(InputMethodManager::class.java)
    ?.currentInputMethodSubtype
    ?.takeIf { it.mode == "keyboard" }
    ?: return null
  // Some keyboards set only the older locale field, such as pt_BR.
  @Suppress("DEPRECATION")
  val tag = subtype.languageTag.ifEmpty { subtype.locale.split('_').take(2).joinToString("-") }
  return Locale.forLanguageTag(tag).takeIf { it.language.isNotEmpty() }
}

private val recognitionModes = listOf(
  SpeechRecognizerOptions.Mode.MODE_ADVANCED,
  SpeechRecognizerOptions.Mode.MODE_BASIC
)

// ML Kit may reject a region (es-MX) and the bare language (es) but offer es-ES.
private fun fallbackSpeechLocale(locale: Locale): Locale? {
  // Hong Kong and Macau mostly speak Cantonese; the zh-Hant-TW model writes Mandarin.
  val cantonese = locale.language == "zh" && locale.country in setOf("HK", "MO")
  val script = ULocale.addLikelySubtags(ULocale.forLocale(locale)).script
  if (cantonese || locale.language.isEmpty() || script.isEmpty()) return null
  // Keep non-default scripts explicit. ML Kit also requires Hans in cmn-Hans-CN.
  val defaultScript = ULocale.addLikelySubtags(ULocale(locale.language)).script
  val language = if (script == defaultScript && locale.language != "cmn") {
    locale.language
  } else {
    "${locale.language}-$script"
  }
  val region = ULocale.addLikelySubtags(ULocale.forLanguageTag(language)).country
  val fallback = speechLocale(Locale.forLanguageTag("$language-$region"))
  return fallback.takeUnless { region.isEmpty() || it == locale }
}

private suspend fun findSpeechModel(
  locale: Locale,
  createClient: (Locale, Int) -> GoogleSpeechClient,
  accept: suspend (GoogleSpeechClient) -> Boolean
): Pair<Locale, Int>? {
  suspend fun tryLocale(candidate: Locale): Pair<Locale, Int>? {
    for (mode in recognitionModes) {
      createClient(candidate, mode).use { client ->
        if (accept(client)) return candidate to mode
      }
    }
    return null
  }
  return tryLocale(locale) ?: fallbackSpeechLocale(locale)?.let { tryLocale(it) }
}

internal suspend fun isGoogleVoiceTranscriptionSupported(
  locale: Locale,
  createClient: (Locale, Int) -> GoogleSpeechClient
): Boolean = findSpeechModel(locale, createClient, ::checkModelSupport) != null

internal suspend fun prepareGoogleVoiceTranscription(
  locale: Locale,
  createClient: (Locale, Int) -> GoogleSpeechClient
): Pair<Locale, Int> = findSpeechModel(locale, createClient, ::prepareModel)
  ?: throw unavailableLanguage()

private fun unavailableLanguage() = VoiceTranscriptionException(
  "unavailable",
  "On-device voice transcription is not available for this device language."
)

/**
 * Prepares the first of [locales] with a model. A failed download moves on to the next locale, so
 * the keyboard's language can't block a device language that is ready.
 */
internal suspend fun prepareGoogleVoiceTranscription(
  locales: List<Locale>,
  createClient: (Locale, Int) -> GoogleSpeechClient
): Pair<Locale, Int> {
  var failure: Exception? = null
  for (locale in locales.dropLast(1)) {
    try {
      findSpeechModel(locale, createClient, ::prepareModel)?.let { return it }
    } catch (error: GenAiException) {
      failure = failure ?: error
    } catch (error: VoiceTranscriptionException) {
      failure = failure ?: error
    }
  }
  return findSpeechModel(locales.last(), createClient, ::prepareModel)
    ?: throw failure ?: unavailableLanguage()
}

private suspend fun prepareModel(client: GoogleSpeechClient): Boolean = try {
  val status = client.checkStatus()
  if (status == FeatureStatus.UNAVAILABLE) {
    false
  } else {
    if (status == FeatureStatus.DOWNLOADABLE ||
      status == FeatureStatus.DOWNLOADING
    ) {
      client.download()
    }
    when (client.checkStatus()) {
      FeatureStatus.UNAVAILABLE -> false
      FeatureStatus.AVAILABLE -> true
      else -> throw VoiceTranscriptionException(
        "preparation-failed",
        "Voice transcription could not prepare this language."
      )
    }
  }
} catch (error: GenAiException) {
  if (!isModelUnavailable(error)) throw error
  false
}

// Any probe failure for one mode means "try the next mode"; prepare surfaces the real error.
private suspend fun checkModelSupport(client: GoogleSpeechClient): Boolean = try {
  when (client.checkStatus()) {
    FeatureStatus.AVAILABLE,
    FeatureStatus.DOWNLOADABLE,
    FeatureStatus.DOWNLOADING -> true
    else -> false
  }
} catch (_: GenAiException) {
  false
}

private fun isModelUnavailable(error: GenAiException): Boolean = when (error.errorCode) {
  GenAiException.ErrorCode.NOT_AVAILABLE,
  GenAiException.ErrorCode.NOT_SUPPORTED,
  GenAiException.ErrorCode.AICORE_INCOMPATIBLE,
  GenAiException.ErrorCode.NEEDS_SYSTEM_UPDATE -> true
  else -> false
}

// MODE_ADVANCED can report AVAILABLE at prepare time yet be rejected by AICore runtime limits,
// quota, or SODA AICore-processor init when recognition starts; fall back to MODE_BASIC.
internal fun shouldFallbackToBasicMode(mode: Int, error: GenAiException): Boolean =
  mode == SpeechRecognizerOptions.Mode.MODE_ADVANCED && (
    isModelUnavailable(error) ||
      error.errorCode == GenAiException.ErrorCode.PER_APP_BATTERY_USE_QUOTA_EXCEEDED ||
      error.errorCode == GenAiException.ErrorCode.BACKGROUND_USE_BLOCKED ||
      error.message.orEmpty().contains("ERROR_TYPE_AICORE") ||
      error.message.orEmpty().contains("ERROR_TYPE_SODA")
    )

private suspend fun prepareFallbackFor(
  primary: GenAiException,
  prepareFallback: suspend () -> Boolean
): Boolean = try {
  prepareFallback()
} catch (fallbackError: GenAiException) {
  primary.addSuppressed(fallbackError)
  false
} catch (fallbackError: VoiceTranscriptionException) {
  primary.addSuppressed(fallbackError)
  false
}

internal suspend fun transcribeWithModeFallback(
  mode: Int,
  runMode: suspend (Int) -> String,
  prepareFallback: suspend () -> Boolean
): String = try {
  runMode(mode)
} catch (error: GenAiException) {
  if (!shouldFallbackToBasicMode(mode, error) || !prepareFallbackFor(error, prepareFallback)) {
    throw error
  }
  runMode(SpeechRecognizerOptions.Mode.MODE_BASIC)
}

internal suspend fun transcribeWithBasicFallback(
  context: Context,
  locale: Locale,
  mode: Int,
  run: suspend (MlKitSpeechClient) -> String
): String = transcribeWithModeFallback(
  mode = mode,
  runMode = { activeMode -> MlKitSpeechClient(context, locale, activeMode).use { run(it) } },
  prepareFallback = {
    MlKitSpeechClient(context, locale, SpeechRecognizerOptions.Mode.MODE_BASIC).use {
      prepareModel(it)
    }
  }
)

private fun Char.isLatinLetter() =
  isLetter() && Character.UnicodeScript.of(code) == Character.UnicodeScript.LATIN

// ML Kit can omit the separator between utterances. Only repair the boundary,
// keeping the recognizer's whitespace and scripts without word spaces intact.
private fun StringBuilder.appendUtterance(utterance: String) {
  val endsWord = lastOrNull()?.let { it.isLatinLetter() || it in ".!?" } == true
  if (endsWord && utterance.firstOrNull()?.isLatinLetter() == true) append(' ')
  append(utterance)
}

internal suspend fun collectGoogleVoiceTranscript(
  responses: Flow<SpeechRecognizerResponse>
): String {
  val text = StringBuilder()
  var partial = ""
  var completed = false
  responses.collect { response ->
    when (response) {
      is SpeechRecognizerResponse.FinalTextResponse -> {
        text.appendUtterance(response.text)
        partial = ""
      }
      is SpeechRecognizerResponse.PartialTextResponse -> partial = response.text
      is SpeechRecognizerResponse.ErrorResponse -> throw response.e
      is SpeechRecognizerResponse.CompletedResponse -> completed = true
      else -> Unit
    }
  }
  requireCompleteAudio(completed) { "Speech recognition did not complete the recording." }
  // Some sessions complete with a trailing partial instead of another final event.
  text.appendUtterance(partial)
  return text.toString().trim()
}

internal interface GoogleSpeechClient : Closeable {
  suspend fun checkStatus(): Int

  suspend fun download()
}

internal class MlKitSpeechClient(context: Context, locale: Locale, mode: Int) : GoogleSpeechClient {
  private val context = context.applicationContext
  private val recognizer = SpeechRecognition.getClient(
    speechRecognizerOptions {
      this.locale = locale
      preferredMode = mode
    }
  )

  override suspend fun checkStatus() = recognizer.checkStatus()

  override suspend fun download() {
    val result = recognizer.download().first {
      it is DownloadStatus.DownloadCompleted || it is DownloadStatus.DownloadFailed
    }
    if (result is DownloadStatus.DownloadFailed) throw result.e
  }

  suspend fun transcribePcm(pcm: File): String = PcmPipe.open().use { pipe ->
    val request = speechRecognizerRequest { audioSource = pipe.source }
    try {
      collectGoogleVoiceTranscript(
        pacedRecordedResponses(pcm, pipe) {
          recognizer.startRecognition(request)
        }
      )
    } finally {
      // Stop inference before closing the SDK-owned descriptor, including cancellation.
      withContext(NonCancellable) { runCatching { recognizer.stopRecognition() } }
    }
  }

  suspend fun transcribeLive(capture: LivePcmCapture): String = PcmPipe.open().use { pipe ->
    val request = speechRecognizerRequest { audioSource = pipe.source }
    try {
      collectGoogleVoiceTranscript(
        livePcmResponses(capture, pipe) { recognizer.startRecognition(request) }
      )
    } finally {
      withContext(NonCancellable) { runCatching { recognizer.stopRecognition() } }
    }
  }

  override fun close() = recognizer.close()
}
