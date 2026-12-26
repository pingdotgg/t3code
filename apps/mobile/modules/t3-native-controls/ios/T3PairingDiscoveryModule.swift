import ExpoModulesCore

public final class T3PairingDiscoveryModule: Module {
  private let discovery = T3PairingDiscovery()

  public func definition() -> ModuleDefinition {
    Name("T3PairingDiscovery")
    Events("onPairingService")

    OnStartObserving { [weak self] in
      self?.discovery.start { [weak self] host, port in
        self?.sendEvent("onPairingService", ["host": host, "port": port])
      }
    }
    OnStopObserving { [weak self] in self?.discovery.stop() }
    OnDestroy { [weak self] in self?.discovery.stop() }
  }
}
