package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridSymbolIconView
private constructor(
  override val nativeState: ViewState,
) : HybridSymbolIconViewSpec(), NativeView, ViewOperations by nativeState {
  override var name: String = ""
  override var size: Double = 18.0
  override var color: String = ""

  init {
    nativeState.bind(this)
  }

  companion object : HybridSymbolIconViewSpec.Companion {
    override fun constructor(): HybridSymbolIconView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridSymbolIconView(ViewState(view))
    }
  }
}
