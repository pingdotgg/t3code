package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android rows don't swipe in the trial; the container lays out its children plainly.
class HybridSwipeActionsView
private constructor(
  override val nativeState: ViewState,
) : HybridSwipeActionsViewSpec(), NativeView, ViewOperations by nativeState {
  override var actions: Array<SwipeAction> = emptyArray()
  override var hasActions: Boolean = false
  override var compact: Boolean = false
  override var actionsBackground: String = ""
  override var labelColor: String = ""
  override var resetKey: String = ""

  override fun close() = Unit

  override fun setActionProvider(provider: Callback<() -> Array<SwipeAction>>?) = Unit

  override fun setOnAction(listener: Callback<(id: String) -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridSwipeActionsViewSpec.Companion {
    override fun constructor(): HybridSwipeActionsView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridSwipeActionsView(ViewState(view))
    }
  }
}
