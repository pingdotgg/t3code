import Foundation
import Network

/// A SOCKS5 listener on 127.0.0.1 that carries each loopback CONNECT over one WebSocket to the
/// environment's /api/preview/tunnel. It never connects anywhere on this device, so a tunnel
/// that fails is a connection error, never one of this device's own servers.
final class T3SocksListener {
  typealias AccessRequest = (@escaping (String?) -> Void) -> Void

  private let queue = DispatchQueue(label: "com.t3tools.preview-tunnel")
  private let requestAccess: AccessRequest
  private var listener: NWListener?
  private var connections: [ObjectIdentifier: T3SocksConnection] = [:]
  private var failure: T3TunnelFailure?

  /// Why the latest tunnel failed, or nil once one opened. The page's error alone can't tell.
  var lastFailure: T3TunnelFailure? { queue.sync { failure } }

  init(requestAccess: @escaping AccessRequest) {
    self.requestAccess = requestAccess
  }

  var isListening: Bool { listener?.state == .ready }

  /// `port` asks for a specific port, so a restarted listener keeps the address WebKit was given.
  /// `onFailed` runs when iOS tears the socket down, as it can while the app is in the background.
  func start(
    port: UInt16? = nil,
    onReady: @escaping (UInt16) -> Void,
    onFailed: @escaping () -> Void = {}
  ) {
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(
      host: "127.0.0.1", port: port.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
    )
    guard let listener = try? NWListener(using: parameters) else { return onFailed() }
    self.listener = listener
    listener.stateUpdateHandler = { [weak listener] state in
      switch state {
      case .ready: if let port = listener?.port?.rawValue { onReady(port) }
      case .failed: onFailed()
      default: break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      T3TunnelDiagnostics.shared.note { $0.accepted += 1 }
      guard let self else { return connection.cancel() }
      let socks = T3SocksConnection(
        connection: connection,
        queue: queue,
        requestAccess: requestAccess,
        onOutcome: { [weak self] failure in self?.failure = failure },
        onClose: { [weak self] socks in
          self?.connections.removeValue(forKey: ObjectIdentifier(socks))
        }
      )
      connections[ObjectIdentifier(socks)] = socks
      socks.start()
    }
    listener.start(queue: queue)
  }

  func stop() {
    queue.async { [self] in
      listener?.cancel()
      for socks in connections.values { socks.close() }
      connections.removeAll()
    }
  }
}

enum T3TunnelFailure: String {
  case environment
  case port
  case outdated
}

extension T3TunnelFailure {
  /// The environment marks a dead or blocked port. A server from before the tunnel answers the
  /// route like any other page; anything else, such as a proxy's 502, means it is out of reach.
  static func classify(status: Int?, portRefused: Bool) -> T3TunnelFailure {
    if portRefused { return .port }
    guard let status else { return .environment }
    return (200..<300).contains(status) || status == 404 ? .outdated : .environment
  }
}

private let replySucceeded: UInt8 = 0
private let replyFailure: UInt8 = 1
private let replyNotAllowed: UInt8 = 2
private let replyCommandNotSupported: UInt8 = 7
private let replyAddressNotSupported: UInt8 = 8

private func socksReply(_ code: UInt8) -> Data { Data([5, code, 0, 1, 0, 0, 0, 0, 0, 0]) }

// The webview names the host as typed, so IP literals can also arrive as domain names.
private func isLoopbackName(_ name: String) -> Bool {
  let name = name.lowercased()
  if name == "localhost" || name.hasSuffix(".localhost") { return true }
  if T3Loopback.hosts.contains(where: { $0.standIn == name }) { return true }
  if let address = IPv4Address(name) { return address.rawValue.first == 127 }
  if let address = IPv6Address(name) { return address.isLoopback }
  return false
}

private enum SocksRequest {
  case connect(port: UInt16, consumed: Int)
  case refuse(UInt8)
}

/// Nil until the whole request has arrived.
private func parseConnect(_ data: [UInt8]) -> SocksRequest? {
  guard data.count >= 5 else { return nil }
  let hostLength: Int
  switch data[3] {
  case 1: hostLength = 4
  case 4: hostLength = 16
  case 3: hostLength = 1 + Int(data[4])
  default: return .refuse(replyAddressNotSupported)
  }
  let end = 4 + hostLength + 2
  guard data.count >= end else { return nil }
  guard data[0] == 5, data[1] == 1 else { return .refuse(replyCommandNotSupported) }
  let host = Array(data[4..<(4 + hostLength)])
  let loopback: Bool
  switch data[3] {
  case 1: loopback = host[0] == 127
  case 4: loopback = IPv6Address(Data(host))?.isLoopback ?? false
  default: loopback = isLoopbackName(String(decoding: host.dropFirst(), as: UTF8.self))
  }
  guard loopback else { return .refuse(replyNotAllowed) }
  let port = UInt16(data[end - 2]) << 8 | UInt16(data[end - 1])
  return .connect(port: port, consumed: end)
}

private final class T3SocksConnection {
  private let connection: NWConnection
  private let queue: DispatchQueue
  private let requestAccess: T3SocksListener.AccessRequest
  private let onOutcome: (T3TunnelFailure?) -> Void
  private let onClose: (T3SocksConnection) -> Void
  private var received: [UInt8] = []
  private var greeted = false
  private var tunnel: URLSessionWebSocketTask?
  private var closed = false
  // Plain HTTP only: the page names a stand-in host, the environment's servers expect the real one.
  private var toServer = T3HostSwap(T3Loopback.hosts.map { (from: $0.standIn, to: $0.real) })
  private var toPage = T3HostSwap([
    (from: T3Loopback.localhost.real, to: T3Loopback.localhost.standIn)
  ])
  /// The ports this connection's requests named with the `127.0.0.1` stand-in; empty for none.
  private var numericPorts: [[UInt8]] = []
  private var upgraded = false

