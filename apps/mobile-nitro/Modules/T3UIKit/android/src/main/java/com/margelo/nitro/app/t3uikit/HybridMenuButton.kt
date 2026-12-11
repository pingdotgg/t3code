package com.margelo.nitro.app.t3uikit

import android.view.Menu
import android.widget.Button
import android.widget.PopupMenu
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
    set(value) {
      field = value
      nativeState.view.isLongClickable = opensOnLongPress && value.isNotEmpty()
    }

  override var accessibilityTitle: String = ""
    set(value) {
      field = value
      nativeState.view.contentDescription = value.ifEmpty { null }
    }

  override var opensOnLongPress: Boolean = false
    set(value) {
      field = value
      nativeState.view.isLongClickable = value && items.isNotEmpty()
    }

  private var onSelectListener: Callback<(id: String) -> Unit>? = null
  private var onPressListener: Callback<() -> Unit>? = null

  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) {
    onSelectListener = listener
  }

  override fun setOnPress(listener: Callback<() -> Unit>?) {
    onPressListener = listener
  }

  private fun showPopup() {
    val entries = items
    if (entries.isEmpty()) return
    val anchor = nativeState.view
    val popup = PopupMenu(anchor.context, anchor)
    val menu = popup.menu
    entries.forEachIndexed { idx, entry ->
      val item = menu.add(Menu.NONE, idx, idx, entry.title)
      if (entry.on) {
        item.isCheckable = true
        item.isChecked = true
      }
    }
    popup.setOnMenuItemClickListener { chosen ->
      val selected = entries.getOrNull(chosen.itemId) ?: return@setOnMenuItemClickListener false
      onSelectListener?.callAndForget(selected.id)
      true
    }
    popup.show()
  }

  init {
    nativeState.bind(this)
    val view = nativeState.view
    view.isClickable = true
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
    view.isLongClickable = false
  }

  companion object : HybridMenuButtonSpec.Companion {
    override fun constructor(): HybridMenuButton {
      val view = object : NitroViewGroup(AndroidHost.context) {
        override fun getAccessibilityClassName(): CharSequence = Button::class.java.name
      }
      return HybridMenuButton(ViewState(view))
    }
  }
}
