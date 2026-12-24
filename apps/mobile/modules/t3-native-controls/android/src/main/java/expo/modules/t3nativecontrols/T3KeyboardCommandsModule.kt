package expo.modules.t3nativecontrols

import android.content.Context
import android.view.KeyEvent
import android.view.Window
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

// Mirrored in answerSubmitKey.ts.
private const val ANSWER_SUBMIT_NATIVE_ID_PREFIX = "submitAnswersOnEnter:"

class T3KeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView::class) {
      Prop("enabledCommands") { view: T3KeyboardCommandsView, commands: List<String> ->
        view.enabledCommands = commands.toSet()
      }
      Events("onCommand", "onAnswerSubmit")
    }
  }
}

class T3KeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  private val onAnswerSubmit by EventDispatcher()
  var enabledCommands = emptySet<String>()
  private val jumpModifier = JumpModifierTracker { held ->
    if (held && !enabledCommands.contains("thread.jump.1")) return@JumpModifierTracker false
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
    val capture = KeyCaptureCallback(current) { submitAnswers(it) || handleKeyEvent(it) }
    window.callback = capture
    keyCapture = capture
  }

  private fun handleKeyEvent(event: KeyEvent): Boolean {
    jumpModifier.onKeyEvent(event)
    val command = commandFor(event)?.takeIf { enabledCommands.contains(it) } ?: return false
    onCommand(mapOf("command" to command))
    return true
  }

  // Android would click the focused option on Enter, which unticks it. The press and its repeats
  // are taken too, so a release alone never clicks.
  private fun submitAnswers(event: KeyEvent): Boolean {
    val plainEnter =
      (event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) &&
        event.hasNoModifiers()
    val focused = if (plainEnter) appContext.currentActivity?.currentFocus else null
    val nativeId =
      (focused?.getTag(com.facebook.react.R.id.view_tag_native_id) as? String)
        ?.takeIf { it.startsWith(ANSWER_SUBMIT_NATIVE_ID_PREFIX) }
    if (nativeId != null && event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
      onAnswerSubmit(mapOf("nativeId" to nativeId))
    }
    return nativeId != null
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) installKeyCapture()
    // A release while another window has focus never arrives.
    if (!hasWindowFocus) jumpModifier.release()
  }

  private fun commandFor(event: KeyEvent): String? {
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0 || !event.isCtrlPressed) {
      return null
    }
    return when {
      event.keyCode == KeyEvent.KEYCODE_C && event.isShiftPressed && !event.isAltPressed ->
        "copyThreadReference"
      event.keyCode == KeyEvent.KEYCODE_H && event.isShiftPressed && !event.isAltPressed ->
        "cycleHost"
      event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 &&
        !event.isShiftPressed && !event.isAltPressed ->
        "thread.jump.${event.keyCode - KeyEvent.KEYCODE_1 + 1}"
      else -> null
    }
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
