package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android resizes the window for the keyboard (adjustResize), so the container lays out plainly.
class HybridKeyboardInsetView
private constructor(
  override val nativeState: ViewState,
) : HybridKeyboardInsetViewSpec(), NativeView, ViewOperations by nativeState {
  override var anchorsToEnd: Boolean = false

  init {
    nativeState.bind(this)
  }

  companion object : HybridKeyboardInsetViewSpec.Companion {
    override fun constructor(): HybridKeyboardInsetView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridKeyboardInsetView(ViewState(view))
    }
  }
}
