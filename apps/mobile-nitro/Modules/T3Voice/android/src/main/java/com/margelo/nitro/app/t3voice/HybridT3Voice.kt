package com.margelo.nitro.app.t3voice

import com.margelo.nitro.core.Promise

// Dictation is iOS-only in the trial: the microphone reads as denied, so the composer hides it.
class HybridT3Voice : HybridT3VoiceSpec() {
  override fun microphonePermission(): String = "denied"

  override fun requestMicrophonePermission(): Promise<Boolean> = Promise.resolved(false)

  override fun prepareRecording(): Promise<String> = Promise.rejected(unsupported())

  override fun startRecording(maxSeconds: Double) = throw unsupported()

  override fun stopRecording(): Promise<Unit> = Promise.resolved(Unit)

  override fun sampleRecording(): VoiceRecordingSample? = null

  override fun releaseRecording(): Promise<Unit> = Promise.resolved(Unit)

  override fun deleteRecording(path: String) = Unit

  override fun isAppleSpeechAvailable(): Boolean = false

  override fun preferredLocales(): Array<String> = emptyArray()

  override fun prepareAppleSpeech(locale: String): Promise<String?> = Promise.resolved(null)

  override fun transcribeWithAppleSpeech(path: String, locale: String): Promise<String> =
    Promise.rejected(unsupported())

  private fun unsupported() = UnsupportedOperationException("Dictation is not implemented on Android yet")

  companion object : HybridT3VoiceSpec.Companion {
    override fun constructor() = HybridT3Voice()
  }
}
