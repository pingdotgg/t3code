package expo.modules.t3voicetranscription

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * A working microphone never reads exactly zero: even a quiet room leaves noise in the lowest
 * bits. A muted capture (Android silencing the app, a Bluetooth microphone sending nothing)
 * reads digital zero, so anything at or below one LSB counts as no sound.
 */
internal const val SILENCE_LEVEL_DB = -90.0

internal enum class SilenceChange { SILENT, SOUND }

/** Decides from metering levels when a recording has no sound and when sound comes back. */
internal class SilenceDetector(
  private val startGraceMs: Long = 3_000,
  private val dropoutMs: Long = 8_000
) {
  private var armedAt: Long? = null
  private var lastSoundAt: Long? = null
  private var paused = false
  var silent = false
    private set

  /** When the current stretch without sound began. */
  val quietSince: Long? get() = lastSoundAt ?: armedAt

  /** A new input gets the start grace again; a running alert stays until sound arrives. */
  fun arm(now: Long) {
    armedAt = now
    lastSoundAt = null
    paused = false
  }

  fun reset(now: Long) {
    arm(now)
    silent = false
  }

  /** [level] is null while the recorder is not capturing, for example paused for a call. */
  fun observe(level: Double?, now: Long): SilenceChange? = when {
    armedAt == null -> null
    level == null -> {
      paused = true
      null
    }
    else -> {
      if (paused) arm(now)
      if (level > SILENCE_LEVEL_DB) heard(now) else quiet(now)
    }
  }

  private fun heard(now: Long): SilenceChange? {
    lastSoundAt = now
    if (!silent) return null
    silent = false
    return SilenceChange.SOUND
  }

  private fun quiet(now: Long): SilenceChange? {
    val since = lastSoundAt
    val limit = if (since == null) startGraceMs else dropoutMs
    if (silent || now - (since ?: requireNotNull(armedAt)) < limit) return null
    silent = true
    return SilenceChange.SILENT
  }
}

internal data class RecordingInput(val uid: String, val name: String, val type: String) {
  val isBuiltIn: Boolean get() = type == "MicrophoneBuiltIn"

  fun toMap() = mapOf("uid" to uid, "name" to name, "type" to type)
}

/** The recorder being watched. */
internal interface SilenceSource {
  /** Loudest level in dBFS since the last read, or null while not capturing. */
  fun readLevel(): Double?
  fun currentInput(): RecordingInput?
  fun builtInInput(): RecordingInput?
  suspend fun selectInput(uid: String)
}

/** What the watch does to the phone and the app. */
internal interface SilenceSignals {
  /** Whether Android currently delivers silence to a recording app (another app, a call, a privacy toggle). */
  fun isCaptureSilenced(): Boolean
  fun alarm()
  fun nudge()
  fun stopVibration()
  fun emit(event: Map<String, Any?>)
}

/**
 * Watches one recording at a time and runs natively, because JS timers stop while the screen is
 * off and that is when a silent recording goes unnoticed. A silent external microphone falls
 * back to the phone's own once; when that fails or does not apply, the phone vibrates like an
 * alarm until the user acknowledges, the recording ends or sound comes back.
 */
