package com.margelo.nitro.app.t3platform

import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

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
  private val pendingMessages = ArrayDeque<PendingMessage>()
  private var pendingByteCount = 0
  private val socket: WebSocket

  private sealed interface PendingMessage {
    val byteCount: Int
    data class Text(val text: String) : PendingMessage {
      override val byteCount: Int = text.toByteArray(Charsets.UTF_8).size
    }
    data class Binary(val bytes: ByteArray) : PendingMessage {
      override val byteCount: Int = bytes.size
    }
  }

  init {
    val normalized = when {
      url.startsWith("ws://", ignoreCase = true) -> "http://" + url.substring(5)
      url.startsWith("wss://", ignoreCase = true) -> "https://" + url.substring(6)
      else -> throw IllegalArgumentException("Invalid WebSocket URL: $url")
    }
    val requestBuilder = Request.Builder().url(normalized)
    for ((name, value) in headers) {
      requestBuilder.header(name, value)
    }
    socket = T3AndroidNetwork.webSocketClient.newWebSocket(
      requestBuilder.build(),
      object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          handleOpen()
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          handleMessage(PendingMessage.Text(text))
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
          handleMessage(PendingMessage.Binary(bytes.toByteArray()))
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
          val failure = if (code == 1000 || code == 1001) null else reason.ifEmpty { "WebSocket closed ($code)" }
          finish(failure, cancelSocket = false)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
          val message = t.message ?: response?.message ?: t.javaClass.simpleName
          finish(message, cancelSocket = false)
        }
      },
    )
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

  private fun handleOpen() {
    val openListener: Callback<() -> Unit>?
    val msgListener: Callback<(data: Variant_ArrayBuffer_String) -> Unit>?
    val toFlush: List<PendingMessage>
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

  private fun handleMessage(message: PendingMessage) {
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
    message: PendingMessage,
  ) {
    val variant = when (message) {
      is PendingMessage.Text -> Variant_ArrayBuffer_String.create(message.text)
      is PendingMessage.Binary -> Variant_ArrayBuffer_String.create(ArrayBuffer.copy(ByteBuffer.wrap(message.bytes)))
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
    private const val MAX_PENDING_MESSAGES = 64
    private const val MAX_PENDING_BYTES = 1_048_576

    override fun constructor(url: String, headers: Map<String, String>) =
      HybridT3WebSocket(url, headers)
  }
}

internal object T3AndroidNetwork {
  class NetworkClients(
    val generation: Long,
    val connectionPool: ConnectionPool,
    val webSocketClient: OkHttpClient,
    val prefetchClient: OkHttpClient,
  )

  // Shared base client owns one Dispatcher so rotating pools on network change never leaks threads.
  private val baseClient: OkHttpClient = OkHttpClient.Builder()
    .protocols(listOf(Protocol.HTTP_1_1))
    .build()

  private val activePrefetchCalls = ConcurrentHashMap<Call, Long>()
  private val poolLock = Any()

  @Volatile
  private var currentClients: NetworkClients = createClients(0L)

  private fun createClients(generation: Long): NetworkClients {
    val pool = ConnectionPool(8, 10, TimeUnit.SECONDS)
    // RealWebSocket forces HTTP/1.1 and the pool only reuses connections whose protocols match,
    // so prefetch must also pin HTTP/1.1 to hand its warm socket to the WebSocket.
    val wsClient = baseClient.newBuilder()
      .connectionPool(pool)
      .pingInterval(25, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()
    val prefetchClient = wsClient.newBuilder()
      .pingInterval(0, TimeUnit.MILLISECONDS)
      .connectTimeout(3, TimeUnit.SECONDS)
      .readTimeout(3, TimeUnit.SECONDS)
      .build()
    return NetworkClients(generation, pool, wsClient, prefetchClient)
  }

  val webSocketClient: OkHttpClient
    get() = currentClients.webSocketClient

  val currentGeneration: Long
    get() = currentClients.generation

  fun currentClients(): NetworkClients = currentClients

  fun trackPrefetchCall(call: Call, generation: Long) {
    activePrefetchCalls[call] = generation
  }

  fun untrackPrefetchCall(call: Call) {
    activePrefetchCalls.remove(call)
  }

  // Rotates to a fresh pool so stale sockets cannot enter the active pool, cancels superseded
  // prefetches, and evicts idle sockets on the old pool; live WebSockets stay open.
  fun resetPrefetchNetwork(): Long {
    val previous = synchronized(poolLock) {
      val old = currentClients
      currentClients = createClients(old.generation + 1L)
      old
    }
    for ((call, gen) in activePrefetchCalls) {
      if (gen <= previous.generation) {
        call.cancel()
      }
    }
    previous.connectionPool.evictAll()
    return previous.generation
  }
}
