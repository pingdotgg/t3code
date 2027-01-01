import ExpoModulesCore
import Foundation

/// The module's lock guards it.
private final class Connection: @unchecked Sendable {
  let id: Int
  var task: URLSessionWebSocketTask?
  var finished = false
  var requestedCloseCode: Int?
  var failure: String?

  init(id: Int) {
    self.id = id
  }
}

/// A WebSocket client that offers permessage-deflate. React Native's SocketRocket never does,
/// so a large snapshot reached an iPhone uncompressed. URLSession offers the extension on every
/// handshake with no public switch, which is what we want here.
/// `lock` guards all of its state.
public final class T3WebSocketModule: Module, @unchecked Sendable {
  private var connections: [Int: Connection] = [:]
  private var nextId = 1
  private let lock = NSLock()

  public func definition() -> ModuleDefinition {
    Name("T3WebSocket")
    Events("open", "message", "close", "error")

    Function("connect") { (url: URL, protocols: [String]) -> Int in
      return self.openConnection(url: url, protocols: protocols, headers: [:])
    }

    Function("connectWithHeaders") { (url: URL, protocols: [String], headers: [String: String]) -> Int in
      return self.adoptEarlySocket(url: url, protocols: protocols, headers: headers)
        ?? self.openConnection(url: url, protocols: protocols, headers: headers)
    }

    Function("rememberEarlySocket") { (url: String) in
      EarlySockets.remember(url)
    }

    Function("clearEarlySockets") {
      EarlySockets.clear()
    }

    Function("sendText") { (id: Int, text: String) in
      guard let connection = self.connection(id), let task = connection.task else { return }
      task.send(.string(text)) { [weak self] error in
        if let error { self?.fail(connection, task: task, error: error) }
      }
    }

    Function("sendBinary") { (id: Int, bytes: Uint8Array) in
      guard let connection = self.connection(id), let task = connection.task else { return }
      let data = Data(bytes: bytes.rawPointer, count: bytes.byteLength)
      task.send(.data(data)) { [weak self] error in
        if let error { self?.fail(connection, task: task, error: error) }
      }
    }

    Function("close") { (id: Int, code: Int, reason: String) in
      guard let connection = self.connection(id) else { return }
      // URLSession can only send the codes it names; anything else goes out as a normal closure.
      let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code).flatMap { $0 == .invalid ? nil : $0 } ?? .normalClosure
      let task = self.withLock { () -> URLSessionWebSocketTask? in
        connection.requestedCloseCode = closeCode.rawValue
        return connection.task
      }
      task?.cancel(with: closeCode, reason: reason.isEmpty ? nil : reason.data(using: .utf8))
    }

