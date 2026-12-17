package expo.modules.t3voicetranscription

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import expo.modules.audio.AudioRecorder
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinitionBuilder
import expo.modules.kotlin.sharedobjects.SharedObject
import kotlinx.coroutines.CoroutineScope

private const val SILENCE_EVENT = "onRecordingSilence"
private const val NOTICE_CHANNEL_ID = "voice-recording-problems"

/** Next to the delivery (0x7600) and upload (0x7601) notifications of this module. */
private const val NOTICE_ID = 0x7602
private val ALARM_PATTERN = longArrayOf(0, 600, 250, 600, 250, 600)
private val NUDGE_PATTERN = longArrayOf(0, 90, 110, 90)

/** The silence watch of [T3VoiceTranscriptionModule], kept out of it so upstream syncs stay simple. */
internal class RecordingSilenceFeature(
  private val module: Module,
  private val scope: CoroutineScope
) {
  private var watch: RecordingSilenceWatch? = null

  private fun watch(context: Context) = watch ?: RecordingSilenceWatch(
    scope,
    AndroidSilenceSignals(context) { module.sendEvent(SILENCE_EVENT, it) }
  ).also { watch = it }

  /** Takes expo-audio's recorder or the on-device one; false for anything it cannot watch. */
  fun start(recorder: SharedObject): Boolean {
    val context = module.appContext.reactContext
    val source = context?.let { sourceFor(recorder, it.getSystemService(AudioManager::class.java)) }
    if (context == null || source == null) return false
    watch(context).start(source)
    return true
  }

  fun feed(level: Double?) {
    watch?.feed(level)
  }

  fun acknowledge() {
    watch?.acknowledge()
  }

  fun stop() {
    watch?.stop()
  }

  fun showNotice(channel: String, title: String, text: String) {
    module.appContext.reactContext?.let { showSilenceNotice(it, channel, title, text) }
  }

  fun hideNotice() {
    module.appContext.reactContext
      ?.getSystemService(NotificationManager::class.java)
      ?.cancel(NOTICE_ID)
  }

  private fun sourceFor(recorder: SharedObject, manager: AudioManager): SilenceSource? = when {
    recorder is AudioRecorder -> ExpoRecorderSource(recorder, manager)
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && recorder is LiveVoiceRecorder ->
      LiveRecorderSource(recorder)
    else -> null
  }
}

internal fun ModuleDefinitionBuilder.defineRecordingSilenceWatch(feature: RecordingSilenceFeature) {
  Events(SILENCE_EVENT)
  Function("watchRecordingSilence") { recorder: SharedObject -> feature.start(recorder) }
  Function("feedRecordingLevel") { level: Double? -> feature.feed(level) }
  Function("acknowledgeRecordingSilence") { feature.acknowledge() }
  Function("stopRecordingSilenceWatch") { feature.stop() }
  Function("showRecordingSilenceNotice") { channel: String, title: String, text: String ->
    feature.showNotice(channel, title, text)
  }
  Function("hideRecordingSilenceNotice") { feature.hideNotice() }
}

private fun Bundle.toRecordingInput(): RecordingInput? {
  val uid = getString("uid") ?: return null
  return RecordingInput(uid, getString("name").orEmpty(), getString("type").orEmpty())
}

private class ExpoRecorderSource(
  private val recorder: AudioRecorder,
  private val manager: AudioManager
) : SilenceSource {
  override fun readLevel(): Double? {
    val status = recorder.getAudioRecorderStatus()
    if (!status.getBoolean("isRecording") || !status.containsKey("metering")) return null
    return status.getDouble("metering")
  }

  override fun currentInput() = recorder.getCurrentInput(manager).toRecordingInput()

  override fun builtInInput() = recorder.getAvailableInputs(manager)
    .mapNotNull { it.toRecordingInput() }
    .firstOrNull { it.isBuiltIn }

  override suspend fun selectInput(uid: String) = recorder.setInput(uid, manager)
}

@androidx.annotation.RequiresApi(Build.VERSION_CODES.S)
private class LiveRecorderSource(private val recorder: LiveVoiceRecorder) : SilenceSource {
  override fun readLevel(): Double? {
    val status = recorder.status()
    return if (status["isRecording"] == true) status["metering"] as? Double else null
  }

  override fun currentInput() = recorder.currentInput()?.toRecordingInput()

  override fun builtInInput() = recorder.inputs()
    .mapNotNull { it.toRecordingInput() }
    .firstOrNull { it.isBuiltIn }

  override suspend fun selectInput(uid: String) = recorder.setInput(uid)
}

private class AndroidSilenceSignals(
  context: Context,
  private val send: (Map<String, Any?>) -> Unit
) : SilenceSignals {
  private val audio = context.getSystemService(AudioManager::class.java)
  private val vibrator: Vibrator? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      context.getSystemService(VibratorManager::class.java)?.defaultVibrator
    } else {
      context.getSystemService(Vibrator::class.java)
    }

  override fun isCaptureSilenced() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q &&
    audio.activeRecordingConfigurations.any { it.isClientSilenced }

  override fun alarm() = vibrate(ALARM_PATTERN)

  override fun nudge() = vibrate(NUDGE_PATTERN)

  override fun stopVibration() {
    vibrator?.cancel()
  }

  override fun emit(event: Map<String, Any?>) = send(event)

  /** Alarm usage, because Android drops ordinary vibrations from apps in the background. */
  private fun vibrate(pattern: LongArray) {
    val device = vibrator?.takeIf { it.hasVibrator() } ?: return
    try {
      when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> device.vibrate(
          VibrationEffect.createWaveform(pattern, -1),
          VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM)
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ->
          @Suppress("DEPRECATION")
          device.vibrate(
            VibrationEffect.createWaveform(pattern, -1),
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build()
          )
        else ->
          @Suppress("DEPRECATION")
          device.vibrate(pattern, -1)
      }
    } catch (_: SecurityException) {}
  }
}

/** Shown while the app is not on screen; the watch vibrates itself, so the channel stays quiet. */
private fun showSilenceNotice(context: Context, channel: String, title: String, text: String) {
  val manager = context.getSystemService(NotificationManager::class.java)
  val builder =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(
        NotificationChannel(NOTICE_CHANNEL_ID, channel, NotificationManager.IMPORTANCE_HIGH).apply {
          setSound(null, null)
          enableVibration(false)
        }
      )
      Notification.Builder(context, NOTICE_CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context).setPriority(Notification.PRIORITY_HIGH)
    }
  val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
  val notification = builder
    .setSmallIcon(context.applicationInfo.icon)
    .setContentTitle(title)
    .setContentText(text)
    .setStyle(Notification.BigTextStyle().bigText(text))
    .setCategory(Notification.CATEGORY_ERROR)
    .setAutoCancel(true)
    .apply {
      if (launch != null) {
        setContentIntent(
          PendingIntent.getActivity(context, 1, launch, PendingIntent.FLAG_IMMUTABLE)
        )
      }
    }
    .build()
  try {
    manager.notify(NOTICE_ID, notification)
  } catch (_: SecurityException) {
    // Notifications are off for the app; the vibration still reaches the user.
  }
}
