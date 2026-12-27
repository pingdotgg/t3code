package expo.modules.t3websocket

import com.facebook.react.modules.websocket.WebSocketModule
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.TimeUnit

/** Past the 15 s JS waits for a socket to open. */
private const val HANDSHAKE_TIMEOUT_SECONDS = 20L

/** Android uses React Native's own WebSocket. This only sets up its HTTP client. */
class T3WebSocketModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3WebSocket")

    OnCreate {
      WebSocketModule.setCustomClientBuilder { builder ->
        builder
          // React Native waits forever for an upgrade nobody answers, and cannot cancel one.
          // OkHttp stops counting this once the socket opens.
          .callTimeout(HANDSHAKE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
          // Browsers do not follow a redirect here either. It would send the request's proof to
          // another address.
          .followRedirects(false)
      }
    }
  }
}
