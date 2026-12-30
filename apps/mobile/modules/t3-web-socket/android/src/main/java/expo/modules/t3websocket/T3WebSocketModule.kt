package expo.modules.t3websocket

import com.facebook.react.modules.websocket.WebSocketModule
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.Dispatcher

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

  override fun definition() = ModuleDefinition {
    Name("T3WebSocket")

    OnCreate {
      WebSocketModule.setCustomClientBuilder { builder ->
        builder
          .dispatcher(dispatcher)
          // OkHttp stops counting this once the socket opens.
          .callTimeout(HANDSHAKE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
          // Browsers do not follow a redirect here either. It would send the request's proof to
          // another address.
          .followRedirects(false)
          .addInterceptor { chain ->
            val request = chain.request()
            if (request.tag()?.let(cancelled::remove) == true) throw IOException("Canceled")
            chain.proceed(request)
          }
      }
    }

    // React Native starts sockets on another thread, so the one to cancel may be yet to come.
    Function("cancelConnecting") { socketId: Int ->
      cancelled.add(socketId)
      for (call in dispatcher.queuedCalls() + dispatcher.runningCalls()) {
        if (call.request().tag() == socketId) call.cancel()
      }
    }
  }
}
