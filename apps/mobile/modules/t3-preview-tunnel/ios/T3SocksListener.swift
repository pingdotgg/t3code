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
  if T3Loopback.hostsByStandIn[name] != nil { return true }
  if let address = IPv4Address(name) { return address.rawValue.first == 127 }
  if let address = IPv6Address(name) { return address.isLoopback }
  return false
}

private enum SocksRequest {
  case connect(name: String, port: UInt16, consumed: Int)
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
  let name = data[3] == 3 ? String(decoding: host.dropFirst(), as: UTF8.self).lowercased() : ""
  let loopback: Bool
  switch data[3] {
  case 1: loopback = host[0] == 127
  case 4: loopback = IPv6Address(Data(host))?.isLoopback ?? false
  default: loopback = isLoopbackName(name)
  }
  guard loopback else { return .refuse(replyNotAllowed) }
  let port = UInt16(data[end - 2]) << 8 | UInt16(data[end - 1])
  return .connect(name: name, port: port, consumed: end)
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
  // Plain HTTP only: the page names the stand-in hosts, the environment's servers the real ones.
  // Both swap on every connection, since a page under one name can load from the other.
  private var toServer = T3HostSwap(T3Loopback.hostsByStandIn.map { (from: $0.key, to: $0.value) })
  private var toPage = T3HostSwap([])
  private var replyStart: [UInt8] = []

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
      case .connect(let name, let port, let consumed):
        toPage = T3HostSwap(
          T3Loopback.hostsByStandIn.map { (from: $0.value, to: $0.key) },
          fromAddress: T3Loopback.hostsByStandIn[name] == "127.0.0.1")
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
    return toServer.isEnabled ? toServer.apply(data) : data
  }

  /// A WebSocket's messages can carry any data, so an address in them stays as it is. `localhost`
  /// still swaps there, since a page can open the URLs it is sent.
  private func swapToPage(_ data: Data) -> Data {
    guard toPage.isEnabled else { return data }
    let upgrade = Array("HTTP/1.1 101".utf8)
    if replyStart.count < upgrade.count {
      replyStart += data.prefix(upgrade.count - replyStart.count)
      if replyStart == upgrade { toPage.keepNamesOnly() }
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

private func isDigit(_ byte: UInt8?) -> Bool { byte.map { (0x30...0x39).contains($0) } ?? false }

private func isLetterOrDigit(_ byte: UInt8?) -> Bool {
  isDigit(byte) || byte.map { (0x61...0x7a).contains($0 | 0x20) } ?? false
}

/// Swaps strings for others of the same length within each chunk. Holding back a partial
/// match could stall a reply ending in its first letters, so one split across chunks is missed;
/// the Host header always arrives whole.
struct T3HostSwap {
  private var swaps: [(from: [UInt8], to: [UInt8])]
  private let fromAddress: Bool
  // The swaps a byte comes first in, and second in, as one bit each. Checking both at once skips
  // nearly every byte with a single branch that the CPU predicts well.
  private var firsts = [UInt8](repeating: 0, count: 256)
  private var seconds = [UInt8](repeating: 0, count: 256)
  private(set) var isDecided = false
  private(set) var isEnabled = false

  init(_ swaps: [(from: String, to: String)], fromAddress: Bool = false) {
    self.fromAddress = fromAddress
    self.swaps = swaps.map { (from: Array($0.from.utf8), to: Array($0.to.utf8)) }
    precondition(
      self.swaps.allSatisfy { $0.from.count == $0.to.count }, "a swap must keep message lengths")
    for (bit, swap) in self.swaps.enumerated() {
      firsts[Int(swap.from[0])] |= 1 << bit
      seconds[Int(swap.from[1])] |= 1 << bit
    }
  }

  mutating func decide(_ enabled: Bool) {
    isDecided = true
    isEnabled = enabled
  }

  mutating func keepNamesOnly() {
    swaps.removeAll { isDigit($0.from.last) }
  }

  func apply(_ data: Data) -> Data {
    var bytes = [UInt8](data)
    var index = 0
    while index + 1 < bytes.count {
      if firsts[Int(bytes[index])] & seconds[Int(bytes[index + 1])] != 0 {
        index = swapName(in: &bytes, at: index)
      } else {
        index += 1
      }
    }
    return Data(bytes)
  }

  /// Returns where to look next. Inlined, this would slow the loop above.
  @inline(never)
  private func swapName(in bytes: inout [UInt8], at start: Int) -> Int {
    for (from, to) in swaps where bytes[start] == from[0] {
      guard let end = matchEnd(of: from, to: to, in: bytes, at: start) else { continue }
      if isDigit(from.last) {
        let isPattern = end - start > from.count
        guard namesHost(before: bytes[..<start], after: bytes[end...], isPattern: isPattern),
          isWholeAddress(in: bytes, from: start, to: end)
        else { continue }
      }
      var index = start
      for (old, new) in zip(from, to) {
        // Only the escapes matched above lie between.
        while bytes[index] != old { index += 1 }
        bytes[index] = new
        index += 1
      }
      return end
    }
    return start + 1
  }

  /// 127.0.0.1 is also part of 127.0.0.10, 127.0.0.1.nip.io and ::ffff:127.0.0.1, other addresses.
  private func isWholeAddress(in bytes: [UInt8], from start: Int, to end: Int) -> Bool {
    let before = bytes[..<start]
    let after = bytes[end...]
    if isDigit(before.last) || isDigit(after.first) { return false }
    if after.first == UInt8(ascii: "."), isLetterOrDigit(after.dropFirst().first) { return false }
    // A single colon can also come before the address itself, as in the pattern `(?:127.0.0.1)`.
    if ends(before, with: "::") || ends(before, with: "ffff:") || ends(before, with: "FFFF:") {
      return false
    }
    return true
  }

  /// Pages also hold 127.0.0.1 as data, as in `{"clientIp":"127.0.0.1"}`, which must stay as it is.
  /// A page at 127.0.0.1 needs the stand-in in web URLs, cookie domains and checks of its own host.
  /// Replies from localhost need it only to let such a page read them.
  private func namesHost(
    before: ArraySlice<UInt8>, after: ArraySlice<UInt8>, isPattern: Bool
  ) -> Bool {
    guard fromAddress else {
      return before.last == UInt8(ascii: "/")
        && lowercased(before.suffix(36)) == "access-control-allow-origin: http://"
    }
    if let start = dropSlash(before).flatMap(dropSlash) {
      guard start.last == UInt8(ascii: ":") else { return true }
      let scheme = start.dropLast().suffix(6).reversed().prefix { isLetterOrDigit($0) }
      return ["", "http", "https", "ws", "wss"].contains(lowercased(scheme.reversed()))
    }
    if before.last == UInt8(ascii: "=") { return lowercased(before.suffix(7)) == "domain=" }
    return isHostCheck(before: before, after: after, isPattern: isPattern)
  }

  /// Whether code compares a host with the address, as in `hostname === "127.0.0.1"`,
  /// `["localhost", "127.0.0.1"]` or `/^127\.0\.0\.1$/`. One about another value names no host.
  private func isHostCheck(
    before: ArraySlice<UInt8>, after: ArraySlice<UInt8>, isPattern: Bool
  ) -> Bool {
    let pipe = UInt8(ascii: "|")
    let isQuoted = before.last.map { "\"'`".utf8.contains($0) } ?? false
    guard isPattern || isQuoted || before.last == pipe || after.first == pipe else { return false }
    var left = before
    while let byte = left.last, "\"'`\\ ".utf8.contains(byte) { left = left.dropLast() }
    let right = after.prefix(8).drop { "\"'`\\ ".utf8.contains($0) }.prefix(2)
    let isCompared =
      ["==", "!=", "case"].contains { ends(left, with: $0) }
      || right.elementsEqual("==".utf8) || right.elementsEqual("!=".utf8)
    let isListed = left.last.map { "[,(|".utf8.contains($0) } ?? false || after.first == pipe
    guard isPattern || isCompared || isListed else { return false }
    let isNearby = { (text: String) in
      mentions(text, in: before.suffix(64)) || mentions(text, in: after.prefix(64))
    }
    // An earlier `localhost` was already swapped.
    if isNearby("localhost") || isNearby(T3Loopback.standInHost) { return true }
    return (isPattern || isCompared) && isNearby("host")
  }

  /// In any letter case, and without building a string for each address in a long list of them.
  private func mentions(_ text: String, in bytes: ArraySlice<UInt8>) -> Bool {
    let length = text.utf8.count
    guard let first = text.utf8.first, bytes.count >= length else { return false }
    return bytes.indices.dropLast(length - 1).contains { start in
      bytes[start] | 0x20 == first
        && zip(bytes[start..<(start + length)], text.utf8).allSatisfy { $0 | 0x20 == $1 }
    }
  }

  private func lowercased(_ bytes: some Collection<UInt8>) -> String {
    String(decoding: bytes, as: UTF8.self).lowercased()
  }

  /// JSON can write a slash as `\/` or `\u002F`, with more backslashes when it holds other JSON.
  private func dropSlash(_ bytes: ArraySlice<UInt8>) -> ArraySlice<UInt8>? {
    guard let slash = ["/", "\\u002F", "\\u002f"].first(where: { ends(bytes, with: $0) }) else {
      return nil
    }
    var rest = bytes.dropLast(slash.utf8.count)
    // `removeLast` would copy the whole reply.
    while rest.last == UInt8(ascii: "\\") { rest = rest.dropLast() }
    return rest
  }

  private func ends(_ bytes: ArraySlice<UInt8>, with text: String) -> Bool {
    bytes.suffix(text.utf8.count).elementsEqual(text.utf8)
  }

  /// Dots both names share can be escaped, as in the pattern `127\.0\.0\.1`, and again by JSON or
  /// a form. A page's check of its own host must match, and what it sends back must be unchanged.
  private func matchEnd(of from: [UInt8], to: [UInt8], in bytes: [UInt8], at start: Int) -> Int? {
    var place = start
    for index in from.indices {
      if from[index] == UInt8(ascii: "."), to[index] == from[index] {
        while let length = escapeLength(in: bytes, at: place) { place += length }
      }
      guard place < bytes.count, bytes[place] == from[index] else { return nil }
      place += 1
    }
    return place
  }

  private func escapeLength(in bytes: [UInt8], at place: Int) -> Int? {
    if place < bytes.count, bytes[place] == UInt8(ascii: "\\") { return 1 }
    return bytes[place...].starts(with: "%5C".utf8) ? 3 : nil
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
