package expo.modules.t3nativecontrols

import android.content.Context
import android.view.View
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

class T3SelectionScrollGuardModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3SelectionScrollGuard")
    View(T3SelectionScrollGuardView::class) {}
  }
}

/**
 * A long press focuses selectable text, and scroll views move a focused child into view at once.
 * Under a still finger that reads as a drag and extends the selection, so touch focus in here keeps
 * the scroll position. Keyboard focus still scrolls.
 */
class T3SelectionScrollGuardView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  init {
    clipChildren = false
  }

  override fun requestChildFocus(child: View, focused: View?) {
    val offsets = if (isInTouchMode) {
      generateSequence(parent as? View) { it.parent as? View }.map { it to it.scrollY }.toList()
    } else {
      emptyList()
    }
    super.requestChildFocus(child, focused)
    for ((view, y) in offsets) if (view.scrollY != y) view.scrollTo(view.scrollX, y)
  }
}
