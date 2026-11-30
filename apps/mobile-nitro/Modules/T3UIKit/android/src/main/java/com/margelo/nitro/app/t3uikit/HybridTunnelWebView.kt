package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no web view in the trial; local previews stay blank.
class HybridTunnelWebView
private constructor(
  override val nativeState: ViewState,
) : HybridTunnelWebViewSpec(), NativeView, ViewOperations by nativeState {
  override var environmentId: String = ""
  override var url: String = ""
  override var topInset: Double = 0.0

  override fun loadUrl(url: String) = Unit

  override fun goBack() = Unit

  override fun goForward() = Unit

  override fun reload() = Unit

  override fun resolveAccess(requestId: String, url: String?) = Unit

  override fun setOnAccessRequest(listener: Callback<(requestId: String) -> Unit>?) = Unit

  override fun setOnNavigationChange(listener: Callback<(navigation: TunnelNavigation) -> Unit>?) =
    Unit

  override fun setOnLoadError(listener: Callback<(error: TunnelLoadError) -> Unit>?) = Unit

  override fun setOnPageScroll(listener: Callback<(y: Double) -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridTunnelWebViewSpec.Companion {
    override fun constructor(): HybridTunnelWebView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridTunnelWebView(ViewState(view))
    }
  }
}
