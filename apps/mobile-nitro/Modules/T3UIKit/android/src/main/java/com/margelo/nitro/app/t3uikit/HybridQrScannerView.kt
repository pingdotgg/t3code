package com.margelo.nitro.app.t3uikit

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no QR scanner in the trial; cameraPermission reports "restricted".
class HybridQrScannerView
private constructor(
  override val nativeState: ViewState,
) : HybridQrScannerViewSpec(), NativeView, ViewOperations by nativeState {
  override var active: Boolean = false

  override fun setOnScan(listener: Callback<(data: String) -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridQrScannerViewSpec.Companion {
    override fun constructor(): HybridQrScannerView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridQrScannerView(ViewState(view))
    }
  }
}
