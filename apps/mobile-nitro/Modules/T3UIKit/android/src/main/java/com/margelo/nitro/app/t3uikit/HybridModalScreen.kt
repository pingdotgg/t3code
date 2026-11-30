package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no modal presentation in the trial; the iOS-only sheet routes are not shown here.
class HybridModalScreen
private constructor(
  override val nativeState: ViewState,
) : HybridModalScreenSpec(), NativeView, ViewOperations by nativeState {
  override val viewController: HybridViewControllerSpec = HybridViewController()
  override var presentation: String = "formSheet"
  override var detents: DoubleArray = DoubleArray(0)

  override fun setOnDismiss(listener: Callback<() -> Unit>?) = Unit

  override fun dismiss() = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridModalScreenSpec.Companion {
    override fun constructor(): HybridModalScreen {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridModalScreen(ViewState(view))
    }
  }
}