  init(
    connection: NWConnection,
    queue: DispatchQueue,
    requestAccess: @escaping T3SocksListener.AccessRequest,
    onOutcome: @escaping (T3TunnelFailure?) -> Void,
    onClose: @escaping (T3SocksConnection) -> Void
  ) {
    self.connection = connection
    self.queue = queue
    self.requestAccess = requestAccess
    self.onOutcome = onOutcome
    self.onClose = onClose
  }

  func start() {
    connection.stateUpdateHandler = { [weak self] state in
      switch state {
      case .failed, .cancelled: self?.close()
      default: break
      }
    }
    connection.start(queue: queue)
    readHandshake()
  }

  func close() {
    guard !closed else { return }
    closed = true
    tunnel?.cancel(with: .normalClosure, reason: nil)
    connection.cancel()
    onClose(self)
  }

  /// Sends the final bytes, then closes once they are written.
  private func finish(_ data: Data?) {
    connection.send(
      content: data, contentContext: .finalMessage, isComplete: true,
      completion: .contentProcessed { [weak self] _ in self?.queue.async { self?.close() } }
    )
  }

  private func readHandshake() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) {
      [weak self] data, _, isComplete, error in
      guard let self, !closed else { return }
      if let data { received.append(contentsOf: data) }
      if !greeted {
        guard received.count >= 2, received.count >= 2 + Int(received[1]) else {
          return isComplete || error != nil ? close() : readHandshake()
        }
        let methods = received[2..<(2 + Int(received[1]))]
        guard received[0] == 5, methods.contains(0) else { return finish(Data([5, 0xff])) }
        connection.send(content: Data([5, 0]), completion: .idempotent)
        received.removeFirst(2 + Int(received[1]))
        greeted = true
      }
      switch parseConnect(received) {
      case nil:
        if isComplete || error != nil { close() } else { readHandshake() }
      case .refuse(let code):
        T3TunnelDiagnostics.shared.note { $0.refused = "\(code)" }
        finish(socksReply(code))
      case .connect(let port, let consumed):
        received.removeFirst(consumed)
        T3TunnelDiagnostics.shared.note { $0.asked += 1 }
        requestAccess { [weak self] url in
          T3TunnelDiagnostics.shared.note { url == nil ? ($0.denied += 1) : ($0.granted += 1) }
          self?.queue.async { self?.openTunnel(base: url, port: port) }
        }
      }
    }
  }

  private func openTunnel(base: String?, port: UInt16) {
    guard !closed else { return }
    guard let base, var components = URLComponents(string: base) else {
      onOutcome(.environment)
      return finish(socksReply(replyFailure))
    }
    components.queryItems = (components.queryItems ?? []) + [
      URLQueryItem(name: "port", value: String(port))
    ]
    guard let url = components.url else { return finish(socksReply(replyFailure)) }
    // The same budget as the access request, so a stalled upgrade refuses the page promptly.
    let tunnel = URLSession.shared.webSocketTask(with: URLRequest(url: url, timeoutInterval: 15))
    tunnel.maximumMessageSize = 16 * 1024 * 1024
    self.tunnel = tunnel
    tunnel.resume()
    // A pong is the first sign the handshake succeeded; until then the page gets no reply.
    tunnel.sendPing { [weak self] error in
      if let error { T3TunnelDiagnostics.shared.note { $0.tunnelError = error.localizedDescription } }
      self?.queue.async {
        guard let self, !self.closed else { return }
        if error != nil {
          let response = tunnel.response as? HTTPURLResponse
          self.onOutcome(
            T3TunnelFailure.classify(
              status: response?.statusCode,
              portRefused: response?.value(forHTTPHeaderField: "x-t3-tunnel-port-refused") != nil
            ))
          return self.finish(socksReply(replyFailure))
        }
        self.onOutcome(nil)
        self.connection.send(content: socksReply(replySucceeded), completion: .idempotent)
        if !self.received.isEmpty {
          let early = Data(self.received)
          self.received = []
          tunnel.send(.data(self.swapToServer(early))) { _ in }
        }
        self.pumpToTunnel(tunnel)
        self.pumpFromTunnel(tunnel)
      }
    }
  }

  /// The page's first bytes decide: a TLS handshake is left alone, anything else is plain HTTP.
  private func swapToServer(_ data: Data) -> Data {
    if !toServer.isDecided {
      let plain = data.first != 0x16
      toServer.decide(plain)
      toPage.decide(plain)
    }
    guard toServer.isEnabled else { return data }
    let known = numericPorts.count
    let swapped = toServer.apply(data, numericPorts: &numericPorts)
    // A request naming the `127.0.0.1` stand-in comes from a page opened there, whichever host it
    // calls, so only its replies get that address swapped, and only with a port the page named.
    if numericPorts.count != known && !upgraded {
      toPage = T3HostSwap(
        T3Loopback.hosts.map { (from: $0.real, to: $0.standIn) }, numericPorts: numericPorts
      )
      toPage.decide(true)
    }
    return swapped
  }

  private func swapToPage(_ data: Data) -> Data {
    guard toPage.isEnabled else { return data }
    // A WebSocket's messages are the app's data, and the page's frames are masked on the way
    // back, so a `127.0.0.1` swapped in one could never be restored.
    if !upgraded && !numericPorts.isEmpty && data.starts(with: T3HostSwap.upgradeLine) {
      upgraded = true
      toPage = T3HostSwap([(from: T3Loopback.localhost.real, to: T3Loopback.localhost.standIn)])
      toPage.decide(true)
    }
    return toPage.apply(data)
  }

  // Each direction asks for the next chunk only after the previous one is written, so a slow
  // side slows the other instead of piling up in memory.
  private func pumpToTunnel(_ tunnel: URLSessionWebSocketTask) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) {
      [weak self] data, _, isComplete, error in
      guard let self, !closed else { return }
      if let data, !data.isEmpty {
        let data = swapToServer(data)
        tunnel.send(.data(data)) { [weak self] error in
          self?.queue.async {
            guard let self, !self.closed else { return }
            if error != nil { self.close() } else if isComplete { self.close() } else {
              self.pumpToTunnel(tunnel)
            }
          }
        }
      } else if isComplete || error != nil {
        close()
      } else {
        pumpToTunnel(tunnel)
      }
    }
  }

  private func pumpFromTunnel(_ tunnel: URLSessionWebSocketTask) {
    tunnel.receive { [weak self] result in
      self?.queue.async {
        guard let self, !self.closed else { return }
        switch result {
        case .failure:
          // The environment closed its side; flush what the page has not read yet.
          self.finish(nil)
        case .success(let message):
          let data: Data
          switch message {
          case .data(let bytes): data = bytes
          case .string(let text): data = Data(text.utf8)
          @unknown default: data = Data()
          }
          self.connection.send(
            content: self.swapToPage(data),
            completion: .contentProcessed { [weak self] error in
              self?.queue.async {
                guard let self, !self.closed else { return }
                if error != nil { self.close() } else { self.pumpFromTunnel(tunnel) }
              }
            }
          )
        }
      }
    }
  }
}

