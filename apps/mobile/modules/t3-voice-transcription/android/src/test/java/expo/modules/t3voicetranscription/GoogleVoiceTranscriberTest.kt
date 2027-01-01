package expo.modules.t3voicetranscription

import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.common.GenAiException
import com.google.mlkit.genai.speechrecognition.SpeechRecognizerOptions
import com.google.mlkit.genai.speechrecognition.SpeechRecognizerResponse
import java.util.Locale
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [31])
class GoogleVoiceTranscriberTest {
  @Test
  fun dropsRegionalPreferenceExtensionsFromTheSpeechLocale() {
    for ((system, expected) in listOf(
      "en-US-u-mu-celsius" to "en-US",
      "en-GB-u-fw-mon-mu-celsius" to "en-GB",
      "ar-EG-u-nu-latn" to "ar-EG",
      "zh-CN" to "cmn-Hans-CN",
      "zh-Hans-CN" to "cmn-Hans-CN",
      "zh-Hans-CN-u-fw-mon" to "cmn-Hans-CN",
      "zh-Hant-TW" to "zh-Hant-TW"
    )) {
      assertEquals(expected, speechLocale(Locale.forLanguageTag(system)).toLanguageTag())
    }
  }

  @Test
  fun preservesUtterancesAndTheirSpacingWithoutDuplicatingHypotheses() = runBlocking {
    for ((finals, trailing, expected) in listOf(
      Triple(
        listOf("The beginning.", " The middle.", " Repeat this.", " Repeat this."),
        emptyList(),
        "The beginning. The middle. Repeat this. Repeat this."
      ),
      Triple(listOf("trovare", "e poi"), emptyList(), "trovare e poi"),
      Triple(listOf("ora.", "In particolare"), emptyList(), "ora. In particolare"),
      Triple(listOf("adesso."), listOf("Eh", "Ehm"), "adesso. Ehm"),
      Triple(listOf("Ciao!", "È vero?", "Sì."), emptyList(), "Ciao! È vero? Sì."),
      Triple(listOf("Prima. ", "Dopo."), emptyList(), "Prima. Dopo."),
      Triple(listOf("Versione 3.", "14", "."), emptyList(), "Versione 3.14."),
      Triple(listOf("最初の文。", "次の文。"), emptyList(), "最初の文。次の文。"),
      Triple(
        listOf("The beginning."),
        listOf(" An unfinished ending", " The final sentence."),
        "The beginning. The final sentence."
      )
    )) {
      val responses = flow {
        for (text in finals) {
          emit(SpeechRecognizerResponse.PartialTextResponse("Unfinished hypothesis"))
          emit(SpeechRecognizerResponse.FinalTextResponse(text, emptyList()))
        }
        for (text in trailing) emit(SpeechRecognizerResponse.PartialTextResponse(text))
        emit(SpeechRecognizerResponse.CompletedResponse)
      }
      assertEquals(expected, collectGoogleVoiceTranscript(responses))
    }
    val incomplete = runCatching {
      collectGoogleVoiceTranscript(
        flow {
          emit(SpeechRecognizerResponse.FinalTextResponse("Incomplete recording.", emptyList()))
        }
      )
    }
    assertEquals(
      "incomplete-audio",
      (incomplete.exceptionOrNull() as VoiceTranscriptionException).code
    )
  }

  private class Client(
    var status: Int,
    val onStatus: () -> Unit = {},
    val downloadedStatus: Int = FeatureStatus.AVAILABLE,
    val onDownload: suspend () -> Unit = {}
  ) : GoogleSpeechClient {
    var closed = false
    var downloads = 0

    override suspend fun checkStatus(): Int {
      onStatus()
      return status
    }

    override suspend fun download() {
      downloads += 1
      onDownload()
      status = downloadedStatus
    }

    override fun close() {
      closed = true
    }
  }

  @Test
  fun checksSupportWithoutDownloadingAndClosesProbedClients() = runBlocking {
    for ((advancedStatus, basicStatus, supported) in listOf(
      Triple(FeatureStatus.AVAILABLE, FeatureStatus.UNAVAILABLE, true),
      Triple(FeatureStatus.DOWNLOADABLE, FeatureStatus.UNAVAILABLE, true),
      Triple(FeatureStatus.DOWNLOADING, FeatureStatus.UNAVAILABLE, true),
      Triple(FeatureStatus.UNAVAILABLE, FeatureStatus.AVAILABLE, true),
      Triple(FeatureStatus.UNAVAILABLE, FeatureStatus.DOWNLOADABLE, true),
      Triple(FeatureStatus.UNAVAILABLE, FeatureStatus.DOWNLOADING, true),
      Triple(FeatureStatus.UNAVAILABLE, FeatureStatus.UNAVAILABLE, false)
    )) {
      val clients = mutableListOf<Client>()
      assertEquals(
        supported,
        isGoogleVoiceTranscriptionSupported(Locale.US) { _, mode ->
          Client(
            if (mode == SpeechRecognizerOptions.Mode.MODE_ADVANCED) advancedStatus else basicStatus
          ).also { clients.add(it) }
        }
      )
      assertTrue(clients.all { it.closed && it.downloads == 0 })
      assertEquals(if (advancedStatus == FeatureStatus.UNAVAILABLE) 2 else 1, clients.size)
    }
  }

