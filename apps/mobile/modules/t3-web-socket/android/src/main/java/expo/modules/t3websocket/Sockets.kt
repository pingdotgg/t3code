package expo.modules.t3websocket

import java.util.concurrent.TimeUnit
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

/**
 * The app's sockets, over OkHttp, which offers permessage-deflate on every handshake. Each socket
 * ends with exactly one "close" event, as in the iOS module.
 */
internal class Sockets(
  handshakeTimeoutMs: Long = HANDSHAKE_TIMEOUT_MS,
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

  private val client = OkHttpClient.Builder()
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
    val opened = synchronized(connections) {
      connection.requestedCloseCode = code
      connection.opened
    }
    // Before the socket opens, a close only queues a frame and leaves it connecting.
    if (!opened) return connection.socket.cancel()
    try {
      connection.socket.close(code, reason)
    } catch (_: IllegalArgumentException) {
      // A code or reason that a close frame cannot carry.
      connection.socket.close(NORMAL_CLOSURE, null)
    }
  }

  /** Ends every socket without events: nothing is left to hear them. */
  fun destroy() {
    val sockets = synchronized(connections) {
      connections.values.map { it.socket }.also { connections.clear() }
    }
    for (socket in sockets) socket.cancel()
  }

  private fun connection(id: Int) = synchronized(connections) { connections[id] }

  private inner class Listener(private val id: Int) : WebSocketListener() {
    override fun onOpen(webSocket: WebSocket, response: Response) {
      synchronized(connections) { connections[id]?.opened = true }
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

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
      val requested = connection(id)?.requestedCloseCode
      if (requested == null) send("error", "message" to (t.message ?: t.javaClass.simpleName))
      finish(requested ?: ABNORMAL_CLOSURE, "", clean = requested != null)
    }

    private fun send(event: String, vararg body: Pair<String, Any?>) {
      if (connection(id) != null) emit(event, mapOf("id" to id, *body))
    }

    private fun finish(code: Int, reason: String, clean: Boolean) {
      send("close", "code" to code, "reason" to reason, "wasClean" to clean)
      synchronized(connections) { connections.remove(id) }
    }
  }
}
