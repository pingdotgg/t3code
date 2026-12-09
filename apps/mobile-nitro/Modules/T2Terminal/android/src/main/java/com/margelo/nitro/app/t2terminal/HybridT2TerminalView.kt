package com.margelo.nitro.app.t2terminal

import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

class HybridT2TerminalView
private constructor(
  private val terminalView: T2TerminalView,
  override val nativeState: ViewState,
) : HybridT2TerminalViewSpec(), NativeView, ViewOperations by nativeState {
  override var terminalKey: String = ""
    set(value) {
      if (field == value) return
      field = value
      terminalView.terminalKey = value
    }

  override var fontSize: Double = 10.0
    set(value) {
      if (field == value) return
      field = value
      terminalView.fontSize = value.toFloat()
    }

  override var fontFamily: String = "ui-monospace"
    set(value) {
      if (field == value) return
      field = value
      terminalView.fontFamily = value
    }

  override var focusRequest: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      terminalView.focusRequest = value
    }

  override var readOnly: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      terminalView.readOnly = value
    }

  override var autoFocus: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      terminalView.autoFocus = value
    }

  override var appearanceScheme: String = "dark"
    set(value) {
      if (field == value) return
      field = value
      terminalView.appearanceScheme = value
    }

  override var themeConfig: String = ""
    set(value) {
      if (field == value) return
      field = value
      terminalView.themeConfig = value
    }

  override var terminalBackground: String = "#24292e"
    set(value) {
      if (field == value) return
      field = value
      terminalView.backgroundColorHex = value
    }

  override var sharedCols: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      applySharedGrid()
    }

  override var sharedRows: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      applySharedGrid()
    }

  override var captureRequest: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      terminalView.captureRequest = value
    }

  override var accessoryJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      terminalView.accessoryJson = value
    }

  private fun applySharedGrid() {
    val c = sharedCols.toInt()
    val r = sharedRows.toInt()
    terminalView.sharedGrid = if (c > 0 && r > 0) listOf(c, r) else emptyList()
  }

  override fun writeOutput(data: String, reset: Boolean) {
    terminalView.writeOutput(data, reset)
  }

  override fun resetInput() {
    terminalView.resetInputField()
  }

  override fun dismissKeyboard() {
    terminalView.dismissKeyboard()
  }

  override fun setOnInput(listener: Callback<(data: String) -> Unit>?) {
    terminalView.onInput = listener?.let { cb -> { data -> cb.callAndForget(data) } }
  }

  override fun setOnPaste(listener: Callback<(text: String) -> Unit>?) {
    terminalView.onPaste = listener?.let { cb -> { text -> cb.callAndForget(text) } }
  }

  override fun setOnResize(listener: Callback<(cols: Double, rows: Double) -> Unit>?) {
    terminalView.onResize = listener?.let { cb ->
      { cols, rows -> cb.callAndForget(cols.toDouble(), rows.toDouble()) }
    }
  }

  override fun setOnCapture(listener: Callback<(text: String) -> Unit>?) {
    terminalView.onCapture = listener?.let { cb -> { text -> cb.callAndForget(text) } }
  }

  override fun setOnAccessoryAction(listener: Callback<(key: String) -> Unit>?) {
    terminalView.onAccessoryAction = listener?.let { cb -> { key -> cb.callAndForget(key) } }
  }

  init {
    nativeState.bind(this)
    terminalView.reapplyBackground()
  }

  companion object : HybridT2TerminalViewSpec.Companion {
    override fun constructor(): HybridT2TerminalView {
      val view = T2TerminalView(AndroidHost.context)
      return HybridT2TerminalView(view, ViewState(view))
    }
  }
}
