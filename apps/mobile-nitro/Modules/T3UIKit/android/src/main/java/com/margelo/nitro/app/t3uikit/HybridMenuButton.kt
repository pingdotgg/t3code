package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no menu button in the trial.
class HybridMenuButton
private constructor(
  override val nativeState: ViewState,
) : HybridMenuButtonSpec(), NativeView, ViewOperations by nativeState {
  override var items: Array<NavigationFilter> = emptyArray()
  override var accessibilityTitle: String = ""
  override var opensOnLongPress: Boolean = false

  override fun setOnSelect(listener: Callback<(id: String) -> Unit>?) = Unit

  override fun setOnPress(listener: Callback<() -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridMenuButtonSpec.Companion {
    override fun constructor(): HybridMenuButton {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridMenuButton(ViewState(view))
    }
  }
}
