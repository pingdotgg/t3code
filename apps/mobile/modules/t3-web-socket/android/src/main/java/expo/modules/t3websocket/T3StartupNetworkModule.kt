package expo.modules.t3websocket

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Hands JS the environment descriptors the launch prefetch fetched before JS started. */
class T3StartupNetworkModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3StartupNetwork")

    Function("takePrefetchedGetSync") { url: String ->
      T3StartupPrefetch.takeIfReady(url)?.toRecord()
    }

    AsyncFunction("takePrefetchedGet") { url: String, promise: Promise ->
      T3StartupPrefetch.take(url) { response -> promise.resolve(response?.toRecord()) }
    }
  }
}
