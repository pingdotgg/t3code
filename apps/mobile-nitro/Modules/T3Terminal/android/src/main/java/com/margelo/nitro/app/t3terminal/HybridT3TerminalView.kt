package com.margelo.nitro.app.t3terminal

import com.margelo.nitro.core.Callback
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// The trial ports the terminal to iOS only; Android draws an empty view.
class HybridT3TerminalView
private constructor(
  override val nativeState: ViewState,
) : HybridT3TerminalViewSpec(), NativeView, ViewOperations by nativeState {
  override var terminalKey: String = ""
  override var fontSize: Double = 10.0
  override var fontFamily: String = "ui-monospace"
  override var focusRequest: Double = 0.0
  override var readOnly: Boolean = false
  override var autoFocus: Boolean = true
  override var appearanceScheme: String = "dark"
  override var themeConfig: String = ""
  override var terminalBackground: String = "#24292e"
  override var sharedCols: Double = 0.0
  override var sharedRows: Double = 0.0
  override var captureRequest: Double = 0.0
  override var accessoryJson: String = ""

  override fun writeOutput(data: String, reset: Boolean) = Unit

  override fun resetInput() = Unit

  override fun dismissKeyboard() = Unit

  override fun setOnInput(listener: Callback<(data: String) -> Unit>?) = Unit

  override fun setOnPaste(listener: Callback<(text: String) -> Unit>?) = Unit

  override fun setOnResize(listener: Callback<(cols: Double, rows: Double) -> Unit>?) = Unit

  override fun setOnCapture(listener: Callback<(text: String) -> Unit>?) = Unit

  override fun setOnAccessoryAction(listener: Callback<(key: String) -> Unit>?) = Unit

  init {
    nativeState.bind(this)
  }

  companion object : HybridT3TerminalViewSpec.Companion {
    override fun constructor(): HybridT3TerminalView {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridT3TerminalView(ViewState(view))
    }
  }
}
