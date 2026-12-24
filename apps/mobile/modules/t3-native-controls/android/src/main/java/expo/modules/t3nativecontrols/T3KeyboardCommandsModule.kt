package expo.modules.t3nativecontrols

import android.content.Context
import android.view.KeyEvent
import android.view.Window
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3KeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView::class) {
      Prop("shortcuts") { view: T3KeyboardCommandsView, shortcuts: List<T3KeyboardShortcut> ->
        view.shortcuts = shortcuts
      }
      Prop("recording") { view: T3KeyboardCommandsView, recording: Boolean ->
        view.recording = recording
      }
      Events("onCommand", "onRecordKey")
    }
  }
}

/** One of the app's enabled shortcuts; `mod` is Ctrl or Meta. */
class T3KeyboardShortcut : Record {
  @Field var command: String = ""

  @Field var title: String = ""

  @Field var key: String = ""

  @Field var mod: Boolean = false

  @Field var ctrl: Boolean = false

  @Field var shift: Boolean = false

  @Field var alt: Boolean = false
}

class T3KeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  private val onRecordKey by EventDispatcher()
  var shortcuts = emptyList<T3KeyboardShortcut>()

  /** Reports the next keys to JS, which has cleared the shortcuts meanwhile. */
  var recording = false
  private val jumpModifier = JumpModifierTracker { held ->
    if (held && shortcuts.none { it.command == "thread.jump.1" }) return@JumpModifierTracker false
    onCommand(mapOf("command" to if (held) "threadJumpHold" else "threadJumpRelease"))
    true
  }

  private var keyCapture: KeyCaptureCallback? = null

  // Keys reach views only along the focus path, and often nothing is focused, so capture them
  // where the activity's window receives them.
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    installKeyCapture()
  }

  override fun onDetachedFromWindow() {
    keyCapture?.let { capture ->
      capture.detach()
      val window = appContext.currentActivity?.window
      if (window?.callback === capture) window.callback = capture.base
    }
    keyCapture = null
    super.onDetachedFromWindow()
  }

  // The activity can still be unknown at attach, and other code may swap the window callback, so
  // this runs again whenever the window gains focus.
  private fun installKeyCapture() {
    val window = appContext.currentActivity?.window
    val current = window?.callback
    if (window == null || current == null || current === keyCapture) return
    keyCapture?.detach()
    keyCapture = KeyCaptureCallback(current, ::handleKeyEvent).also { window.callback = it }
  }

  private fun handleKeyEvent(event: KeyEvent): Boolean {
    jumpModifier.onKeyEvent(event)
    val pressed = event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0
    val key = (if (pressed) keyName(event) else null) ?: return false
    return if (recording) recordKey(key, event) else runShortcut(key, event)
  }

  private fun recordKey(key: String, event: KeyEvent): Boolean {
    onRecordKey(
      mapOf(
        "key" to key,
        "mod" to (event.isCtrlPressed || event.isMetaPressed),
        "ctrl" to false,
        "shift" to event.isShiftPressed,
        "alt" to event.isAltPressed
      )
    )
    return true
  }

  private fun runShortcut(key: String, event: KeyEvent): Boolean {
    val mod = event.isCtrlPressed || event.isMetaPressed
    val shortcut = shortcuts.firstOrNull {
      it.key == key && (it.mod || it.ctrl) == mod && it.shift == event.isShiftPressed &&
        it.alt == event.isAltPressed
    } ?: return false
    onCommand(mapOf("command" to shortcut.command))
    return true
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) installKeyCapture()
    // A release while another window has focus never arrives.
    if (!hasWindowFocus) jumpModifier.release()
  }

  /** The key's name in a saved shortcut, or null for a modifier and keys with no character. */
  private fun keyName(event: KeyEvent): String? =
    when (event.keyCode) {
      KeyEvent.KEYCODE_DPAD_UP -> "arrowup"
      KeyEvent.KEYCODE_DPAD_DOWN -> "arrowdown"
      KeyEvent.KEYCODE_DPAD_LEFT -> "arrowleft"
      KeyEvent.KEYCODE_DPAD_RIGHT -> "arrowright"
      KeyEvent.KEYCODE_ESCAPE -> "escape"
      KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "enter"
      KeyEvent.KEYCODE_TAB -> "tab"
      KeyEvent.KEYCODE_DEL -> "backspace"
      // By position, as AZERTY types these digits only with Shift.
      in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 -> (event.keyCode - KeyEvent.KEYCODE_0).toString()
      // Without modifiers, so Ctrl and Shift leave the key's own character.
      else -> event.getUnicodeChar(0).takeIf { it >= 0x20 }?.toChar()?.lowercase()
    }
}

/**
 * Tracks Ctrl held on its own, for the thread jump hints. [report] returns whether it reported a
 * hold, so a release is only reported after one.
 */
class JumpModifierTracker(private val report: (held: Boolean) -> Boolean) {
  private var reported = false

  fun onKeyEvent(event: KeyEvent) {
    val down = event.action == KeyEvent.ACTION_DOWN
    val ctrlKey = isCtrlKey(event.keyCode)
    val ctrlAlone = isCtrlAlone(event, ctrlKey)
    when {
      down && ctrlKey && ctrlAlone -> {
        if (!reported) reported = report(true)
      }
      // A digit keeps the hints for the next jump; any other key makes this another shortcut.
      down && ctrlAlone && event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {}
      down || ctrlKey -> release()
    }
  }

  private fun isCtrlKey(keyCode: Int) =
    keyCode == KeyEvent.KEYCODE_CTRL_LEFT || keyCode == KeyEvent.KEYCODE_CTRL_RIGHT

  // The Ctrl key's own press may not carry the Ctrl meta state yet.
  private fun isCtrlAlone(event: KeyEvent, ctrlKey: Boolean) =
    (event.isCtrlPressed || ctrlKey) &&
      !event.isShiftPressed &&
      !event.isAltPressed &&
      !event.isMetaPressed

  fun release() {
    if (!reported) return
    reported = false
    report(false)
  }
}

/** Hands each key to [onKey] first, then to the window callback it wraps. */
class KeyCaptureCallback(
  val base: Window.Callback,
  onKey: (KeyEvent) -> Boolean
) : Window.Callback by base {
  private var onKey: ((KeyEvent) -> Boolean)? = onKey

  // Another callback may have wrapped this one, so a detached view stops capturing in place.
  fun detach() {
    onKey = null
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean =
    onKey?.invoke(event) == true || base.dispatchKeyEvent(event)
}
