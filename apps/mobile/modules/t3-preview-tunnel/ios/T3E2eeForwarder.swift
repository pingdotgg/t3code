import Foundation
import Network
import os

private let log = Logger(subsystem: "com.t3tools.preview-tunnel", category: "e2ee")

/// A TCP listener on 127.0.0.1. `port` asks for a specific port, so a restarted listener keeps
/// the address its users were given.
func makeLoopbackListener(port: UInt16?) -> NWListener? {
  let parameters = NWParameters.tcp
  parameters.allowLocalEndpointReuse = true
  parameters.requiredLocalEndpoint = .hostPort(
    host: "127.0.0.1", port: port.flatMap(NWEndpoint.Port.init(rawValue:)) ?? .any
  )
  return try? NWListener(using: parameters)
}

enum T3E2eeForwarderError: Error, CustomStringConvertible {
  case invalidTunnelUrl
  case invalidPin
  case invalidDeviceSeed
  case deviceKeyFailed
  case listenFailed
  case keyMismatch
  case unreachable(String)

  var code: String {
    switch self {
    case .keyMismatch: return "ERR_E2EE_KEY_MISMATCH"
    case .unreachable: return "ERR_E2EE_UNREACHABLE"
    default: return "ERR_E2EE_FORWARDER"
    }
  }

  var description: String {
    switch self {
    case .invalidTunnelUrl: return "The tunnel URL must be a ws:// or wss:// URL."
    case .invalidPin: return "The pin must be base64url SHA-256 (43 characters, no padding)."
    case .invalidDeviceSeed: return "The device seed must be 32 bytes as base64url (43 characters, no padding)."
    case .deviceKeyFailed: return "Could not create this device's TLS key."
    case .listenFailed: return "Could not listen on 127.0.0.1."
    case .keyMismatch: return "The host's TLS key does not match the pin."
    case .unreachable(let reason): return "Could not reach the host over the tunnel: \(reason)"
    }
  }
}

/// One forwarder per (tunnel URL, pin), shared by every caller that asks for the same pair.
final class T3E2eeForwarders: @unchecked Sendable {
  static let shared = T3E2eeForwarders()

  private let lock = NSLock()
  private var forwarders: [String: T3E2eeForwarder] = [:]
  /// The last seed's key. A device has one seed, so this builds it once.
  private var identity: T3DeviceIdentity?

  /// Proves the host holds the pinned key, then reuses the running forwarder for the pair,
  /// restarting it if iOS tore its listener down. One that lost its port is replaced.
  /// Connections accepted from then on present `deviceSeed`'s key; the check itself doesn't.
  func open(
    tunnelUrl: String, pin: String, deviceSeed: String,
    completion: @escaping (Result<Int, T3E2eeForwarderError>) -> Void
  ) {
    guard let url = URL(string: tunnelUrl), ["ws", "wss"].contains(url.scheme?.lowercased())
    else { return completion(.failure(.invalidTunnelUrl)) }
    guard Self.bytes32(pin) != nil else { return completion(.failure(.invalidPin)) }
    guard let seed = Self.bytes32(deviceSeed) else {
      return completion(.failure(.invalidDeviceSeed))
    }
    guard let identity = identity(seed: seed) else {
      return completion(.failure(.deviceKeyFailed))
    }
    T3E2eeHostCheck.run(tunnelUrl: url, pin: pin) { [self] verified in
      if case .failure(let error) = verified { return completion(.failure(error)) }
      let forwarder: T3E2eeForwarder = lock.withLock {
        let key = "\(tunnelUrl)\n\(pin)"
        if let existing = forwarders[key], !existing.isStopped {
          existing.use(identity)
          return existing
        }
        let forwarder = T3E2eeForwarder(tunnelUrl: url, pin: pin, identity: identity)
        forwarders[key] = forwarder
        return forwarder
      }
      forwarder.ensureListening { port in
        completion(port.map { .success(Int($0)) } ?? .failure(.listenFailed))
      }
    }
  }

  /// The port the pair's forwarder is listening on right now, or nil. Answers from memory.
  func port(tunnelUrl: String, pin: String) -> Int? {
    let forwarder = lock.withLock { forwarders["\(tunnelUrl)\n\(pin)"] }
    return forwarder?.listeningPort.map(Int.init)
  }

  func close(port: Int) {
    let closing: [T3E2eeForwarder] = lock.withLock {
      let matches = forwarders.filter { $0.value.port.map(Int.init) == port }
      for key in matches.keys { forwarders.removeValue(forKey: key) }
      return Array(matches.values)
    }
    for forwarder in closing { forwarder.stop() }
  }

