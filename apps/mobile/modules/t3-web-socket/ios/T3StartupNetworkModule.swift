import ExpoModulesCore

/// Hands JS the environment descriptors the launch prefetch fetched before JS started.
public final class T3StartupNetworkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3StartupNetwork")

    Function("takePrefetchedGetSync") { (url: String) -> String? in
      T3StartupPrefetch.shared.takeIfReady(url: url)
    }

    AsyncFunction("takePrefetchedGet") { (url: String) async -> String? in
      await T3StartupPrefetch.shared.take(url: url)
    }
  }
}