  @Test
  @Config(sdk = [31, 36]) // ICU on newer Android versions infers Hans for cmn.
  fun prefersExactRegionsAndFallsBackWithinTheSameLanguageAndScript() = runBlocking {
    val basic = SpeechRecognizerOptions.Mode.MODE_BASIC
    val models = setOf(
      "en-US",
      "en-GB",
      "es-ES",
      "fr-FR",
      "fr-CA",
      "de-DE",
      "hi-IN",
      "zh-Hant-TW"
    )

    fun client(locale: Locale, mode: Int): GoogleSpeechClient =
      if (mode == basic && locale.toLanguageTag() in models) {
        Client(FeatureStatus.DOWNLOADABLE)
      } else {
        Client(FeatureStatus.UNAVAILABLE)
      }

    for ((requested, expected) in listOf(
      "en-GE" to "en-US",
      "en-GB" to "en-GB",
      "es-MX" to "es-ES",
      "fr-SN" to "fr-FR",
      "fr-CA" to "fr-CA",
      "de-LU" to "de-DE",
      "zh-Hant-SG" to "zh-Hant-TW"
    )) {
      val locale = Locale.forLanguageTag(requested)
      assertTrue(requested, isGoogleVoiceTranscriptionSupported(locale, ::client))
      val model = prepareGoogleVoiceTranscription(locale, ::client)
      assertEquals(requested, Locale.forLanguageTag(expected) to basic, model)
    }
    assertFalse(isGoogleVoiceTranscriptionSupported(Locale.forLanguageTag("hi-Latn-IN"), ::client))
    for (tag in listOf("ka-GE", "cmn-Hans-CN", "zh-Hant-HK", "zh-HK", "zh-Hant-MO")) {
      val locale = Locale.forLanguageTag(tag)
      assertFalse(
        isGoogleVoiceTranscriptionSupported(locale) { candidate, mode ->
          assertEquals(locale, candidate)
          client(candidate, mode)
        }
      )
    }
  }

  @Test
  fun preparesTheKeyboardLanguageBeforeTheDeviceLanguage() = runBlocking {
    val basic = SpeechRecognizerOptions.Mode.MODE_BASIC
    val models = setOf("en-US", "pt-BR", "es-ES")

    fun client(locale: Locale, mode: Int): GoogleSpeechClient =
      if (mode == basic && locale.toLanguageTag() in models) {
        Client(FeatureStatus.DOWNLOADABLE)
      } else {
        Client(FeatureStatus.UNAVAILABLE)
      }

    for ((keyboard, expected) in listOf(
      "pt-BR" to "pt-BR",
      "es-MX" to "es-ES",
      "ka-GE" to "en-US"
    )) {
      val locales = listOf(Locale.forLanguageTag(keyboard), Locale.US)
      val model = prepareGoogleVoiceTranscription(locales, ::client)
      assertEquals(keyboard, Locale.forLanguageTag(expected) to basic, model)
    }
    val unsupported = listOf("ka-GE", "hy-AM").map(Locale::forLanguageTag)
    val result = runCatching { prepareGoogleVoiceTranscription(unsupported, ::client) }
    assertEquals("unavailable", (result.exceptionOrNull() as VoiceTranscriptionException).code)
  }

  @Test
  fun failedKeyboardDownloadFallsBackToTheDeviceLanguage() = runBlocking {
    val locales = listOf(Locale.forLanguageTag("pt-BR"), Locale.US)
    val error = GenAiException(
      Exception("Download failed"),
      GenAiException.ErrorCode.NOT_ENOUGH_DISK_SPACE
    )
    for (deviceStatus in listOf(FeatureStatus.AVAILABLE, FeatureStatus.UNAVAILABLE)) {
      val keyboard = Client(FeatureStatus.DOWNLOADABLE, onDownload = { throw error })
      val result = runCatching {
        prepareGoogleVoiceTranscription(locales) { locale, _ ->
          if (locale == Locale.US) Client(deviceStatus) else keyboard
        }
      }
      if (deviceStatus == FeatureStatus.AVAILABLE) {
        assertEquals(Locale.US, result.getOrThrow().first)
      } else {
        assertEquals(error, result.exceptionOrNull())
      }
      assertTrue(keyboard.closed)
    }
    val cancelled = runCatching {
      prepareGoogleVoiceTranscription(locales) { locale, _ ->
        assertEquals(locales.first(), locale)
        Client(FeatureStatus.DOWNLOADABLE, onDownload = { throw CancellationException() })
      }
    }
    assertTrue(cancelled.exceptionOrNull() is CancellationException)
  }