/// Swaps each host for another of the same length within each chunk. Holding back a partial
/// match could stall a reply ending in its first letters, so one split across chunks is missed;
/// the Host header always arrives whole.
struct T3HostSwap {
  static let upgradeLine = Array("HTTP/1.1 101".utf8)
  private static let length = 9
  private static let maxPorts = 8
  private static let schemes = ["http", "https", "ws", "wss"].map { Array($0.utf8) }
  private static let cookieDomain = Array("domain=".utf8)
  private let pairs: [(from: [UInt8], to: [UInt8], isStandIn: Bool, isAddress: Bool)]
  /// Whether a byte starts one of the hosts, so the scan does one lookup for most bytes.
  private let starts: [Bool]
  private let numericPorts: [[UInt8]]
  private(set) var isDecided = false
  private(set) var isEnabled = false

  /// For replies: `numericPorts` are the ports to swap `127.0.0.1` with, an empty one meaning a
  /// web address that writes none.
  init(_ pairs: [(from: String, to: String)], numericPorts: [[UInt8]] = []) {
    self.pairs = pairs.map { pair in
      let from = Array(pair.from.utf8)
      let to = Array(pair.to.utf8)
      precondition(
        from.count == Self.length && to.count == Self.length, "a swap must keep message lengths")
      return (
        from, to, pair.from == T3Loopback.numeric.standIn, pair.from == T3Loopback.numeric.real
      )
    }
    var starts = [Bool](repeating: false, count: 256)
    for pair in self.pairs { starts[Int(pair.from[0])] = true }
    self.starts = starts
    self.numericPorts = numericPorts
  }

