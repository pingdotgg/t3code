package expo.modules.t3websocket

import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class EarlySocketsTest {
  private val server = MockWebServer()
  private val executor = Executors.newSingleThreadScheduledExecutor()
  private val serverClosed = LinkedBlockingQueue<Int>()
  private val serverOpened = LinkedBlockingQueue<WebSocket>()
  private val url = server.url("/ws").toString().replace("http:", "ws:")

  init {
    server.enqueue(
      MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
          for (text in listOf("1", "2", "3")) webSocket.send(text)
          serverOpened.put(webSocket)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
          webSocket.send("echo $text")
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
          serverClosed.put(code)
          webSocket.close(code, null)
        }
      })
    )
  }

  @After
  fun stop() {
    executor.shutdownNow()
    server.shutdown()
  }

  private fun EarlySockets.start() = open(listOf(EarlySocketTarget(url, "token"))) { "proof" }

  @Test
  fun replaysHeldEventsBeforeLaterOnes() {
    val sockets = EarlySockets(executor, adoptWithinMs = 60_000)
    sockets.start()
    val request = server.takeRequest(5, TimeUnit.SECONDS)!!
    assertEquals("DPoP token", request.getHeader("authorization"))
    assertEquals("proof", request.getHeader("dpop"))
    assertNotNull(serverOpened.poll(5, TimeUnit.SECONDS))

    assertNull(sockets.adopt("$url?other", "DPoP token"))
    assertNull(sockets.adopt(url, "DPoP renewed"))
    val socket = sockets.adopt(url, "DPoP token")!!
    assertNull(sockets.adopt(url, "DPoP token"))

    val events = LinkedBlockingQueue<Any>()
    sockets.deliver(socket) { name, body -> events.put(body["text"] ?: name) }
    socket.socket.send("hi")
    assertEquals(
      listOf("open", "1", "2", "3", "echo hi"),
      List(5) { events.poll(5, TimeUnit.SECONDS) }
    )
  }

  @Test
  fun closesASocketNobodyAdopts() {
    val sockets = EarlySockets(executor, adoptWithinMs = 1_000)
    // A later target that fails must not leave this one open.
    sockets.open(listOf(EarlySocketTarget(url, "token"), EarlySocketTarget(url, "bad"))) {
      check(it.accessToken != "bad")
      "proof"
    }
    assertNotNull(serverOpened.poll(5, TimeUnit.SECONDS))
    assertEquals(1000, serverClosed.poll(5, TimeUnit.SECONDS))
    assertNull(sockets.adopt(url, "DPoP token"))
  }

  @Test
  fun opensNothingAfterASignOutDuringTheCredentialRead() {
    val sockets = EarlySockets(executor, adoptWithinMs = 60_000)
    sockets.open(listOf(EarlySocketTarget(url, "token"))) {
      sockets.stop()
      "proof"
    }
    assertNull(server.takeRequest(500, TimeUnit.MILLISECONDS))
    assertNull(sockets.adopt(url, "DPoP token"))
  }

  @Test
  fun staysSilentOnceAbandoned() {
    val sockets = EarlySockets(executor, adoptWithinMs = 60_000)
    sockets.start()
    assertNotNull(serverOpened.poll(5, TimeUnit.SECONDS))
    val socket = sockets.adopt(url, "DPoP token")!!
    socket.abandon()
    val events = LinkedBlockingQueue<String>()
    sockets.deliver(socket) { name, _ -> events.put(name) }
    socket.onFailure(socket.socket, IOException("Canceled"), null)
    executor.submit {}.get(5, TimeUnit.SECONDS)
    assertEquals(0, events.size)
  }

  @Test
  fun refusesASocketThatOutlivedItsTimer() {
    var now = 0L
    val sockets = EarlySockets(executor, now = { now }, adoptWithinMs = 60_000)
    sockets.start()
    now = 60_001
    assertNull(sockets.adopt(url, "DPoP token"))
  }
}
