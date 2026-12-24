package expo.modules.t3nativecontrols

import android.content.Context
import android.view.KeyEvent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class T3EnterKeyModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3EnterKey")

    View(T3EnterKeyView::class) {
      Events("onEnter")
    }
  }
}

/** Takes plain Enter from the focused control inside it, which Android would click. */
class T3EnterKeyView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onEnter by EventDispatcher()

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val plainEnter =
      (event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) &&
        event.hasNoModifiers()
    if (!plainEnter) return super.dispatchKeyEvent(event)
    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
      onEnter(emptyMap<String, Any>())
    }
    // The release is taken too: it is what clicks the control.
    return true
  }
}
