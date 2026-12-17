package expo.modules.t3voicetranscription

import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The watch is the only thing that notices a mute microphone while the screen is off, so these
 * pin what reaches the user: when the phone vibrates, when it switches microphones, and when the
 * alarm ends.
 */
class RecordingSilenceWatchTest {
  private val phone = RecordingInput("android:15:Phone", "Phone", "MicrophoneBuiltIn")
  private val watchMic = RecordingInput("android:7:AA:BB", "Galaxy Watch", "BluetoothSCO")

  private inner class Source(var input: RecordingInput) : SilenceSource {
    var level: Double? = -160.0
    var reads = 0
    val selected = mutableListOf<String>()
    override fun readLevel(): Double? {
      reads++
      return level
    }
    override fun currentInput() = input
    override fun builtInInput() = phone
    override suspend fun selectInput(uid: String) {
      selected += uid
      input = phone
    }
  }

  private class Signals : SilenceSignals {
    var silenced = false
    var alarms = 0
    var nudges = 0
    val events = mutableListOf<Map<String, Any?>>()
    override fun isCaptureSilenced() = silenced
    override fun alarm() {
      alarms++
    }
    override fun nudge() {
      nudges++
    }
    override fun stopVibration() = Unit
    override fun emit(event: Map<String, Any?>) {
      events += event
    }
  }

  private fun TestScope.watch(signals: Signals) =
    RecordingSilenceWatch(backgroundScope, signals) { testScheduler.currentTime }

  @Test fun aSilentPhoneMicrophoneAlarmsUntilAcknowledgedAndClearsWhenSoundReturns() = runTest {
    val signals = Signals()
    val source = Source(phone)
    val watch = watch(signals)
    watch.start(source)

    advanceTimeBy(2_500)
    assertEquals(0, signals.alarms)
    advanceTimeBy(2_000)
    assertEquals(1, signals.alarms)
    assertEquals("silent", signals.events.single()["state"])
    assertEquals("no-sound", signals.events.single()["reason"])

    advanceTimeBy(20_000)
    assertEquals(2, signals.alarms)
    watch.acknowledge()
    advanceTimeBy(60_000)
    assertEquals(2, signals.alarms)

    source.level = -52.0
    advanceTimeBy(500)
    assertEquals("sound", signals.events.last()["state"])
    assertTrue((signals.events.last()["missingMs"] as Double) > 80_000)
    assertEquals(1, signals.nudges)
    watch.stop()
  }

  @Test fun aSilentBluetoothMicrophoneFallsBackToThePhoneOnce() = runTest {
    val signals = Signals()
    val source = Source(watchMic)
    val watch = watch(signals)
    watch.start(source)

    advanceTimeBy(4_500)
    runCurrent()
    assertEquals(listOf(phone.uid), source.selected)
    assertEquals(0, signals.alarms)

    source.level = -48.0
    advanceTimeBy(500)
    val switched = signals.events.single()
    assertEquals("switched", switched["state"])
    assertEquals(watchMic.toMap(), switched["from"])
    assertEquals(1, signals.nudges)

    source.level = -160.0
    advanceTimeBy(9_000)
    assertEquals(1, signals.alarms)
    assertEquals(listOf(phone.uid), source.selected)
    watch.stop()
  }

  @Test fun aMicrophoneAndroidSilencesIsReportedAsBlockedWithoutSwitching() = runTest {
    val signals = Signals().apply { silenced = true }
    val source = Source(watchMic)
    watch(signals).start(source)

    advanceTimeBy(4_500)
    assertEquals("blocked", signals.events.single()["reason"])
    assertTrue(source.selected.isEmpty())
  }

  @Test fun levelsFromJsKeepTheWatchFromReadingTheRecorder() = runTest {
    val signals = Signals()
    val source = Source(phone)
    val watch = watch(signals)
    watch.start(source)

    repeat(50) {
      watch.feed(-40.0)
      advanceTimeBy(80)
    }
    assertEquals(0, source.reads)

    advanceTimeBy(9_000)
    assertTrue(source.reads > 0)
    assertEquals(1, signals.alarms)
    watch.stop()
  }

  @Test fun aPausedRecorderIsNotSilent() = runTest {
    val signals = Signals()
    val source = Source(phone).apply { level = null }
    val watch = watch(signals)
    watch.start(source)

    advanceTimeBy(30_000)
    source.level = -160.0
    advanceTimeBy(2_000)
    assertEquals(0, signals.alarms)
    watch.stop()
  }
}
