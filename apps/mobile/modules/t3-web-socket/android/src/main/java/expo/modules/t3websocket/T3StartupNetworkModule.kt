package expo.modules.t3websocket

import com.facebook.react.modules.websocket.WebSocketModule
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.TimeUnit

/** Past the 15 s JS waits for a socket to open. */
private const val HANDSHAKE_TIMEOUT_SECONDS = 20L

/** Hands JS the environment descriptors the launch prefetch fetched before JS started. */
class T3StartupNetworkModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3StartupNetwork")

    OnCreate {
      // React Native waits forever for an upgrade nobody answers, and cannot cancel one. OkHttp
      // stops counting this once the socket opens.
      WebSocketModule.setCustomClientBuilder { builder ->
        builder.callTimeout(HANDSHAKE_TIMEOUT_SECONDS, TimeUnit.SECONDS)
      }
    }

    Function("takePrefetchedGetSync") { url: String ->
      T3StartupPrefetch.takeIfReady(url)
    }

    AsyncFunction("takePrefetchedGet") { url: String, promise: Promise ->
      T3StartupPrefetch.take(url) { response -> promise.resolve(response) }
    }
  }
}
