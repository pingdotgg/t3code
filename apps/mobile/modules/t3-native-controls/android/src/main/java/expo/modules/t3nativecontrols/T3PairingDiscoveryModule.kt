package expo.modules.t3nativecontrols

import com.t3tools.discovery.T3PairingDiscovery
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3PairingDiscoveryModule : Module() {
  private val discovery = T3PairingDiscovery()

  override fun definition() = ModuleDefinition {
    Name("T3PairingDiscovery")
    Events("onPairingService")

    OnStartObserving {
      appContext.reactContext?.let { context ->
        discovery.start(context) { host, port ->
          sendEvent("onPairingService", mapOf("host" to host, "port" to port))
        }
      }
    }
    OnStopObserving { discovery.stop() }
    OnDestroy { discovery.stop() }
  }
}