internal class RecordingSilenceWatch(
  private val scope: CoroutineScope,
  private val signals: SilenceSignals,
  private val clock: () -> Long = System::currentTimeMillis
) {
  private val lock = Any()
  private var job: Job? = null
  private var source: SilenceSource? = null
  private val detector = SilenceDetector()
  private var input: RecordingInput? = null
  private var inputCheckedAt: Long? = null
  private var lastFeedAt: Long? = null
  private var fallbackTried = false
  private var switchedFrom: RecordingInput? = null
  private var gapStartedAt: Long? = null
  private var alerting = false
  private var acknowledged = false
  private var alarmedAt = 0L

  fun start(recorder: SilenceSource) {
    stop()
    synchronized(lock) {
      source = recorder
      detector.reset(clock())
      job = scope.launch {
        while (isActive) {
          delay(TICK_MS)
          tick()
        }
      }
    }
  }

  /** Levels JS reads anyway for the waveform; reading them here too would reset MediaRecorder's peak. */
  fun feed(level: Double?) {
    synchronized(lock) {
      if (source == null) return
      val now = clock()
      lastFeedAt = now
      observe(level, now)
    }
  }

  fun acknowledge() {
    synchronized(lock) {
      if (!alerting) return
      acknowledged = true
      signals.stopVibration()
    }
  }

  fun stop(): Unit = synchronized(lock) {
    job?.cancel()
    job = null
    if (alerting) signals.stopVibration()
    source = null
    input = null
    inputCheckedAt = null
    lastFeedAt = null
    fallbackTried = false
    switchedFrom = null
    gapStartedAt = null
    alerting = false
    acknowledged = false
  }

  internal fun tick() {
    synchronized(lock) { tickLocked() }
  }

  private fun tickLocked() {
    val recorder = source ?: return
    val now = clock()
    if (inputCheckedAt.let { it == null || now - it >= INPUT_CHECK_MS }) {
      inputCheckedAt = now
      val current = runCatching { recorder.currentInput() }.getOrNull()
      if (current != null && current.uid != input?.uid) {
        input = current
        detector.arm(now)
      }
    }
    if (lastFeedAt.let { it == null || now - it > FEED_STALE_MS }) {
      observe(runCatching { recorder.readLevel() }.getOrNull(), now)
    }
    if (alerting && !acknowledged && now - alarmedAt >= ALARM_REPEAT_MS) {
      alarmedAt = now
      signals.alarm()
    }
  }

  private fun observe(level: Double?, now: Long) {
    val change = detector.observe(level, now)
    if (level != null && level > SILENCE_LEVEL_DB) switchedFrom?.let { onFallbackWorked(it, now) }
    when (change) {
      SilenceChange.SILENT -> onSilent(now)
      SilenceChange.SOUND -> onSound(now)
      null -> {}
    }
  }

  private fun onSilent(now: Long) {
    if (gapStartedAt == null) gapStartedAt = detector.quietSince ?: now
    if (signals.isCaptureSilenced()) {
      alert("blocked", now)
      return
    }
    val fallback = fallback()
    if (fallback == null) alert("no-sound", now) else switchTo(fallback, now)
  }

  /** The phone's own microphone, tried once per recording when an external one goes silent. */
  private fun fallback(): RecordingInput? {
    val current = input
    if (fallbackTried || current == null || current.isBuiltIn) return null
    return source?.let { runCatching { it.builtInInput() }.getOrNull() }
  }

  private fun switchTo(fallback: RecordingInput, now: Long) {
    val recorder = source ?: return
    fallbackTried = true
    switchedFrom = input
    detector.reset(now)
    scope.launch {
      // A failed switch leaves the input silent, so the detector raises the alarm on its own.
      if (runCatching { recorder.selectInput(fallback.uid) }.isFailure) {
        synchronized(lock) { if (source === recorder) switchedFrom = null }
      }
    }
  }

  private fun onFallbackWorked(from: RecordingInput, now: Long) {
    switchedFrom = null
    signals.nudge()
    signals.emit(
      mapOf(
        "state" to "switched",
        "from" to from.toMap(),
        "missingMs" to (now - (gapStartedAt ?: now)).toDouble()
      )
    )
    gapStartedAt = null
  }

  private fun onSound(now: Long) {
    if (!alerting) return
    alerting = false
    acknowledged = false
    signals.stopVibration()
    signals.nudge()
    signals.emit(
      mapOf("state" to "sound", "missingMs" to (now - (gapStartedAt ?: now)).toDouble())
    )
    gapStartedAt = null
  }

  private fun alert(reason: String, now: Long) {
    alerting = true
    acknowledged = false
    alarmedAt = now
    signals.alarm()
    signals.emit(mapOf("state" to "silent", "reason" to reason, "input" to input?.toMap()))
  }

  private companion object {
    const val TICK_MS = 250L
    const val INPUT_CHECK_MS = 1_000L

    /** JS samples every 80 ms while its timers run; past this it is paused and the watch reads itself. */
    const val FEED_STALE_MS = 500L
    const val ALARM_REPEAT_MS = 20_000L
  }
}