  private func identity(seed: Data) -> T3DeviceIdentity? {
    lock.withLock {
      if identity?.seed != seed { identity = try? T3DeviceIdentity(seed: seed) }
      return identity
    }
  }

  /// Decodes 32 bytes of unpadded base64url, the form of both a pin and a device seed.
  private static func bytes32(_ text: String) -> Data? {
    guard text.count == 43, !text.contains(where: { "+/=".contains($0) }) else { return nil }
    let base64 = text.replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    return Data(base64Encoded: base64 + "=")
  }
}

/// One WebSocket and one pinned TLS handshake, closed with close_notify before any app data. It
/// has its own pump thread so it never outlives, or waits behind, a forwarder's connections.
private final class T3E2eeHostCheck {
  private let thread = T3PumpThread(name: "com.t3tools.e2ee-forwarder.check")
  private let tunnel: URLSessionWebSocketTask
  private let pin: String
  private var pump: T3TlsPump?
  private var completion: ((Result<Void, T3E2eeForwarderError>) -> Void)?

  static func run(
    tunnelUrl: URL, pin: String,
    completion: @escaping (Result<Void, T3E2eeForwarderError>) -> Void
  ) {
    let check = T3E2eeHostCheck(tunnelUrl: tunnelUrl, pin: pin, completion: completion)
    check.thread.async { check.start() }
    DispatchQueue.global().asyncAfter(deadline: .now() + 10) {
      check.thread.async { check.settle(.failure(.unreachable("timed out"))) }
    }
  }

  private init(
    tunnelUrl: URL, pin: String,
    completion: @escaping (Result<Void, T3E2eeForwarderError>) -> Void
  ) {
    tunnel = URLSession.shared.webSocketTask(with: URLRequest(url: tunnelUrl, timeoutInterval: 10))
    self.pin = pin
    self.completion = completion
  }

  private func start() {
    guard let pump = try? T3TlsPump(pin: pin, identity: nil) else {
      return settle(.failure(.unreachable("TLS setup failed")))
    }
    self.pump = pump
    tunnel.resume()
    send(pump.start().toServer)
    read()
  }

  private func read() {
    tunnel.receive { [self] result in
      thread.async { [self] in
        guard completion != nil, let pump else { return }
        let ciphertext: Data
        switch result {
        case .success(.data(let data)): ciphertext = data
        case .failure(let error): return settle(.failure(.unreachable(error.localizedDescription)))
        default: return settle(.failure(.unreachable("unexpected text message")))
        }
        let output = pump.receive(ciphertext: ciphertext)
        switch pump.state {
        case .handshaking:
          send(output.toServer)
          read()
        case .open:
          // Our last handshake flight, then close_notify; the key is proven either way.
          send(output.toServer + pump.close().toServer) { [self] in settle(.success(())) }
        case .closed, .failed:
          settle(.failure(pump.pinRejected ? .keyMismatch : .unreachable("\(pump.state)")))
        }
      }
    }
  }

  private func send(_ chunks: [Data], then next: (() -> Void)? = nil) {
    guard !chunks.isEmpty else { return next?() ?? () }
    tunnel.send(.data(chunks.reduce(Data(), +))) { [self] _ in thread.async { next?() } }
  }

  private func settle(_ result: Result<Void, T3E2eeForwarderError>) {
    guard let completion else { return }
    self.completion = nil
    tunnel.cancel(with: .normalClosure, reason: nil)
    pump?.finish()
    pump = nil
    thread.stop()
    completion(result)
  }
}

/// Any app on the device can connect, so what one can hold open is bounded, as on Android.
private let maxConnections = 64

/// Listens on 127.0.0.1 and carries each accepted connection over its own WebSocket to the
/// host's /api/e2e/tunnel, as TLS that only a server holding the pinned key can read. Bytes pass
/// through unchanged, so keep-alive and WebSocket upgrades inside the tunnel just work.
final class T3E2eeForwarder {
  let tunnelUrl: URL
  let pin: String

  private let queue = DispatchQueue(label: "com.t3tools.e2ee-forwarder")
  private let pumps = T3PumpThread(name: "com.t3tools.e2ee-forwarder.tls")
  private var listener: NWListener?
  /// This and `connections` are touched only on `queue`.
  private var identity: T3DeviceIdentity
  private var connections: [ObjectIdentifier: T3E2eeConnection] = [:]
  private var waiting: [(UInt16?) -> Void] = []
  private var stopped = false
  private var currentPort: UInt16?

