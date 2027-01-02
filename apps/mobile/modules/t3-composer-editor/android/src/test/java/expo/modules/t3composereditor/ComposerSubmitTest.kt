package expo.modules.t3composereditor

import android.text.InputType
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.InputDeviceBuilder
import org.robolectric.shadows.ShadowSystemClock

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class ComposerSubmitTest {
  private val sends = mutableListOf<Boolean>()
  private val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication()).apply {
    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
    submitEnabled = true
    submitListener = { alternate -> sends += alternate }
  }

  private fun keyboard(id: Int, type: Int = InputDevice.KEYBOARD_TYPE_ALPHABETIC): InputDevice =
    InputDeviceBuilder.newBuilder()
      .setId(id)
      .setSources(InputDevice.SOURCE_KEYBOARD)
      .setKeyboardType(type)
      .build()

  private fun pressReturn(
    metaState: Int = 0,
    device: InputDevice = keyboard(1),
    repeatCount: Int = 0,
    flags: Int = 0
  ) {
    editor.onKeyDown(KeyEvent.KEYCODE_ENTER, returnEvent(metaState, device, repeatCount, flags))
  }

  private fun returnEvent(
    metaState: Int = 0,
    device: InputDevice = keyboard(1),
    repeatCount: Int = 0,
    flags: Int = 0,
    action: Int = KeyEvent.ACTION_DOWN
  ): KeyEvent {
    val event = KeyEvent(
      0,
      0,
      action,
      KeyEvent.KEYCODE_ENTER,
      repeatCount,
      metaState,
      device.id,
      0,
      flags,
    )
    // Robolectric's getDevice() reads the event's shadow, not the InputManager device list.
    shadowOf(event).setDevice(device)
    return event
  }

  @Test
  fun sendBehaviorSendsOnReturnAndInsertsANewlineOnShiftReturn() {
    pressReturn()
    pressReturn(KeyEvent.META_CTRL_ON or KeyEvent.META_CTRL_LEFT_ON)
    pressReturn(KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON)

    assertEquals(listOf(false, true), sends)
    assertEquals("\n", editor.text.toString())
  }

  @Test
  fun newlineBehaviorSendsOnlyWithCtrl() {
    editor.returnSends = false

    pressReturn()
    pressReturn(KeyEvent.META_CTRL_ON)
    pressReturn(KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON)

    assertEquals(listOf(false, true), sends)
    assertEquals("\n", editor.text.toString())
  }

  @Test
  fun onScreenKeyboardReturnInsertsANewline() {
    pressReturn(
      device = keyboard(KeyCharacterMap.VIRTUAL_KEYBOARD),
      flags = KeyEvent.FLAG_SOFT_KEYBOARD
    )
    // Some IMEs send device 0, the phone's key-only built-in "keyboard", without FLAG_SOFT_KEYBOARD.
    pressReturn(device = keyboard(0, InputDevice.KEYBOARD_TYPE_NON_ALPHABETIC))

    assertEquals(emptyList<Boolean>(), sends)
    assertEquals("\n\n", editor.text.toString())
  }

  private fun pressOnScreenReturn() = pressReturn(
    device = keyboard(KeyCharacterMap.VIRTUAL_KEYBOARD),
    flags = KeyEvent.FLAG_SOFT_KEYBOARD
  )

  private fun releaseHardwareReturn() {
    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent(action = KeyEvent.ACTION_UP))
  }

  // Samsung Keyboard takes the hardware Return and sends it back from the virtual keyboard
  // before the key is released.
  private fun pressReturnThroughKeyboardApp(metaState: Int = 0, repeatCount: Int = 0) {
    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent(metaState, repeatCount = repeatCount))
    pressOnScreenReturn()
    releaseHardwareReturn()
  }

  @Test
  fun hardwareReturnSentBackByTheKeyboardAppSends() {
    pressReturnThroughKeyboardApp()
    pressReturnThroughKeyboardApp(repeatCount = 1)
    pressReturnThroughKeyboardApp(KeyEvent.META_SHIFT_ON or KeyEvent.META_SHIFT_LEFT_ON)

    assertEquals(listOf(false), sends)
    assertEquals("\n", editor.text.toString())
  }

  @Test
  fun hardwareReturnSentBackSlowlyOrJustAfterReleaseSends() {
    // A slow keyboard app: the key is still down, however long the resend takes.
    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent())
    ShadowSystemClock.advanceBy(Duration.ofSeconds(1))
    pressOnScreenReturn()
    releaseHardwareReturn()

    // The resend lost the race with the key-up of a Return held for a while.
    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent())
    ShadowSystemClock.advanceBy(Duration.ofMillis(150))
    releaseHardwareReturn()
    ShadowSystemClock.advanceBy(Duration.ofMillis(20))
    pressOnScreenReturn()

    assertEquals(listOf(false, false), sends)
    assertEquals("", editor.text.toString())
  }

  @Test
  fun onScreenReturnAfterAHardwareReturnTheKeyboardAppKeptInsertsANewline() {
    // The keyboard app kept the hardware Return, to commit a composition for example.
    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent())
    ShadowSystemClock.advanceBy(Duration.ofMillis(5))
    releaseHardwareReturn()
    ShadowSystemClock.advanceBy(Duration.ofMillis(150))
    pressOnScreenReturn()

    assertEquals(emptyList<Boolean>(), sends)
    assertEquals("\n", editor.text.toString())
  }

  @Test
  fun hardwareReturnStillDownWhenFocusLeavesDoesNotSendLater() {
    // The key-ups went to whatever took focus, so the composer never saw them.
    editor.requestFocus()
    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent())
    editor.clearFocus()
    pressOnScreenReturn()

    editor.onKeyPreIme(KeyEvent.KEYCODE_ENTER, returnEvent())
    editor.onWindowFocusChanged(false)
    pressOnScreenReturn()

    assertEquals(emptyList<Boolean>(), sends)
    assertEquals("\n\n", editor.text.toString())
  }

  @Test
  fun heldReturnSendsOnce() {
    pressReturn()
    pressReturn(repeatCount = 1)
    pressReturn(repeatCount = 2)

    assertEquals(listOf(false), sends)
    assertEquals("", editor.text.toString())
  }

  @Test
  fun returnNeverSendsFromAComposerThatCannotSubmit() {
    editor.submitEnabled = false
    pressReturn()
    editor.submitEnabled = true

    editor.readOnly = true
    pressReturn()

    assertEquals(emptyList<Boolean>(), sends)
  }
}