  mutating func decide(_ enabled: Bool) {
    isDecided = true
    isEnabled = enabled
  }

  func apply(_ data: Data) -> Data {
    var ports: [[UInt8]] = []
    return apply(data, numericPorts: &ports)
  }

  /// `numericPorts` gains each port that follows a swapped `127.0.0.1` stand-in.
  func apply(_ data: Data, numericPorts: inout [[UInt8]]) -> Data {
    var data = data
    data.withUnsafeMutableBytes { (raw: UnsafeMutableRawBufferPointer) in
      let bytes = raw.bindMemory(to: UInt8.self)
      let last = bytes.count - Self.length
      starts.withUnsafeBufferPointer { starts in
        var index = 0
        while index <= last {
          if starts[Int(bytes[index])], let pair = match(bytes, at: index) {
            for offset in 0..<Self.length { bytes[index + offset] = pair.to[offset] }
            index += Self.length
            if pair.isStandIn, numericPorts.count < Self.maxPorts {
              let port = Self.port(bytes, at: index).map { Array(bytes[$0]) } ?? []
              if !numericPorts.contains(port) { numericPorts.append(port) }
            }
          } else {
            index += 1
          }
        }
      }
    }
    return data
  }

  private func match(_ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int)
    -> (to: [UInt8], isStandIn: Bool)?
  {
    for pair in pairs where bytes[index] == pair.from[0] {
      var offset = 1
      while offset < Self.length, bytes[index + offset] == pair.from[offset] { offset += 1 }
      guard offset == Self.length else { continue }
      if pair.isAddress && !isPageAddress(bytes, at: index) { continue }
      return (pair.to, pair.isStandIn)
    }
    return nil
  }

