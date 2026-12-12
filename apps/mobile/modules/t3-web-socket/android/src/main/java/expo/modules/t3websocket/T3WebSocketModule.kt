package expo.modules.t3websocket

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.Uint8Array
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString

private class Connection(val id: Int) {
  var socket: WebSocket? = null
  var finished = false
  var requestedCloseCode: Int? = null
  var failure: String? = null
}

/**
 * React Native's WebSocketModule reads cookies through android.webkit.CookieManager on every
 * connect, which loads Android System WebView during launch. The app's sockets never carry
 * cookies, so this module dials OkHttp without a cookie jar.
 */
class T3WebSocketModule : Module() {
  private val connections = ConcurrentHashMap<Int, Connection>()
  private val nextId = AtomicInteger(1)
  private val client: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .cookieJar(CookieJar.NO_COOKIES)
      .connectTimeout(10, TimeUnit.SECONDS)
      .writeTimeout(10, TimeUnit.SECONDS)
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .build()
  }

  override fun definition() = ModuleDefinition {
    Name("T3WebSocket")
    Events("open", "message", "close", "error")

    Function("connect") { url: String, protocols: List<String> -> connectSocket(url, protocols) }

    Function("sendText") { id: Int, text: String -> sendFrame(id) { it.send(text) } }

    Function("sendBinary") { id: Int, bytes: Uint8Array ->
      val data = ByteArray(bytes.byteLength).also { bytes.read(it, 0, it.size) }
      sendFrame(id) { it.send(data.toByteString()) }
    }

    Function("close") { id: Int, code: Int, reason: String -> closeSocket(id, code, reason) }

    OnDestroy {
      for (connection in connections.values) {
        val socket =
          synchronized(connection) {
            connection.finished = true
            connection.socket
          }
        socket?.cancel()
      }
      connections.clear()
    }
  }

  private fun connectSocket(url: String, protocols: List<String>): Int {
    // OkHttp maps ws: and wss: to http: and https:, so the parsed URL gives the origin directly.
    val target = Request.Builder().url(url).build()
    val offered = protocols.map { it.trim() }.filter { it.isNotEmpty() && !it.contains(',') }
    val request =
      target
        .newBuilder()
        .header("Origin", defaultOrigin(target.url))
        .apply {
          if (offered.isNotEmpty()) header("Sec-WebSocket-Protocol", offered.joinToString(", "))
        }
        .build()
    val connection = Connection(nextId.getAndIncrement())
    connections[connection.id] = connection
    val socket = client.newWebSocket(request, Listener(connection))
    val torndown =
      synchronized(connection) {
        connection.socket = socket
        connection.finished
      }
    // OnDestroy can run between newWebSocket and the assignment above and would miss this socket.
    if (torndown) socket.cancel()
    return connection.id
  }

  private fun sendFrame(id: Int, write: (WebSocket) -> Boolean) {
    val connection = connections[id] ?: return
    val socket = synchronized(connection) { connection.socket } ?: return
    if (!write(socket)) fail(connection, socket, "WebSocket send buffer is full")
  }

  private fun closeSocket(id: Int, code: Int, reason: String) {
    val connection = connections[id] ?: return
    val closeCode = if (isSendableCloseCode(code)) code else 1000
    val socket =
      synchronized(connection) {
        connection.requestedCloseCode = closeCode
        connection.socket
      } ?: return
    // OkHttp rejects a reason over 123 UTF-8 bytes; close without one rather than stay open.
    runCatching { socket.close(closeCode, reason.ifEmpty { null }) }
      .onFailure { socket.close(closeCode, null) }
  }

  /**
   * A send that OkHttp refuses ends the socket, reported once from onFailure, as on iOS. A refused
   * send after a close began needs no report of its own.
   */
  private fun fail(connection: Connection, socket: WebSocket, message: String) {
    val live = synchronized(connection) {
      if (connection.finished || connection.requestedCloseCode != null) return
      if (connection.failure == null) connection.failure = message
      true
    }
    if (live) socket.cancel()
  }

  private fun finish(connection: Connection, code: Int, reason: String, clean: Boolean) {
    synchronized(connection) {
      if (connection.finished) return
      connection.finished = true
    }
    connections.remove(connection.id)
    sendEvent(
      "close",
      mapOf("id" to connection.id, "code" to code, "reason" to reason, "wasClean" to clean),
    )
  }

  private inner class Listener(private val connection: Connection) : WebSocketListener() {
    override fun onOpen(webSocket: WebSocket, response: Response) {
      if (synchronized(connection) { connection.finished }) return
      sendEvent("open", mapOf("id" to connection.id))
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
      if (synchronized(connection) { connection.finished }) return
      sendEvent("message", mapOf("id" to connection.id, "text" to text))
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
      if (synchronized(connection) { connection.finished }) return
      sendEvent("message", mapOf("id" to connection.id, "data" to bytes.toByteArray()))
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      // OkHttp holds the connection until the close frame is answered; onClosed reports the close
      // once the handshake completes, and onFailure if the link drops first.
      runCatching { webSocket.close(if (isSendableCloseCode(code)) code else 1000, null) }
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
      finish(connection, code, reason, clean = true)
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
      val (requested, failure, finished) = synchronized(connection) {
        Triple(connection.requestedCloseCode, connection.failure, connection.finished)
      }
      if (requested == null && !finished) {
        val message = failure ?: t.message ?: "WebSocket connection failed"
        sendEvent("error", mapOf("id" to connection.id, "message" to message))
      }
      // A socket that ends before the close handshake completes is an abnormal closure, as in
      // browsers, even when we asked to close it; a clean close is reported from onClosed.
      finish(connection, 1006, "", clean = false)
    }
  }
}

/** The codes OkHttp's close() accepts: 1000-4999 minus the ones reserved for the protocol. */
private fun isSendableCloseCode(code: Int): Boolean =
  code in 1000..4999 && code !in 1004..1006 && code !in 1015..2999

/** The server's own origin, which React Native's WebSocketModule also sends by default. */
private fun defaultOrigin(url: HttpUrl): String {
  val host = if (url.host.contains(':')) "[${url.host}]" else url.host
  return if (url.port == HttpUrl.defaultPort(url.scheme)) {
    "${url.scheme}://$host"
  } else {
    "${url.scheme}://$host:${url.port}"
  }
}
