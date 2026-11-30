package com.margelo.nitro.app.t3platform

import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise

// Android uses react-nitro-networking's WebSocket until Android header support is wired.
class HybridT3WebSocket : HybridT3WebSocketSpec() {
  override fun send(data: Variant_ArrayBuffer_String): Promise<Unit> =
    Promise.rejected(UnsupportedOperationException("T3WebSocket is iOS-only in the trial"))

  override fun close() = Unit
  override fun setOnOpened(listener: Callback<() -> Unit>?) = Unit
  override fun setOnMessage(listener: Callback<(data: Variant_ArrayBuffer_String) -> Unit>?) = Unit
  override fun setOnError(listener: Callback<(message: String) -> Unit>?) = Unit
  override fun setOnClosed(listener: Callback<() -> Unit>?) = Unit

  companion object : HybridT3WebSocketSpec.Companion {
    override fun constructor(url: String, headers: Map<String, String>) = HybridT3WebSocket()
  }
}
