package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no context menus in the trial; the container lays out its children plainly.
class HybridContextMenuView
private constructor(
  override val nativeState: ViewState,
) : HybridContextMenuViewSpec(), NativeView, ViewOperations by nativeState {
  override var items: Array<MenuItem> = emptyArray()
  override var menuTitle: String = ""

  override fun setItemProvider(provider: Callback<() -> Array<MenuItem>>?) = Unit
  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridContextMenuViewSpec.Companion {
    override fun constructor(): HybridContextMenuView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridContextMenuView(ViewState(view))
    }
  }
}
