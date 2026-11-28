package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback

// Android resizes the window for the keyboard (adjustResize), so no frame events are needed yet.
class HybridT3UIKit : HybridT3UIKitSpec() {
  override fun setOnFrameChange(listener: Callback<(height: Double, duration: Double) -> Unit>?) = Unit

  override fun dismiss() = Unit

  override fun hideFlippedScrollEdgeEffects() = Unit

  companion object : HybridT3UIKitSpec.Companion {
    override fun constructor() = HybridT3UIKit()
  }
}
