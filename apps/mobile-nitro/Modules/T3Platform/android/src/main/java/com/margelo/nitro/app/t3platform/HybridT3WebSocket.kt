package com.margelo.nitro.app.t3platform

import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import java.nio.ByteBuffer
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

internal sealed interface SocketMessage {
  val byteCount: Int
  data class Text(val text: String) : SocketMessage {
    override val byteCount: Int = text.toByteArray(Charsets.UTF_8).size
  }
  class Binary(val bytes: ByteArray) : SocketMessage {
    override val byteCount: Int = bytes.size
  }
}

class HybridT3WebSocket private constructor(
  url: String,
  headers: Map<String, String>,
) : HybridT3WebSocketSpec() {
  private val lock = Any()
  private var isOpened = false
  private var isClosed = false
  private var terminalError: String? = null
  private var onOpened: Callback<() -> Unit>? = null
  private var onMessage: Callback<(data: Variant_ArrayBuffer_String) -> Unit>? = null
  private var onError: Callback<(message: String) -> Unit>? = null
  private var onClosed: Callback<() -> Unit>? = null
  private val pendingMessages = ArrayDeque<SocketMessage>()
  private var pendingByteCount = 0
  @Volatile private var refusedStatus: Int? = null
  private val socket: WebSocket
  private val earlyClaim: EarlyWebSocket.Claim?

  init {
    val normalized = when {
      url.startsWith("ws://", ignoreCase = true) -> "http://" + url.substring(5)
      url.startsWith("wss://", ignoreCase = true) -> "https://" + url.substring(6)
      else -> throw IllegalArgumentException("Invalid WebSocket URL: $url")
    }
    // An early socket that already ended is not taken over: this dial replaces it.
    val early = AndroidEarlySockets.take(url, headers)
    val claim = early?.claim(this)
    if (early != null && claim != null) {
      socket = early.socket
      earlyClaim = claim
    } else {
      earlyClaim = null
      val requestBuilder = Request.Builder().url(normalized)
      for ((name, value) in headers) {
        requestBuilder.header(name, value)
      }
      socket = client.newWebSocket(
        requestBuilder.build(),
        object : WebSocketListener() {
          override fun onOpen(webSocket: WebSocket, response: Response) {
            handleOpen()
          }

          override fun onMessage(webSocket: WebSocket, text: String) {
            handleMessage(SocketMessage.Text(text))
          }

          override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            handleMessage(SocketMessage.Binary(bytes.toByteArray()))
          }

          override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
          }

          override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            val failure = if (code == 1000 || code == 1001) null else reason.ifEmpty { "WebSocket closed ($code)" }
            finishFromTransport(failure, null)
          }

          override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            finishFromTransport(t.message ?: response?.message ?: t.javaClass.simpleName, response?.code)
          }
        },
      )
    }
  }

  override fun earlyState(): EarlySocketState? =
    earlyClaim?.let { EarlySocketState(it.opened, it.sentFrames.toTypedArray()) }

  override fun upgradeStatus(): Double? = refusedStatus?.toDouble()

  /** Called by the early socket inside its claim, so these replies precede any later one. */
  internal fun adoptEarly(opened: Boolean, messages: List<SocketMessage>) {
    synchronized(lock) {
      isOpened = opened
      for (message in messages) {
        pendingMessages.addLast(message)
        pendingByteCount += message.byteCount
      }
    }
  }

  internal fun finishFromTransport(errorMessage: String?, status: Int?) {
    if (status != null && status != 101 && !synchronized(lock) { isOpened }) refusedStatus = status
    finish(errorMessage, cancelSocket = false)
  }

  override fun send(data: Variant_ArrayBuffer_String): Promise<Unit> {
    val sent = when (data) {
      is Variant_ArrayBuffer_String.First -> socket.send(data.value.toByteArray().toByteString())
      is Variant_ArrayBuffer_String.Second -> socket.send(data.value)
    }
    return if (sent) Promise.resolved(Unit)
    else Promise.rejected(IllegalStateException("WebSocket is not open"))
  }

  override fun close() {
    finish(errorMessage = null, cancelSocket = true)
  }

  override fun setOnOpened(listener: Callback<() -> Unit>?) {
    val fireNow = synchronized(lock) {
      onOpened = listener
      listener != null && isOpened && !isClosed
    }
    if (fireNow) listener?.callAndForget()
  }

  override fun setOnMessage(listener: Callback<(data: Variant_ArrayBuffer_String) -> Unit>?) {
    val toFlush = synchronized(lock) {
      onMessage = listener
      if (listener != null && isOpened && !isClosed && pendingMessages.isNotEmpty()) {
        val list = pendingMessages.toList()
        pendingMessages.clear()
        pendingByteCount = 0
        list
      } else {
        emptyList()
      }
    }
    if (listener != null) {
      for (msg in toFlush) emitMessage(listener, msg)
    }
  }

  override fun setOnError(listener: Callback<(message: String) -> Unit>?) {
    val error = synchronized(lock) {
      onError = listener
      if (listener != null) terminalError else null
    }
    if (error != null) listener?.callAndForget(error)
  }

  override fun setOnClosed(listener: Callback<() -> Unit>?) {
    val fireNow = synchronized(lock) {
      onClosed = listener
      listener != null && isClosed
    }
    if (fireNow) listener?.callAndForget()
  }

  internal fun handleOpen() {
    val openListener: Callback<() -> Unit>?
    val msgListener: Callback<(data: Variant_ArrayBuffer_String) -> Unit>?
    val toFlush: List<SocketMessage>
    synchronized(lock) {
      if (isClosed || isOpened) return
      isOpened = true
      openListener = onOpened
      msgListener = onMessage
      if (msgListener != null && pendingMessages.isNotEmpty()) {
        toFlush = pendingMessages.toList()
        pendingMessages.clear()
        pendingByteCount = 0
      } else {
        toFlush = emptyList()
      }
    }
    openListener?.callAndForget()
    if (msgListener != null) {
      for (msg in toFlush) emitMessage(msgListener, msg)
    }
  }

  internal fun handleMessage(message: SocketMessage) {
    val msgListener: Callback<(data: Variant_ArrayBuffer_String) -> Unit>?
    var overflow = false
    synchronized(lock) {
      if (isClosed) return
      if (!isOpened || onMessage == null) {
        if (pendingMessages.size >= MAX_PENDING_MESSAGES || pendingByteCount + message.byteCount > MAX_PENDING_BYTES) {
          overflow = true
          msgListener = null
        } else {
          pendingMessages.addLast(message)
          pendingByteCount += message.byteCount
          msgListener = null
        }
      } else {
        msgListener = onMessage
      }
    }
    if (overflow) {
      finish("WebSocket receive buffer is full.", cancelSocket = true)
    } else if (msgListener != null) {
      emitMessage(msgListener, message)
    }
  }

  private fun emitMessage(
    listener: Callback<(data: Variant_ArrayBuffer_String) -> Unit>,
    message: SocketMessage,
  ) {
    val variant = when (message) {
      is SocketMessage.Text -> Variant_ArrayBuffer_String.create(message.text)
      is SocketMessage.Binary -> Variant_ArrayBuffer_String.create(ArrayBuffer.copy(ByteBuffer.wrap(message.bytes)))
    }
    listener.callAndForget(variant)
  }

  private fun finish(errorMessage: String?, cancelSocket: Boolean) {
    val errListener: Callback<(message: String) -> Unit>?
    val closeListener: Callback<() -> Unit>?
    synchronized(lock) {
      if (isClosed) return
      isClosed = true
      pendingMessages.clear()
      pendingByteCount = 0
      if (errorMessage != null) terminalError = errorMessage
      errListener = if (errorMessage != null) onError else null
      closeListener = onClosed
      onOpened = null
      onMessage = null
      onError = null
      onClosed = null
    }
    if (cancelSocket) {
      socket.close(1000, null)
    }
    if (errorMessage != null) {
      errListener?.callAndForget(errorMessage)
    }
    closeListener?.callAndForget()
  }

  companion object : HybridT3WebSocketSpec.Companion {
    // With an early socket's backlog in hand, a few live frames still fit before JS listens.
    private const val MAX_PENDING_MESSAGES = EarlyWebSocket.MAX_BUFFERED_FRAMES * 2
    private const val MAX_PENDING_BYTES = EarlyWebSocket.MAX_BUFFERED_BYTES * 2

    internal val client: OkHttpClient = OkHttpClient.Builder()
      .pingInterval(25, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()

    override fun constructor(url: String, headers: Map<String, String>) =
      HybridT3WebSocket(url, headers)
  }
}