  /// `127.0.0.1` is also data the page may send back in a WebSocket frame, where it can't be
  /// restored: a form default, a database address, another service's URL. So it is swapped only
  /// where it means the page: with a port the page named, in a cookie's Domain, or compared.
  private func isPageAddress(_ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int) -> Bool {
    guard Self.isWholeAddress(bytes, at: index) else { return false }
    let end = index + Self.length
    if let port = Self.port(bytes, at: end) {
      return numericPorts.contains { $0.elementsEqual(bytes[port]) }
    }
    if numericPorts.contains([]) && Self.followsWebScheme(bytes, at: index) { return true }
    return Self.follows(Self.cookieDomain, bytes, at: index) || Self.isCompared(bytes, at: index)
  }

  /// Where the digits after a colon at `index` are, or nil when no port is written there.
  private static func port(_ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int)
    -> Range<Int>?
  {
    guard index < bytes.count, bytes[index] == UInt8(ascii: ":") else { return nil }
    var end = index + 1
    while end < bytes.count, end - index <= 5, isDigit(bytes[end]) { end += 1 }
    guard end > index + 1, end == bytes.count || !isDigit(bytes[end]) else { return nil }
    return (index + 1)..<end
  }

  /// `http://`, and `http:\/\/` as JSON encoders that escape slashes write it.
  private static func followsWebScheme(_ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int)
    -> Bool
  {
    let slash = UInt8(ascii: "/")
    let escape = UInt8(ascii: "\\")
    var end = index
    if end >= 2, bytes[end - 1] == slash, bytes[end - 2] == slash {
      end -= 2
    } else if end >= 4, bytes[end - 1] == slash, bytes[end - 2] == escape,
      bytes[end - 3] == slash, bytes[end - 4] == escape
    {
      end -= 4
    } else {
      return false
    }
    guard end >= 1, bytes[end - 1] == UInt8(ascii: ":") else { return false }
    return schemes.contains { follows($0, bytes, at: end - 1) }
  }

  private static func follows(
    _ word: [UInt8], _ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int
  ) -> Bool {
    guard index >= word.count else { return false }
    for offset in 0..<word.count where bytes[index - word.count + offset] | 0x20 != word[offset] {
      return false
    }
    return true
  }

  /// A quoted `"127.0.0.1"` next to `==` or `!=`, as a script checks `location.hostname`.
  private static func isCompared(_ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int)
    -> Bool
  {
    let end = index + length
    guard index >= 1, end < bytes.count, bytes[index - 1] == bytes[end],
      [UInt8(ascii: "\""), UInt8(ascii: "'"), UInt8(ascii: "`")].contains(bytes[end])
    else { return false }
    let space = UInt8(ascii: " ")
    let equals = UInt8(ascii: "=")
    let isOperator = { (first: UInt8) in first == equals || first == UInt8(ascii: "!") }
    var before = index - 2
    if before >= 0, bytes[before] == space { before -= 1 }
    if before >= 1, bytes[before] == equals, isOperator(bytes[before - 1]) { return true }
    var after = end + 1
    if after < bytes.count, bytes[after] == space { after += 1 }
    return after + 1 < bytes.count && isOperator(bytes[after]) && bytes[after + 1] == equals
  }

