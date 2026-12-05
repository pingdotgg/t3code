package expo.modules.t3nativecontrols

import android.content.Context
import android.os.Build
import android.view.KeyEvent
import android.view.View
import android.widget.EditText
import com.facebook.react.R as ReactR
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3KeyboardCommandsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView::class) {
      Prop("enabledCommands") { view: T3KeyboardCommandsView, commands: List<String> ->
        view.enabledCommands = commands.toSet()
      }
      Events("onCommand")
    }
  }
}

class T3KeyboardCommandsView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  private val onCommand by EventDispatcher()
  private var restoreRailFocus: (() -> Unit)? = null
  var enabledCommands = emptySet<String>()
    set(value) {
      val hadPresetRail = field.contains("modelPresetConfirm")
      field = value
      val hasPresetRail = field.contains("modelPresetConfirm")
      if (hasPresetRail != hadPresetRail) {
        if (hasPresetRail && rootView.findFocus() == null) {
          restoreRailFocus = focusForRail()
        } else if (!hasPresetRail) {
          restoreRailFocus?.invoke()
          restoreRailFocus = null
        }
      }
    }

  private fun focusForRail(): () -> Unit {
    val wasFocusableInTouchMode = isFocusableInTouchMode
    val wasFocusable = isFocusable
    val focusability = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) getFocusable() else null
    isFocusableInTouchMode = true
    requestFocus()
    return {
      isFocusableInTouchMode = wasFocusableInTouchMode
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusability != null) {
        setFocusable(focusability)
      } else {
        isFocusable = wasFocusable
      }
      if (isFocused) clearFocus()
    }
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val command = commandFor(event)?.takeIf { enabledCommands.contains(it) }
    if (command != null) onCommand(mapOf("command" to command))
    return command != null || super.dispatchKeyEvent(event)
  }

  private fun commandFor(event: KeyEvent): String? {
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) return null
    if (
      enabledCommands.contains("modelPresetConfirm") &&
      event.hasNoModifiers() &&
      (event.flags and KeyEvent.FLAG_SOFT_KEYBOARD) == 0
    ) {
      val focused = findFocus()
      val editing = focused is EditText || focused?.onCheckIsTextEditor() == true
      if (event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) {
        // Let the composer editor's own hardware Return handler confirm while it holds focus.
        return "modelPresetConfirm".takeUnless { editing || (focused !== this && focused?.isClickable == true) }
      }

      val navigation = when (event.keyCode) {
        KeyEvent.KEYCODE_DPAD_DOWN -> "paletteNext"
        KeyEvent.KEYCODE_DPAD_UP -> "palettePrevious"
        KeyEvent.KEYCODE_ESCAPE -> "paletteDismiss"
        else -> return null
      }
      return navigation.takeIf { !editing || focused?.ownsPresetRail() == true }
    }
    if (!event.isCtrlPressed) return null
    return when {
      event.keyCode == KeyEvent.KEYCODE_C && event.isShiftPressed && !event.isAltPressed ->
        "copyThreadReference"
      event.keyCode == KeyEvent.KEYCODE_H && event.isShiftPressed && !event.isAltPressed ->
        "cycleHost"
      else -> null
    }
  }

  private fun View.ownsPresetRail(): Boolean =
    generateSequence(this) { it.parent as? View }
      .any { it.getTag(ReactR.id.view_tag_native_id) == "model-preset-rail-composer" }
}