    OnDestroy {
      for task in self.withLock({ self.connections.values.compactMap(\.task) }) {
        task.cancel()
      }
    }
  }

  private func openConnection(url: URL, protocols: [String], headers: [String: String]) -> Int {
    let connection = self.addConnection()
    let (task, _) = makeSocketTask(url: url, protocols: protocols, headers: headers, module: self)
    self.withLock { connection.task = task }
    task.resume()
    return connection.id
  }

  /// Takes over the socket that the app opened for the same URL and token before JavaScript ran.
  private func adoptEarlySocket(url: URL, protocols: [String], headers: [String: String]) -> Int? {
    guard protocols.isEmpty, let authorization = headers["authorization"],
      let early = EarlySockets.shared.adopt(url: url, authorization: authorization)
    else { return nil }
    let connection = self.addConnection()
    self.withLock { connection.task = early.task }
    early.delegate.deliver(to: self)
    return connection.id
  }

  private func addConnection() -> Connection {
    withLock {
      let connection = Connection(id: nextId)
      nextId += 1
      connections[connection.id] = connection
      return connection
    }
  }

  private func connection(_ id: Int) -> Connection? {
    withLock { connections[id] }
  }

  private func connection(for task: URLSessionTask) -> Connection? {
    withLock { connections.values.first { $0.task === task } }
  }

  private func withLock<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  private func receive(on connection: Connection, task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(.string(let text)):
        self.sendEvent("message", ["id": connection.id, "text": text])
        self.receive(on: connection, task: task)
      case .success(.data(let data)):
        self.sendEvent("message", ["id": connection.id, "data": data])
        self.receive(on: connection, task: task)
      case .success:
        self.receive(on: connection, task: task)
      case .failure(let error):
        self.fail(connection, task: task, error: error)
      }
    }
  }

  /// Every ending is reported once, from the delegate. A receive or send failure on a task that is
  /// still running (an oversized message, for one) gets no delegate callback until it is cancelled.
  private func fail(_ connection: Connection, task: URLSessionWebSocketTask, error: Error) {
    let live = withLock { () -> Bool in
      guard !connection.finished else { return false }
      if connection.failure == nil { connection.failure = error.localizedDescription }
      return true
    }
    guard live, task.state == .running else { return }
    task.cancel()
  }

  fileprivate func didOpen(task: URLSessionWebSocketTask) {
    guard let connection = connection(for: task) else { return }
    sendEvent("open", ["id": connection.id])
    // Not before the upgrade: a receive that fails while connecting would cancel the task, and
    // JavaScript drops a message that reaches it ahead of "open".
    receive(on: connection, task: task)
  }

  fileprivate func didClose(task: URLSessionWebSocketTask, code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    guard let connection = connection(for: task) else { return }
    finish(connection, code: code.rawValue, reason: reason.flatMap { String(data: $0, encoding: .utf8) } ?? "", clean: true)
  }

  fileprivate func didComplete(task: URLSessionTask, error: Error?) {
    guard let connection = connection(for: task) else { return }
    let (requested, failure) = withLock { (connection.requestedCloseCode, connection.failure) }
    if requested == nil, let message = failure ?? error?.localizedDescription {
      sendEvent("error", ["id": connection.id, "message": message])
    }
    // A task that ends without a close frame is an abnormal closure, as in browsers; one we
    // cancelled ourselves reports the code we asked for.
    finish(connection, code: requested ?? (error == nil && failure == nil ? 1005 : 1006), reason: "", clean: requested != nil)
  }

  private func finish(_ connection: Connection, code: Int, reason: String, clean: Bool) {
    let first = withLock { () -> Bool in
      if connection.finished { return false }
      connection.finished = true
      connections.removeValue(forKey: connection.id)
      return true
    }
    guard first else { return }
    sendEvent("close", ["id": connection.id, "code": code, "reason": reason, "wasClean": clean])
  }
}

/// A socket that has not started, and the delegate of its session.
func makeSocketTask(
  url: URL, protocols: [String], headers: [String: String], module: T3WebSocketModule?
) -> (URLSessionWebSocketTask, SessionDelegate) {
  // A request-based task takes its subprotocols from this header, as Apple documents.
  var request = URLRequest(url: url)
  if !protocols.isEmpty {
    request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
  }
  for (name, value) in headers {
    request.setValue(value, forHTTPHeaderField: name)
  }
  let configuration = URLSessionConfiguration.ephemeral
  // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
  configuration.protocolClasses = []
  // A session per socket, invalid as soon as its one task ends: a socket opened after a
  // network change must not inherit connection state from the network before it.
  let delegate = SessionDelegate(module: module)
  let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: SessionDelegate.queue)
  let task = session.webSocketTask(with: request)
  session.finishTasksAndInvalidate()
  // The app splits frames at 48 KiB, but older servers and the outdated-host probe send whole
  // messages, so stay well above URLSession's 1 MiB default.
  task.maximumMessageSize = 128 * 1024 * 1024
  return (task, delegate)
}

/// Its state is used only on `queue`, after `init`.
final class SessionDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  static let queue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()

  private weak var module: T3WebSocketModule?
  /// What happened before JavaScript took this socket over. Nil once it has an owner.
  private var held: [(T3WebSocketModule) -> Void]?

  init(module: T3WebSocketModule?) {
    self.module = module
    held = module == nil ? [] : nil
  }

  /// Reading starts with "open", so no message can arrive before its turn.
  func deliver(to module: T3WebSocketModule) {
    Self.queue.addOperation {
      self.module = module
      let held = self.held ?? []
      self.held = nil
      for event in held { event(module) }
    }
  }

  private func emit(_ event: @escaping (T3WebSocketModule) -> Void) {
    if held != nil {
      held?.append(event)
    } else if let module {
      event(module)
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    emit { $0.didOpen(task: webSocketTask) }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    emit { $0.didClose(task: webSocketTask, code: closeCode, reason: reason) }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    emit { $0.didComplete(task: task, error: error) }
  }
}
