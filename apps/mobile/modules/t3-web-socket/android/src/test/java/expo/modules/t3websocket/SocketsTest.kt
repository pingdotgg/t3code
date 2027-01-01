package expo.modules.t3websocket

import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.SocketEffect
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

private typealias Event = Pair<String, Map<String, Any?>>

class SocketsTest {
  private val server = MockWebServer()
  private val events = LinkedBlockingQueue<Event>()
  private val sockets =
    Sockets(handshakeTimeoutMs = 500) { event, body -> events.add(event to body) }

  @Before fun start() = server.start()

  @After fun stop() {
    sockets.destroy()
    server.close()
  }

  private val url get() = server.url("/ws").toString().replaceFirst("http", "ws")

  private fun next(): Event = checkNotNull(events.poll(5, TimeUnit.SECONDS)) { "No event." }

  private fun assertClosed(id: Int, code: Int, clean: Boolean, reason: String = "") = assertEquals(
    "close" to mapOf("id" to id, "code" to code, "reason" to reason, "wasClean" to clean),
    next()
  )

  private fun echo() = object : WebSocketListener() {
    override fun onMessage(webSocket: WebSocket, text: String) {
      if (text == "bye") webSocket.close(4001, "replaced") else webSocket.send(text)
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
      webSocket.send(bytes)
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      webSocket.close(code, reason)
    }
  }

  private fun upgrade(listener: WebSocketListener = echo()) = MockResponse.Builder()
    .webSocketUpgrade(listener)
    .addHeader("Sec-WebSocket-Extensions", "permessage-deflate")
    .build()

  @Test fun `carries headers, text and bytes, and reports the close of the server once`() {
    server.enqueue(upgrade())
    val id = sockets.connect(url, listOf("t3"), mapOf("Authorization" to "DPoP token"))
    assertEquals("open" to mapOf("id" to id), next())
    val headers = server.takeRequest().headers
    assertEquals("DPoP token", headers["Authorization"])
    assertEquals("t3", headers["Sec-WebSocket-Protocol"])
    assertEquals("permessage-deflate", headers["Sec-WebSocket-Extensions"])

    val text = "snapshot 🙂 ".repeat(10_000)
    sockets.send(id, text)
    assertEquals("message" to mapOf("id" to id, "text" to text), next())
    sockets.send(id, byteArrayOf(1, 2, 3))
    assertArrayEquals(byteArrayOf(1, 2, 3), next().second["data"] as ByteArray)

    // The open socket outlives the time it had for its handshake.
    assertNull(events.poll(700, TimeUnit.MILLISECONDS))
    sockets.send(id, "bye")
    assertClosed(id, 4001, clean = true, reason = "replaced")
    assertNull(events.poll(200, TimeUnit.MILLISECONDS))
  }

  @Test fun `closes an open socket with the code it was asked for`() {
    val received = LinkedBlockingQueue<Int>()
    server.enqueue(
      upgrade(object : WebSocketListener() {
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          received.add(code)
          webSocket.close(code, null)
        }
      })
    )
    val id = sockets.connect(url, emptyList(), emptyMap())
    next()
    sockets.close(id, 1001, "")
    assertEquals(1001, received.poll(5, TimeUnit.SECONDS))
    assertClosed(id, 1001, clean = true)
  }

  @Test fun `a socket closed while it connects never opens`() {
    server.enqueue(upgrade().newBuilder().headersDelay(300, TimeUnit.MILLISECONDS).build())
    val id = sockets.connect(url, emptyList(), emptyMap())
    server.takeRequest()
    sockets.close(id, 1000, "")
    assertClosed(id, 1000, clean = true)
    assertNull(events.poll(500, TimeUnit.MILLISECONDS))
  }

  @Test fun `a server that never answers ends the socket without JS timers`() {
    server.enqueue(MockResponse.Builder().onResponseStart(SocketEffect.Stall).build())
    val id = sockets.connect(url, emptyList(), emptyMap())
    assertEquals("error", next().first)
    assertClosed(id, 1006, clean = false)
  }

  @Test fun `a code that no close frame can carry goes out as a normal closure`() {
    val received = LinkedBlockingQueue<Int>()
    server.enqueue(
      upgrade(object : WebSocketListener() {
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          received.add(code)
          webSocket.cancel()
        }
      })
    )
    val id = sockets.connect(url, emptyList(), emptyMap())
    next()
    sockets.close(id, 1006, "")
    assertEquals(1000, received.poll(5, TimeUnit.SECONDS))
    assertClosed(id, 1000, clean = true)
  }

  @Test fun `more sockets than OkHttp runs requests all open`() {
    val many = Sockets { event, body -> events.add(event to body) }
    try {
      repeat(100) { server.enqueue(upgrade()) }
      val ids = List(100) { many.connect(url, emptyList(), emptyMap()) }
      assertEquals(ids.toSet(), List(100) { next().second["id"] }.toSet())
    } finally {
      many.destroy()
    }
  }

  // Expo throws for an event of a module that is gone, on OkHttp's thread, which ends the app.
  @Test fun `destroy waits for the events of a failure and lets none follow`() {
    val emitting = CountDownLatch(1)
    val finishEmitting = CountDownLatch(1)
    val sockets = Sockets { event, body ->
      emitting.countDown()
      finishEmitting.await()
      events.add(event to body)
    }
    server.enqueue(MockResponse(code = 401))
    val id = sockets.connect(url, emptyList(), emptyMap())
    emitting.await()
    val destroy = thread { sockets.destroy() }
    while (destroy.state == Thread.State.RUNNABLE) Thread.onSpinWait()
    assertEquals(Thread.State.BLOCKED, destroy.state)
    finishEmitting.countDown()
    destroy.join()
    assertEquals("error", events.poll()?.first)
    assertEquals("close", events.poll()?.first)
    server.takeRequest()

    sockets.connect(url, emptyList(), emptyMap())
    sockets.close(id, 1000, "")
    assertNull(server.takeRequest(300, TimeUnit.MILLISECONDS))
    assertNull(events.poll())
  }
}