  private static func isDigit(_ byte: UInt8) -> Bool { byte >= 0x30 && byte <= 0x39 }

  /// `127.0.0.10`, `10.127.0.0.1` and `127.0.0.1.nip.io` are other addresses.
  private static func isWholeAddress(_ bytes: UnsafeMutableBufferPointer<UInt8>, at index: Int)
    -> Bool
  {
    let isLetter = { (byte: UInt8) in (byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x7a }
    let dot = UInt8(ascii: ".")
    if index > 0, isDigit(bytes[index - 1]) || bytes[index - 1] == dot { return false }
    let end = index + length
    guard end < bytes.count else { return true }
    if isDigit(bytes[end]) { return false }
    if bytes[end] == dot, end + 1 < bytes.count {
      return !isDigit(bytes[end + 1]) && !isLetter(bytes[end + 1])
    }
    return true
  }
}

/// Real iPhones never send loopback addresses to a webview's proxy (the simulator does), so the
/// views load them under a stand-in host the proxy does carry, and show the real one instead.
/// `127.0.0.1` has its own, so a server that checks Host sees the address that was opened; every
/// other loopback host is `localhost`. A stand-in is as long as its host, so the proxy can swap
/// the two in plain HTTP without changing a message's length.
enum T3Loopback {
  static let localhost = (real: "localhost", standIn: "t3lo.test")
  static let numeric = (real: "127.0.0.1", standIn: "t3ip.test")
  static let hosts = [localhost, numeric]

  static func isLoopbackHost(_ host: String) -> Bool {
    let host = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    if host == "localhost" || host.hasSuffix(".localhost") { return true }
    if let address = IPv4Address(host) { return address.rawValue.first == 127 }
    if let address = IPv6Address(host) { return address.isLoopback }
    return false
  }

  static func standIn(_ url: URL) -> URL {
    guard let host = url.host(percentEncoded: false), isLoopbackHost(host) else { return url }
    return replacingHost(url, with: (host == numeric.real ? numeric : localhost).standIn)
  }

  /// Where a navigation goes: loopback to its stand-in, and another site with the real host put
  /// back in its address, since nothing restores a return address once it has left the proxy.
  static func destination(_ url: URL) -> URL {
    guard let host = url.host(percentEncoded: false)?.lowercased() else { return url }
    if isLoopbackHost(host) { return standIn(url) }
    if hosts.contains(where: { $0.standIn == host }) { return url }
    let address = hosts.reduce(url.absoluteString) {
      $0.replacingOccurrences(of: $1.standIn, with: $1.real)
    }
    return URL(string: address) ?? url
  }

  static func shown(_ url: URL) -> URL {
    let host = url.host(percentEncoded: false)?.lowercased()
    guard let real = hosts.first(where: { $0.standIn == host })?.real else { return url }
    return replacingHost(url, with: real)
  }

  private static func replacingHost(_ url: URL, with host: String) -> URL {
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
      return url
    }
    components.host = host
    return components.url ?? url
  }
}

// What the proxy saw, shown with the page error so a report carries it.
final class T3TunnelDiagnostics {
  struct Counts {
    var accepted = 0
    var asked = 0
    var granted = 0
    var denied = 0
    var refused = "-"
    var tunnelError = "-"
  }

  static let shared = T3TunnelDiagnostics()
  private let lock = NSLock()
  private var counts = Counts()

  func note(_ update: (inout Counts) -> Void) { lock.withLock { update(&counts) } }
  var summary: String {
    lock.withLock {
      "accepted \(counts.accepted), asked \(counts.asked), granted \(counts.granted), denied \(counts.denied), refused \(counts.refused), tunnel \(counts.tunnelError)"
    }
  }
}
