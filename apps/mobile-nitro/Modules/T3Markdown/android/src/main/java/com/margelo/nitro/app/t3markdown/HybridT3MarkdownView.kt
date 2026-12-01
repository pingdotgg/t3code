package com.margelo.nitro.app.t3markdown

import android.view.View
import android.widget.TextView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.LayoutNode
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Android has no port of the enriched-markdown renderer yet, so the markdown shows as plain text.
class HybridT3MarkdownView
private constructor(
  private val text: TextView,
  override val nativeState: ViewState,
) : HybridT3MarkdownViewSpec(), NativeView, ViewOperations by nativeState {
  override var markdown: String = ""
    set(value) {
      field = value
      text.text = value
      nativeState.layoutNode.markDirty()
    }

  override var styleJson: String = ""
  override var streaming: Boolean = false
  override var linksJson: String = ""

  override fun setOnLayoutInvalidated(listener: Callback<() -> Unit>?) = Unit

  override fun setOnLinkPress(listener: Callback<(url: String) -> Unit>?) = Unit

  override fun setOnImagePress(listener: Callback<(url: String) -> Unit>?) = Unit

  override fun prewarm(markdown: String, styleJson: String, linksJson: String, width: Double) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridT3MarkdownViewSpec.Companion {
    override fun constructor(): HybridT3MarkdownView {
      val text = TextView(AndroidHost.context)
      text.textSize = 16f
      val measure = LayoutNode.Measure { width, _, _, _ ->
        val density = text.resources.displayMetrics.density
        val widthPixels = if (width.isFinite()) (width * density).toInt() else Int.MAX_VALUE / 2
        text.measure(
          View.MeasureSpec.makeMeasureSpec(widthPixels, View.MeasureSpec.AT_MOST),
          View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
        )
        val measuredWidth = text.measuredWidth / density
        val measuredHeight = text.measuredHeight / density
        (measuredWidth.toRawBits().toLong() shl 32) or (measuredHeight.toRawBits().toLong() and 0xffffffffL)
      }
      return HybridT3MarkdownView(text, ViewState(text, measure))
    }
  }
}
