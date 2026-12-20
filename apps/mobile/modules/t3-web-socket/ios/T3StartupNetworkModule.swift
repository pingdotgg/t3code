import ExpoModulesCore

/// Hands JS the environment descriptors the launch prefetch fetched before JS started.
public final class T3StartupNetworkModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3StartupNetwork")

    Function("takePrefetchedGetSync") { (url: String) -> [String: Any]? in
      T3StartupPrefetch.shared.takeIfReady(url: url)?.record
    }

    AsyncFunction("takePrefetchedGet") { (url: String) async -> [String: Any]? in
      await T3StartupPrefetch.shared.take(url: url)?.record
    }
  }
}
