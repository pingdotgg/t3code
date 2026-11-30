package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no web view in the trial; pages stay blank.
class HybridWebView
private constructor(
  override val nativeState: ViewState,
) : HybridWebViewSpec(), NativeView, ViewOperations by nativeState {
  override var source: WebViewSource? = null
  override var allowedURLs: Array<String> = emptyArray()
  override var opensLinksExternally: Boolean = false
  override var javaScriptEnabled: Boolean = true
  override var ephemeral: Boolean = false
  override var nested: Boolean = false
  override var scrollEnabled: Boolean = true
  override var injectedScript: String = ""
  override var mediaPlaybackRequiresUserAction: Boolean = true

  override fun postToPage(json: String) = Unit

  override fun runScript(source: String) = Unit

  override fun setOnMessage(listener: Callback<(data: String) -> Unit>?) = Unit

  override fun setOnLoadEnd(listener: Callback<(url: String) -> Unit>?) = Unit

  override fun setOnLoadError(listener: Callback<(status: Double, description: String) -> Unit>?) =
    Unit

  override fun setOnTerminate(listener: Callback<() -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridWebViewSpec.Companion {
    override fun constructor(): HybridWebView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridWebView(ViewState(view))
    }
  }
}
