package expo.modules.t3websocket

import java.util.concurrent.TimeUnit
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** Past the 15 s JS waits for a socket to open, for when Android has stopped the timers of JS. */
private const val HANDSHAKE_TIMEOUT_MS = 20_000L

private const val NORMAL_CLOSURE = 1000
private const val ABNORMAL_CLOSURE = 1006
private const val MAX_REASON_BYTES = 123

/** Whether a close frame can carry this code. OkHttp throws for the others. */
private fun isSendable(code: Int) = code in 1000..1003 || code in 1007..1014 || code in 3000..4999

/**
 * The app's sockets, over OkHttp, which offers permessage-deflate on every handshake. Each socket
 * ends with exactly one "close" event, as in the iOS module.
 */
internal class Sockets(
  handshakeTimeoutMs: Long = HANDSHAKE_TIMEOUT_MS,
  /** Runs under the lock, so that no event is on its way once [destroy] returns. */
  private val emit: (event: String, body: Map<String, Any?>) -> Unit
) {
  private class Connection {
    lateinit var socket: WebSocket
    var opened = false
    var requestedCloseCode: Int? = null
  }

  // Also the lock for the connections in it.
  private val connections = mutableMapOf<Int, Connection>()
  private var nextId = 1
  private var destroyed = false

  private val client = OkHttpClient.Builder()
    // An open socket keeps its place in the dispatcher, and one past the limit would wait for a
    // place with no timeout. The limit per host does not count sockets.
    .dispatcher(Dispatcher().apply { maxRequests = Int.MAX_VALUE })
    .connectTimeout(10, TimeUnit.SECONDS)
    .writeTimeout(10, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.SECONDS)
    // OkHttp stops counting this once the socket opens.
    .callTimeout(handshakeTimeoutMs, TimeUnit.MILLISECONDS)
    .build()

  fun connect(url: String, protocols: List<String>, headers: Map<String, String>): Int {
    val request = Request.Builder().url(url).apply {
      if (protocols.isNotEmpty()) header("Sec-WebSocket-Protocol", protocols.joinToString(", "))
      for ((name, value) in headers) header(name, value)
    }.build()
    return synchronized(connections) {
      val id = nextId++
      if (destroyed) return id
      val connection = Connection()
      connections[id] = connection
      connection.socket = client.newWebSocket(request, Listener(id))
      id
    }
  }

  // OkHttp refuses a send only on a socket that is ending, whose "close" is on its way.
  fun send(id: Int, text: String) {
    connection(id)?.socket?.send(text)
  }

  fun send(id: Int, bytes: ByteArray) {
    connection(id)?.socket?.send(bytes.toByteString())
  }

  fun close(id: Int, code: Int, reason: String) {
    val connection = connection(id) ?: return
    val sentCode = if (isSendable(code)) code else NORMAL_CLOSURE
    val opened = synchronized(connections) {
      connection.requestedCloseCode = sentCode
      connection.opened
    }
    if (opened) {
      connection.socket.close(sentCode, reason.takeIf { it.toByteArray().size <= MAX_REASON_BYTES })
    } else {
      // A close would only queue a frame and leave the socket connecting.
      connection.socket.cancel()
    }
  }

  /** Ends every socket without events: nothing is left to hear them. */
  fun destroy() {
    val sockets = synchronized(connections) {
      destroyed = true
      connections.values.map { it.socket }.also { connections.clear() }
    }
    for (socket in sockets) socket.cancel()
  }

  private fun connection(id: Int) = synchronized(connections) { connections[id] }

  private inner class Listener(private val id: Int) : WebSocketListener() {
    override fun onOpen(webSocket: WebSocket, response: Response) = synchronized(connections) {
      connections[id]?.opened = true
      send("open")
    }

    override fun onMessage(webSocket: WebSocket, text: String) = send("message", "text" to text)

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) =
      send("message", "data" to bytes.toByteArray())

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      // Not with the peer's code: it can be one that only a receiver may see, which OkHttp rejects.
      webSocket.close(NORMAL_CLOSURE, null)
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) =
      finish(code, reason, clean = true)

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
      synchronized(connections) {
        val requested = connections[id]?.requestedCloseCode
        if (requested == null) send("error", "message" to (t.message ?: t.javaClass.simpleName))
        finish(requested ?: ABNORMAL_CLOSURE, "", clean = requested != null)
      }

    private fun send(event: String, vararg body: Pair<String, Any?>) = synchronized(connections) {
      if (id in connections) emit(event, mapOf("id" to id, *body))
    }

    private fun finish(code: Int, reason: String, clean: Boolean) = synchronized(connections) {
      if (connections.remove(id) != null) {
        emit("close", mapOf("id" to id, "code" to code, "reason" to reason, "wasClean" to clean))
      }
    }
  }
}
