package expo.modules.t3iroh

import android.content.Context
import computer.iroh.Connection
import computer.iroh.Endpoint
import computer.iroh.EndpointAddr
import computer.iroh.EndpointId
import computer.iroh.EndpointOptions
import computer.iroh.IrohAndroid
import computer.iroh.IrohException
import computer.iroh.RecvStream
import computer.iroh.RelayMode
import computer.iroh.SendStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

// Not 127.0.0.1: the localhost preview proxies all other loopback traffic of every WebView, and
// skips this address, which no dev server is likely to use. Both apps' connection/platform.ts
// and tunnel webviews must match.
private const val LOCAL_HOST = "127.84.3.1"

class IrohForwards {
  private val lock = Mutex()
  private val forwards = mutableMapOf<String, Forward>()

  suspend fun start(context: Context, id: String, relay: String, relays: List<String>): Int =
    withContext(Dispatchers.IO) {
      try {
        IrohAndroid.installAndroidContext(context.applicationContext)
        val key = try {
          EndpointId.fromString(id)
        } catch (_: IrohException) {
          return@withContext 0
        }
        val address = EndpointAddr(key, relay.ifEmpty { null }, emptyList())
        lock.withLock {
          val current = forwards[id]
          if (current != null && current.isOpen()) {
            if (relay.isNotEmpty()) current.address = address
            return@withLock current.listener.localPort
          }
          forwards.remove(id)?.close()
          val mode = if (relays.isEmpty()) null else RelayMode.customFromUrls(relays)
          val endpoint = Endpoint.bind(EndpointOptions(relayMode = mode))
          runCatching {
            val listener = ServerSocket(0, 32, InetAddress.getByName(LOCAL_HOST))
            forwards[id] = Forward(listener, endpoint, address)
            listener.localPort
          }.getOrElse { error ->
            endpoint.shutdown()
            throw error
          }
        }
      } catch (_: LinkageError) {
        // This ABI has no native library. Keep other routes usable.
        -1
      }
    }

  suspend fun networkChange() = lock.withLock {
    for (forward in forwards.values) {
      if (forward.isOpen()) forward.endpoint.networkChange()
    }
  }

  suspend fun stop(id: String) {
    lock.withLock { forwards.remove(id) }?.close()
  }

  fun destroy() {
    CoroutineScope(Dispatchers.IO).launch {
      lock.withLock { forwards.values.toList().also { forwards.clear() } }.forEach { it.close() }
    }
  }
}

private const val MAX_CLIENTS = 64

private class Forward(
  val listener: ServerSocket,
  val endpoint: Endpoint,
  @Volatile var address: EndpointAddr
) {
  // Each open socket blocks two threads. A limited view adds its own to the app's 64.
  private val scope =
    CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(2 * MAX_CLIENTS + 1))
  private val clients = ConcurrentHashMap.newKeySet<Socket>()
  private val dialLock = Mutex()
  private var connection: Connection? = null
  private val acceptJob = scope.launch {
    try {
      while (isActive) {
        val client = listener.accept()
        if (clients.size >= MAX_CLIENTS) {
          client.close()
          continue
        }
        clients.add(client)
        scope.launch {
          try {
            client.tcpNoDelay = true
            serve(client)
          } catch (_: Exception) {
            // A failed dial or stream is a closed TCP connection, not a failed listener.
          }
        }.invokeOnCompletion {
          clients.remove(client)
          runCatching { client.close() }
        }
      }
    } catch (_: java.io.IOException) {
      runCatching { listener.close() }
    }
  }

  fun isOpen() = acceptJob.isActive && !listener.isClosed && !endpoint.isClosed()

  suspend fun close() {
    scope.cancel()
    runCatching { listener.close() }
    clients.forEach { runCatching { it.close() } }
    runCatching { endpoint.shutdown() }
  }

  private suspend fun serve(client: Socket) {
    val opened = withTimeout(20_000) {
      dialLock.withLock {
        connection?.takeIf { it.closeReason() == null }
          ?: endpoint.connect(address, "t3code/http/1".toByteArray()).also { connection = it }
      }
    }
    val stream = opened.openBi()
    val send = stream.send()
    val recv = stream.recv()
    var finished = false
    runCatching {
      coroutineScope {
        launch {
          runCatching { download(recv, client) }.onFailure { error ->
            client.close() // Unblock the input read before waiting for its coroutine.
            throw error
          }
        }
        upload(client, send)
        finished = true
      }
    }.onFailure { error ->
      withContext(NonCancellable) {
        if (!finished) runCatching { send.reset(0uL) }
        runCatching { recv.stop(0uL) }
      }
      throw error
    }
  }

  private suspend fun download(recv: RecvStream, client: Socket) {
    val output = client.getOutputStream()
    var bytes = recv.read(65536u)
    while (bytes.isNotEmpty()) {
      output.write(bytes)
      bytes = recv.read(65536u)
    }
    client.shutdownOutput()
  }

  private suspend fun upload(client: Socket, send: SendStream) {
    val input = client.getInputStream()
    val buffer = ByteArray(65536)
    var wanted = true
    var count = input.read(buffer)
    while (count >= 0) {
      try {
        if (wanted) send.writeAll(buffer.copyOf(count))
      } catch (_: IrohException) {
        // The host answered early. Read on, so the answer still gets through.
        wanted = false
      }
      count = input.read(buffer)
    }
    if (wanted) send.finish()
  }
}
