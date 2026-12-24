package com.margelo.nitro.app.t3uikit

import android.view.View
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridAccessibilityHiddenView
private constructor(override val nativeState: ViewState) :
  HybridAccessibilityHiddenViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  companion object : HybridAccessibilityHiddenViewSpec.Companion {
    override fun constructor(): HybridAccessibilityHiddenView {
      val host = NitroViewGroup(AndroidHost.context)
      host.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
      return HybridAccessibilityHiddenView(ViewState(host))
    }
  }
}
