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
  private var afterCancellation: (() -> Void)?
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
    // Rebind only the listening socket. Existing previews keep their accepted connections.
    // The old listener owns its port until cancellation completes.
    if let listener, listener.state == .ready {
      afterCancellation = { [weak self] in
        self?.start(port: port, onReady: onReady, onFailed: onFailed)
      }
      listener.cancel()
      return
    }
    listener?.cancel()
    listener = nil
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(
      host: "127.0.0.1", port: port.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
    )
    guard let listener = try? NWListener(using: parameters) else { return onFailed() }
    self.listener = listener
    listener.stateUpdateHandler = { [weak self, weak listener] state in
      DispatchQueue.main.async {
        guard let self, let listener, self.listener === listener else { return }
        if let restart = self.afterCancellation {
          guard case .cancelled = state else { return }
          self.afterCancellation = nil
          self.listener = nil
          return restart()
        }
        switch state {
        case .ready: if let port = listener.port?.rawValue { onReady(port) }
        case .failed: onFailed()
        default: break
        }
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
  private var hosts = T3HostSwap(name: "", port: 0)
  private var isPlain: Bool?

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
        hosts = T3HostSwap(name: name, port: port)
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
    let isPlain = self.isPlain ?? (data.first != 0x16)
    self.isPlain = isPlain
    return isPlain ? hosts.toServer(data) : data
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
            content: self.isPlain == true ? self.hosts.toPage(data) : data,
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

/// Swaps the real hosts and their stand-ins, all of one length, within each chunk. Holding back a
/// partial match could stall a reply ending in its first letters, so one split across chunks is
/// missed; the Host header always arrives whole.
///
/// A page at 127.0.0.1 sees its own stand-in wherever the server wrote `localhost`, so its checks
/// for a local host pass. `127.0.0.1` is often data or text, so there only the URLs a page loads
/// swap, to upper case: WebKit reads it as the same host, and what a page sends back is restored.
struct T3HostSwap {
  private static let localhost = Array("localhost".utf8)
  private static let address = Array("127.0.0.1".utf8)
  private static let localhostStandIn = Array(T3Loopback.localhostStandIn.utf8)
  private static let addressStandIn = Array(T3Loopback.addressStandIn.utf8)
  private static let addressStandInInURL = Array(T3Loopback.addressStandIn.uppercased().utf8)

  private let isAddress: Bool
  private let port: [UInt8]

  init(name: String, port: UInt16) {
    isAddress = name == T3Loopback.addressStandIn
    self.port = Array(String(port).utf8)
  }

  func toServer(_ data: Data) -> Data {
    let headers = headers(of: data, isReply: false)
    return swap(data, starts: ("l.", "n.", "N.")) { bytes, index in
      let name = bytes[index..<(index + Self.address.count)]
      if name.elementsEqual(Self.localhostStandIn) { return Self.localhost }
      if name.elementsEqual(Self.addressStandInInURL) { return Self.address }
      guard name.elementsEqual(Self.addressStandIn) else { return nil }
      let before = bytes[..<index]
      let isHost = headers.contains(index) && (ends(before, "//") || ends(before, "ost: "))
      return isHost ? Self.address : Self.localhost
    }
  }

  func toPage(_ data: Data) -> Data {
    let headers = headers(of: data, isReply: true)
    return swap(data, starts: ("lo", "12", "12")) { bytes, index in
      let end = index + Self.address.count
      let name = bytes[index..<end]
      let after = bytes[end...]
      if name.elementsEqual(Self.localhost) {
        return isAddress && !namesOtherPort(after) ? Self.addressStandIn : Self.localhostStandIn
      }
      guard isAddress || headers.contains(index), name.elementsEqual(Self.address),
        !continuesName(after)
      else { return nil }
      let before = bytes[..<index]
      if headers.contains(index) {
        return ends(before, "//") || ends(before, "omain=") ? Self.addressStandIn : nil
      }
      return isLoadedURL(before) ? Self.addressStandInInURL : nil
    }
  }

  private func swap(
    _ data: Data, starts: (StaticString, StaticString, StaticString),
    _ replacement: ([UInt8], Int) -> [UInt8]?
  ) -> Data {
    let pair = { (text: StaticString) in UInt16(text.utf8Start[0]) << 8 | UInt16(text.utf8Start[1]) }
    let (first, second, third) = (pair(starts.0), pair(starts.1), pair(starts.2))
    var bytes = [UInt8](data)
    var index = 0
    while index + Self.address.count <= bytes.count {
      let start = UInt16(bytes[index]) << 8 | UInt16(bytes[index + 1])
      if start == first || start == second || start == third,
        let host = replacement(bytes, index)
      {
        for offset in host.indices { bytes[index + offset] = host[offset] }
        index += host.count
      } else {
        index += 1
      }
    }
    return Data(bytes)
  }

  /// The header lines of a request or reply that starts in this chunk, without its first line.
  /// Its first bytes tell, so the rest of a long body is not searched.
  private func headers(of data: Data, isReply: Bool) -> Range<Int> {
    let isStart =
      isReply
      ? data.starts(with: "HTTP/1.".utf8)
      : data.prefix(8).firstIndex(of: UInt8(ascii: " ")).map {
        data[$0...].starts(with: " /".utf8)
      } ?? false
    let lineEnd = Data("\r\n".utf8)
    guard isStart, let first = data.range(of: lineEnd),
      isReply || data[..<first.lowerBound].suffix(9).elementsEqual(" HTTP/1.1".utf8)
    else { return 0..<0 }
    let end = data.range(of: lineEnd + lineEnd, in: first.lowerBound..<data.endIndex)
    let start = first.lowerBound - data.startIndex
    return start..<((end?.lowerBound ?? data.endIndex) - data.startIndex)
  }

  /// `localhost` with another port is another server, which may accept only that name.
  private func namesOtherPort(_ after: ArraySlice<UInt8>) -> Bool {
    guard after.first == UInt8(ascii: ":") else { return false }
    let digits = after.dropFirst().prefix(6).prefix { (0x30...0x39).contains($0) }
    return !digits.isEmpty && !digits.elementsEqual(port)
  }

  /// 127.0.0.10 and 127.0.0.1.nip.io are other hosts.
  private func continuesName(_ after: ArraySlice<UInt8>) -> Bool {
    guard let next = after.first else { return false }
    return next == UInt8(ascii: ".") || next == UInt8(ascii: "-") || (0x30...0x39).contains(next)
      || (0x61...0x7a).contains(next | 0x20)
  }

  /// Whether the address follows a quote or `url(` and a web scheme, as in `"src":"http://`. In
  /// running text, such as `curl http://127.0.0.1`, it is there to read or copy.
  private func isLoadedURL(_ before: ArraySlice<UInt8>) -> Bool {
    guard let start = dropSlash(before).flatMap(dropSlash) else { return false }
    let scheme = ["http:", "https:", "ws:", "wss:"].first { ends(start, $0) } ?? ""
    let opening = start.dropLast(scheme.utf8.count)
    return ["\"", "'", "`", "url("].contains { ends(opening, $0) }
  }

  /// JSON can write a slash as `\/` or `\u002F`, with more backslashes when it holds other JSON.
  private func dropSlash(_ bytes: ArraySlice<UInt8>) -> ArraySlice<UInt8>? {
    guard let slash = ["/", "\\u002F", "\\u002f"].first(where: { ends(bytes, $0) }) else {
      return nil
    }
    var rest = bytes.dropLast(slash.utf8.count)
    // `removeLast` would copy the whole reply.
    while rest.last == UInt8(ascii: "\\") { rest = rest.dropLast() }
    return rest
  }

  private func ends(_ bytes: ArraySlice<UInt8>, _ text: String) -> Bool {
    bytes.suffix(text.utf8.count).elementsEqual(text.utf8)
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
