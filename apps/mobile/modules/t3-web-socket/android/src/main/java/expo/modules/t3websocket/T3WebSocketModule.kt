package expo.modules.t3websocket

import com.facebook.react.modules.websocket.WebSocketModule
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Dispatcher
import okio.ByteString.Companion.toByteString

/** Past the 15 s JS waits for a socket to open, for when Android has stopped the timers of JS. */
private const val HANDSHAKE_TIMEOUT_SECONDS = 20L

/**
 * Android uses React Native's own WebSocket. This sets up its HTTP client, and cancels a socket that
 * is still connecting: React Native ignores a close until it is open.
 */
class T3WebSocketModule : Module() {
  // For sockets only, because React Native also numbers its `fetch` requests in this tag.
  private val dispatcher = Dispatcher()
  private val cancelled = ConcurrentHashMap.newKeySet<Any>()
  private val adopted = ConcurrentHashMap<Int, EarlySocket>()

  override fun definition() = ModuleDefinition {
    Name("T3WebSocket")
    Events("open", "message", "error", "close")

    OnCreate {
      WebSocketModule.setCustomClientBuilder { builder ->
        builder
          .dispatcher(dispatcher)
          // OkHttp stops counting this once the socket opens.
          .callTimeout(HANDSHAKE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
          .addInterceptor { chain ->
            val request = chain.request()
            if (request.tag()?.let(cancelled::remove) == true) throw IOException("Canceled")
            chain.proceed(request)
          }
      }
    }

    OnDestroy {
      dispatcher.cancelAll()
      for (socket in adopted.values) socket.abandon()
      adopted.clear()
    }

    Function("rememberEarlySocket") { url: String ->
      appContext.reactContext?.let { EarlySockets.remember(it, url) }
    }

    Function("clearEarlySockets") {
      appContext.reactContext?.let(EarlySockets::clear)
    }

    // The functions below are only for a socket from before JavaScript, by the id this returns.
    Function("adoptEarlySocket") { url: String, authorization: String ->
      val sockets = EarlySockets.launched
      val socket = sockets?.adopt(url, authorization) ?: return@Function null
      adopted[socket.id] = socket
      sockets.deliver(socket) { name, body ->
        if (name == "close") adopted.remove(socket.id)
        sendEvent(name, body)
      }
      socket.id
    }

    Function("sendText") { id: Int, text: String ->
      adopted[id]?.socket?.send(text)
    }

    Function("sendBinary") { id: Int, bytes: ByteArray ->
      adopted[id]?.socket?.send(bytes.toByteString())
    }

    Function("close") { id: Int, code: Int, reason: String ->
      adopted[id]?.close(code, reason)
    }

    // React Native starts sockets on another thread, so the one to cancel may be yet to come.
    Function("cancelConnecting") { socketId: Int ->
      cancelled.add(socketId)
      for (call in dispatcher.queuedCalls() + dispatcher.runningCalls()) {
        if (call.request().tag() != socketId) continue
        call.cancel()
        cancelled.remove(socketId)
      }
    }
  }
}