  @Test
  fun preparesAdvancedBeforeConsideringBasic() = runBlocking {
    for (status in listOf(
      FeatureStatus.AVAILABLE,
      FeatureStatus.DOWNLOADABLE,
      FeatureStatus.DOWNLOADING
    )) {
      val client = Client(status)
      val (_, mode) = prepareGoogleVoiceTranscription(Locale.US) { _, candidateMode ->
        assertEquals(SpeechRecognizerOptions.Mode.MODE_ADVANCED, candidateMode)
        client
      }
      assertEquals(SpeechRecognizerOptions.Mode.MODE_ADVANCED, mode)
      assertEquals(if (status == FeatureStatus.AVAILABLE) 0 else 1, client.downloads)
      assertTrue(client.closed)
    }
  }

  @Test
  fun fallsBackToBasicOnlyForUnavailableAdvancedModels() = runBlocking {
    for ((duringDownload, errorCode) in listOf(
      false to null,
      false to GenAiException.ErrorCode.NOT_AVAILABLE,
      false to GenAiException.ErrorCode.NOT_SUPPORTED,
      true to GenAiException.ErrorCode.NOT_AVAILABLE,
      true to GenAiException.ErrorCode.NOT_SUPPORTED,
      true to null
    )) {
      val advanced = Client(
        if (duringDownload) FeatureStatus.DOWNLOADABLE else FeatureStatus.UNAVAILABLE,
        downloadedStatus = if (duringDownload &&
          errorCode == null
        ) {
          FeatureStatus.UNAVAILABLE
        } else {
          FeatureStatus.AVAILABLE
        },
        onStatus = {
          if (!duringDownload && errorCode != null) {
            throw GenAiException(Exception("Unavailable"), errorCode)
          }
        },
        onDownload = {
          if (duringDownload && errorCode != null) {
            throw GenAiException(Exception("Unavailable"), errorCode)
          }
        }
      )
      val basic = Client(FeatureStatus.DOWNLOADABLE)
      val (_, mode) = prepareGoogleVoiceTranscription(Locale.US) { _, candidateMode ->
        if (candidateMode == SpeechRecognizerOptions.Mode.MODE_ADVANCED) advanced else basic
      }
      assertEquals(SpeechRecognizerOptions.Mode.MODE_BASIC, mode)
      assertTrue(advanced.closed && basic.closed)
      assertEquals(1, basic.downloads)
    }
    val clients = mutableListOf<Client>()
    val result = runCatching {
      prepareGoogleVoiceTranscription(Locale.US) { _, _ ->
        Client(FeatureStatus.UNAVAILABLE).also { clients.add(it) }
      }
    }
    assertEquals("unavailable", (result.exceptionOrNull() as VoiceTranscriptionException).code)
    assertTrue(clients.all { it.closed })
  }

  @Test
  fun preservesDownloadAndQuotaFailuresInsteadOfSilentlyFallingBack() = runBlocking {
    for (errorCode in listOf(
      GenAiException.ErrorCode.NOT_ENOUGH_DISK_SPACE,
      GenAiException.ErrorCode.PER_APP_BATTERY_USE_QUOTA_EXCEEDED
    )) {
      val error = GenAiException(Exception("Preparation failed"), errorCode)
      val client = Client(FeatureStatus.DOWNLOADABLE, onDownload = { throw error })
      val result = runCatching {
        prepareGoogleVoiceTranscription(Locale.UK) { candidate, candidateMode ->
          assertEquals(Locale.UK, candidate)
          assertEquals(SpeechRecognizerOptions.Mode.MODE_ADVANCED, candidateMode)
          client
        }
      }
      assertEquals(error, result.exceptionOrNull())
      assertEquals(
        if (errorCode == GenAiException.ErrorCode.NOT_ENOUGH_DISK_SPACE) "storage" else "quota",
        voiceTranscriptionErrorCode(error, "preparation-failed")
      )
      assertTrue(client.closed)
    }
  }

  @Test
  fun cancellationClosesTheDownloadingClientWithoutStartingBasic() = runBlocking {
    val enteredDownload = CompletableDeferred<Unit>()
    val download = CompletableDeferred<Unit>()
    val client = Client(FeatureStatus.DOWNLOADABLE, onDownload = {
      enteredDownload.complete(Unit)
      download.await()
    })
    val job = launch {
      prepareGoogleVoiceTranscription(Locale.US) { _, candidateMode ->
        assertEquals(SpeechRecognizerOptions.Mode.MODE_ADVANCED, candidateMode)
        client
      }
    }
    enteredDownload.await()
    job.cancelAndJoin()
    assertTrue(client.closed)
    assertEquals(FeatureStatus.DOWNLOADABLE, client.status)
  }
}
