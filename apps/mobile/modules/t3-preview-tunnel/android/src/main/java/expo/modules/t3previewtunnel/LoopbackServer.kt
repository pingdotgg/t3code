package expo.modules.t3previewtunnel

import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient

internal const val SEND_HIGH_WATER_BYTES = 1024L * 1024

// Browsers open about six connections per host; this leaves room for several hosts and sockets.
private const val MAX_CONNECTIONS = 64

internal val tunnelClient: OkHttpClient =
  OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build()

/**
 * A listener on 127.0.0.1 that runs [serve] on its own thread for each accepted socket and closes
 * the socket when [serve] returns. Port 0 picks an ephemeral port.
 */
internal class LoopbackServer(
  port: Int,
  private val threadName: String,
  private val serve: (Socket) -> Unit
) {
  private val server = ServerSocket().apply {
    reuseAddress = true
    bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 50)
  }
  private val sockets = Collections.newSetFromMap(ConcurrentHashMap<Socket, Boolean>())
  val port: Int = server.localPort
  val isClosed: Boolean get() = server.isClosed

  init {
    Thread({
      while (!server.isClosed) {
        val socket = runCatching { server.accept() }.getOrNull() ?: break
        // Registration and close() take the same lock, so a socket accepted while the listener
        // closes is dropped instead of starting a worker; a page opens a handful at a time.
        val admitted = synchronized(sockets) {
          !server.isClosed && sockets.size < MAX_CONNECTIONS && sockets.add(socket)
        }
        if (admitted) {
          Thread({ run(socket) }, threadName).apply { isDaemon = true }.start()
        } else {
          runCatching { socket.close() }
        }
      }
      close()
    }, "$threadName-accept").apply { isDaemon = true }.start()
  }

  fun close() {
    val open = synchronized(sockets) {
      runCatching { server.close() }
      sockets.toList().also { sockets.clear() }
    }
    for (socket in open) runCatching { socket.close() }
  }

  private fun run(socket: Socket) {
    try {
      serve(socket)
    } catch (_: Exception) {
    } finally {
      synchronized(sockets) { sockets.remove(socket) }
      runCatching { socket.close() }
    }
  }
}
