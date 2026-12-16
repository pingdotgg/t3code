package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridMenuButton
private constructor(
  override val nativeState: ViewState,
) : HybridMenuButtonSpec(), NativeView, ViewOperations by nativeState {
  override var items: Array<NavigationFilter> = emptyArray()

  override var accessibilityTitle: String = ""
    set(value) {
      field = value
      nativeState.view.contentDescription = value.ifEmpty { null }
    }

  override var opensOnLongPress: Boolean = false

  private var onSelectListener: Callback<(id: String) -> Unit>? = null
  private var onPressListener: Callback<() -> Unit>? = null

  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) {
    onSelectListener = listener
  }

  override fun setOnPress(listener: Callback<() -> Unit>?) {
    onPressListener = listener
  }

  private var drag: MenuButtonDrag? = null

  override fun setOnDrag(listener: Callback<(GestureRecognizerState, Double, Double) -> Unit>?) {
    val view = nativeState.view
    drag?.cancel()
    drag = listener?.let { MenuButtonDrag(view, it) }
    view.setOnTouchListener(drag)
  }

  private fun showPopup() {
    val sections = filterMenuSections(items.toList())
    val view = nativeState.view
    val menu = T3Menu.show(view, sections, onDismiss = { feedback.open = false }) { id ->
      onSelectListener?.callAndForget(id)
    }
    if (menu != null) feedback.open = true
  }

  private val feedback = MenuTriggerFeedback(nativeState.view)

  init {
    nativeState.bind(this)
    val view = nativeState.view
    view.isClickable = true
    view.isLongClickable = true
    view.foreground = feedback.drawable
    view.setOnClickListener {
      if (opensOnLongPress) {
        onPressListener?.callAndForget()
      } else {
        showPopup()
      }
    }
    view.setOnLongClickListener {
      if (opensOnLongPress && items.isNotEmpty()) {
        showPopup()
        true
      } else {
        false
      }
    }
  }

  companion object : HybridMenuButtonSpec.Companion {
    override fun constructor(): HybridMenuButton {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridMenuButton(ViewState(view))
    }
  }
}
