import Foundation

// Resolve the SRV port and TXT data only. Discovery never opens a connection to the advertiser.
final class T3PairingDiscovery: NSObject, NetServiceBrowserDelegate, NetServiceDelegate {
  private var browser: NetServiceBrowser?
  private var services: [NetService] = []
  private var onFound: ((String, Int) -> Void)?

  func start(_ found: @escaping (String, Int) -> Void) {
    DispatchQueue.main.async {
      self.close()
      let browser = NetServiceBrowser()
      self.browser = browser
      self.onFound = found
      browser.delegate = self
      browser.searchForServices(ofType: "_t3code._tcp.", inDomain: "local.")
      DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self, weak browser] in
        guard let self, let browser, self.browser === browser else { return }
        self.close()
      }
    }
  }

  func stop() {
    DispatchQueue.main.async { self.close() }
  }

  private func close() {
    onFound = nil
    browser?.delegate = nil
    browser?.stop()
    browser = nil
    for service in services {
      service.delegate = nil
      service.stop()
    }
    services.removeAll()
  }

  func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
    guard browser === self.browser, services.count < 12, !services.contains(service) else { return }
    services.append(service)
    service.delegate = self
    service.resolve(withTimeout: 4)
  }

  func netServiceBrowser(_ browser: NetServiceBrowser, didNotSearch errorDict: [String: NSNumber]) {
    if browser === self.browser { close() }
  }

  func netServiceDidResolveAddress(_ sender: NetService) {
    guard services.contains(where: { $0 === sender }), let data = sender.txtRecordData() else { return }
    let fields = NetService.dictionary(fromTXTRecord: data)
    guard fields["v"] == Data("1".utf8),
          let name = fields["host"], let host = String(data: name, encoding: .utf8) else { return }
    onFound?(host, sender.port)
  }
}
