import ExpoModulesCore

public final class T3IrohModule: Module {
  private let forwards = IrohForwards()

  public func definition() -> ModuleDefinition {
    Name("T3Iroh")
    AsyncFunction("start") { (id: String, relay: String, relays: [String]) async throws -> Int in
      try await self.forwards.start(id, relay, relays)
    }
    AsyncFunction("networkChange") { () async in await self.forwards.networkChange() }
    AsyncFunction("stop") { (id: String) async in await self.forwards.stop(id) }
    OnDestroy { [forwards] in
      Task { await forwards.destroy() }
    }
  }
}