  init(tunnelUrl: URL, pin: String, identity: T3DeviceIdentity) {
    self.tunnelUrl = tunnelUrl
    self.pin = pin
    self.identity = identity
  }

  /// The key connections accepted from now on present.
  func use(_ identity: T3DeviceIdentity) {
    queue.async { [self] in self.identity = identity }
  }

  /// The port it was last listening on, kept across restarts.
  var port: UInt16? { queue.sync { currentPort } }

  /// Its port while the listener is up; nil while it restarts or once it is stopped.
  var listeningPort: UInt16? {
    queue.sync { !stopped && listener?.state == .ready ? currentPort : nil }
  }

  /// Stopped by `stop()`, or because it could not get its port back.
  var isStopped: Bool { queue.sync { stopped } }

  /// Calls back with the port once listening, or nil if it could not start.
  func ensureListening(_ done: @escaping (UInt16?) -> Void) {
    queue.async { [self] in
      if stopped { return done(nil) }
      if let currentPort, listener?.state == .ready { return done(currentPort) }
      waiting.append(done)
      guard waiting.count == 1 else { return }
      startListener(attempt: 0)
    }
  }

  func stop() {
    queue.async { [self] in shutDown() }
  }

  private func shutDown() {
    stopped = true
    listener?.cancel()
    listener = nil
    for connection in connections.values { pumps.async { connection.close() } }
    connections.removeAll()
    pumps.stop()
    let waiters = waiting
    waiting = []
    for waiter in waiters { waiter(nil) }
  }

  private func startListener(attempt: Int) {
    listener?.cancel()
    // Never another port: the app keeps sending plaintext to the old one, which any other app
    // could bind once it is free.
    guard let listener = makeLoopbackListener(port: currentPort) else {
      return failed(attempt: attempt)
    }
    self.listener = listener
    listener.stateUpdateHandler = { [weak self, weak listener] state in
      guard let self, let listener, self.listener === listener else { return }
      switch state {
      case .ready:
        currentPort = listener.port?.rawValue
        let waiters = waiting
        waiting = []
        for waiter in waiters { waiter(currentPort) }
      case .failed(let error):
        log.notice("e2ee listener failed: \(error.localizedDescription, privacy: .public)")
        listener.cancel()
        self.listener = nil
        failed(attempt: attempt)
      default:
        break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      guard let self, !stopped, connections.count < maxConnections else {
        return connection.cancel()
      }
      let forwarded = T3E2eeConnection(
        connection: connection, tunnelUrl: tunnelUrl, pin: pin, identity: identity,
        queue: queue, pumps: pumps,
        onClose: { [weak self] forwarded in
          self?.queue.async { self?.connections.removeValue(forKey: ObjectIdentifier(forwarded)) }
        }
      )
      connections[ObjectIdentifier(forwarded)] = forwarded
      pumps.async { forwarded.start() }
    }
    listener.start(queue: queue)
  }

  /// iOS tears listeners down in the background. A dead listener restarts on its port; one that
  /// can't get it back stops for good, so the next open starts a fresh forwarder.
  private func failed(attempt: Int) {
    guard !stopped else { return }
    if waiting.isEmpty {
      // It died while running: restart now, so a request after foregrounding finds it.
      waiting.append { _ in }
      return startListener(attempt: 0)
    }
    guard attempt < 4 else { return shutDown() }
    queue.asyncAfter(deadline: .now() + 0.5) { [self] in
      guard !stopped, listener == nil, !waiting.isEmpty else { return }
      startListener(attempt: attempt + 1)
    }
  }
}

/// One local connection: its own WebSocket, its own TLS session. Its state lives on the
/// forwarder's pump thread; Network.framework delivers callbacks on `queue` and they hop over.
private final class T3E2eeConnection {
  private let connection: NWConnection
  private let tunnelUrl: URL
  private let pin: String
  private let identity: T3DeviceIdentity
  private let queue: DispatchQueue
  private let pumps: T3PumpThread
  private let onClose: (T3E2eeConnection) -> Void
  private var pump: T3TlsPump?
  private var tunnel: URLSessionWebSocketTask?
  private var readingLocal = false
  private var closed = false

