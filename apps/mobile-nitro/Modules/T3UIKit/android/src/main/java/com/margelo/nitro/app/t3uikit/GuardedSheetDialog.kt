package com.margelo.nitro.app.t3uikit

import android.content.Context
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog

/** Stays open while [onDismissPrevented] is set, unless the app itself calls `dismiss`. */
open class GuardedSheetDialog(context: Context, theme: Int = 0) : BottomSheetDialog(context, theme) {
  var onDismissPrevented: (() -> Unit)? = null

  // Material sends a tap outside, a swipe down and Back through here.
  override fun cancel() {
    val prevented = onDismissPrevented ?: return super.cancel()
    behavior.state = BottomSheetBehavior.STATE_EXPANDED
    prevented()
  }
}
