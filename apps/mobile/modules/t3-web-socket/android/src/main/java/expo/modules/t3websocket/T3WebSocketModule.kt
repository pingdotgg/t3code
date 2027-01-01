package expo.modules.t3websocket

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.OkHttpClient

/**
 * A WebSocket client with the interface of the iOS module. React Native's own reads the cookies of
 * every address it dials, which loads WebView first, and cannot cancel a socket that is connecting.
 */
class T3WebSocketModule : Module() {
  private val sockets = Sockets { event, body -> sendEvent(event, body) }

  override fun definition() = ModuleDefinition {
    Name("T3WebSocket")
    Events("open", "message", "close", "error")

    OnCreate { runCatching { allowParallelFetches() } }

    OnDestroy { sockets.destroy() }

    Function("connect") { url: String, protocols: List<String> ->
      sockets.connect(url, protocols, emptyMap())
    }

    Function("connectWithHeaders", sockets::connect)

    Function("sendText") { id: Int, text: String -> sockets.send(id, text) }

    Function("sendBinary") { id: Int, bytes: ByteArray -> sockets.send(id, bytes) }

    Function("close") { id: Int, code: Int, reason: String -> sockets.close(id, code, reason) }
  }

  /**
   * OkHttp runs 5 requests to a host at a time, so the relay calls for a long list of environments
   * waited in line. Expo keeps its fetch client private. Found by type, because release builds
   * rename the field.
   */
  private fun allowParallelFetches() {
    val fetch = appContext.registry.getModule("ExpoFetchModule") ?: return
    val client = fetch.javaClass.declaredFields
      .filter { Lazy::class.java.isAssignableFrom(it.type) }
      .map { it.apply { isAccessible = true }.get(fetch) as Lazy<*> }
      .firstNotNullOfOrNull { it.value as? OkHttpClient } ?: return
    client.dispatcher.maxRequests = 128
    client.dispatcher.maxRequestsPerHost = 64
  }
}
