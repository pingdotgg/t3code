package com.margelo.nitro.app.t3uikit

import android.content.res.ColorStateList
import android.content.res.Configuration
import android.widget.ProgressBar
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// The platform's indeterminate circular ProgressBar.
class HybridActivityIndicatorView
private constructor(
  override val nativeState: ViewState,
) : HybridActivityIndicatorViewSpec(), NativeView, ViewOperations by nativeState {
  init {
    nativeState.bind(this)
  }

  companion object : HybridActivityIndicatorViewSpec.Companion {
    override fun constructor(): HybridActivityIndicatorView {
      val context = AndroidHost.context
      val dark =
        context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK ==
          Configuration.UI_MODE_NIGHT_YES
      // apps/mobile's spinners are icon-muted (#71717b / #818181), not Material's primary.
      val muted = if (dark) 0xFF818181.toInt() else 0xFF71717B.toInt()
      val view =
        ProgressBar(context).apply {
          isIndeterminate = true
          indeterminateTintList = ColorStateList.valueOf(muted)
        }
      return HybridActivityIndicatorView(ViewState(view))
    }
  }
}