  init(
    connection: NWConnection,
    tunnelUrl: URL,
    pin: String,
    identity: T3DeviceIdentity,
    queue: DispatchQueue,
    pumps: T3PumpThread,
    onClose: @escaping (T3E2eeConnection) -> Void
  ) {
    self.connection = connection
    self.tunnelUrl = tunnelUrl
    self.pin = pin
    self.identity = identity
    self.queue = queue
    self.pumps = pumps
    self.onClose = onClose
  }

  func start() {
    connection.stateUpdateHandler = { [weak self] state in
      switch state {
      case .failed, .cancelled: self?.pumps.async { self?.close() }
      default: break
      }
    }
    connection.start(queue: queue)
    guard let pump = try? T3TlsPump(pin: pin, identity: identity) else { return close() }
    self.pump = pump
    let tunnel = URLSession.shared.webSocketTask(
      with: URLRequest(url: tunnelUrl, timeoutInterval: 15))
    tunnel.maximumMessageSize = 16 * 1024 * 1024
    self.tunnel = tunnel
    tunnel.resume()
    // URLSession holds sends until the upgrade finishes, so the ClientHello can go now.
    sendToServer(pump.start().toServer)
    readTunnel()
  }

  func close() {
    guard !closed else { return }
    closed = true
    tunnel?.cancel(with: .normalClosure, reason: nil)
    connection.cancel()
    pump?.finish()
    pump = nil
    onClose(self)
  }

  /// Sends the last plaintext, then closes once it is written.
  private func finishLocal(_ data: Data?) {
    connection.send(
      content: data, contentContext: .finalMessage, isComplete: true,
      completion: .contentProcessed { [weak self] _ in self?.pumps.async { self?.close() } }
    )
  }

  private func sendToServer(_ chunks: [Data], then next: (() -> Void)? = nil) {
    guard let tunnel, !chunks.isEmpty else { return next?() ?? () }
    let data = chunks.count == 1 ? chunks[0] : chunks.reduce(Data(), +)
    tunnel.send(.data(data)) { [weak self] error in
      self?.pumps.async {
        guard let self, !self.closed else { return }
        if error != nil { self.close() } else { next?() }
      }
    }
  }

  // Each direction asks for the next chunk only after the previous one is written, so a slow
  // side slows the other instead of piling up in memory.
  private func readTunnel() {
    tunnel?.receive { [weak self] result in
      self?.pumps.async {
        guard let self, !self.closed, let pump = self.pump else { return }
        guard case .success(.data(let ciphertext)) = result else {
          // The host closed (or sent text, which this protocol never does): flush and close.
          return self.finishLocal(nil)
        }
        let output = pump.receive(ciphertext: ciphertext)
        self.sendToServer(output.toServer)
        let plaintext = output.toApp.count == 1 ? output.toApp[0] : output.toApp.reduce(Data(), +)
        switch pump.state {
        case .failed(let reason):
          // Includes a pin mismatch: the handshake never finished, so no app bytes left.
          log.error("e2ee tunnel TLS failed: \(reason, privacy: .public)")
          self.close()
        case .closed:
          self.finishLocal(plaintext.isEmpty ? nil : plaintext)
        case .handshaking:
          self.readTunnel()
        case .open:
          if !self.readingLocal {
            self.readingLocal = true
            self.readLocal()
          }
          guard !plaintext.isEmpty else { return self.readTunnel() }
          self.connection.send(
            content: plaintext,
            completion: .contentProcessed { [weak self] error in
              self?.pumps.async {
                guard let self, !self.closed else { return }
                if error != nil { self.close() } else { self.readTunnel() }
              }
            }
          )
        }
      }
    }
  }

  /// Starts only once the pinned handshake is done, so app bytes never wait on an unverified peer.
  private func readLocal() {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) {
      [weak self] data, _, isComplete, error in
      self?.pumps.async { self?.localRead(data, isComplete: isComplete, failed: error != nil) }
    }
  }

  private func localRead(_ data: Data?, isComplete: Bool, failed: Bool) {
    guard !closed, let pump else { return }
    if let data, !data.isEmpty {
      sendToServer(pump.send(plaintext: data).toServer) { [weak self] in
        guard let self else { return }
        if isComplete { closeTls() } else if failed { close() } else { readLocal() }
      }
    } else if isComplete {
      closeTls()
    } else if failed {
      close()
    } else {
      readLocal()
    }
  }


  /// The app closed its side: send close_notify, then tear both down.
  private func closeTls() {
    guard let pump else { return close() }
    let chunks = pump.close().toServer
    if chunks.isEmpty { return close() }
    sendToServer(chunks) { [weak self] in self?.close() }
  }
}
