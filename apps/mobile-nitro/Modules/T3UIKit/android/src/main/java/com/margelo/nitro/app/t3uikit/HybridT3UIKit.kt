package com.margelo.nitro.app.t3uikit

class HybridT3UIKit : HybridT3UIKitSpec() {
  override fun dismiss() = Unit

  override fun hideFlippedScrollEdgeEffects() = Unit

  companion object : HybridT3UIKitSpec.Companion {
    override fun constructor() = HybridT3UIKit()
  }
}
