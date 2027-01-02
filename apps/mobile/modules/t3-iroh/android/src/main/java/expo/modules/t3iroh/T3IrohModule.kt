package expo.modules.t3iroh

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class T3IrohModule : Module() {
  private val forwards = IrohForwards()

  override fun definition() = ModuleDefinition {
    Name("T3Iroh")
    AsyncFunction("start") Coroutine { id: String, relay: String, relays: List<String> ->
      forwards.start(requireNotNull(appContext.reactContext), id, relay, relays)
    }
    AsyncFunction("networkChange") Coroutine { -> forwards.networkChange() }
    AsyncFunction("stop") Coroutine { id: String -> forwards.stop(id) }
    OnDestroy { forwards.destroy() }
  }
}
