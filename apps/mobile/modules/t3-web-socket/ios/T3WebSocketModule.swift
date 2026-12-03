import ExpoModulesCore
import Foundation

private final class Connection {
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
public final class T3WebSocketModule: Module {
  private var connections: [Int: Connection] = [:]
  private var nextId = 1
  private let lock = NSLock()
  private var session: URLSession?
  private let delegateQueue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()

  public func definition() -> ModuleDefinition {
    Name("T3WebSocket")
    Events("open", "message", "close", "error")

    Function("connect") { (url: URL, protocols: [String]) -> Int in
      T3EarlySocket.shared.markJsActive()
      return self.startTask(url: url, protocols: protocols, headers: [:])
    }

    // The credential rides in the upgrade headers, so the app skips a ticket request.
    Function("connectWithHeaders") { (url: URL, protocols: [String], headers: [String: String]) -> Int in
      T3EarlySocket.shared.markJsActive()
      return self.startTask(url: url, protocols: protocols, headers: headers)
    }

    // Synchronous check so JS can skip minting a DPoP proof when Swift already opened the socket.
    Function("hasMatchingEarlySocket") { (url: String, protocols: [String], authorization: String?) -> Bool in
      T3EarlySocket.shared.hasMatchingEarlySocket(url: url, protocols: protocols, authorization: authorization)
    }

    // Atomically claims the early socket and synchronously drains its open state and buffered frames.
    Function("claimEarlyConnection") { (url: String, protocols: [String], headers: [String: String]) -> [String: Any]? in
      self.claimEarly(url: url, protocols: protocols, headers: headers)
    }

    Function("earlyConnectionStatus") { () -> [String: Any] in
      T3EarlySocket.shared.status()
    }

    Function("setLaunchHint") { (hint: String) in
      T3EarlySocket.saveHint(hint)
    }

    Function("forgetLaunchHint") { (environmentId: String) in
      T3EarlySocket.forgetHint(environmentId: environmentId)
    }

    Function("forgetRelayLaunchHint") { () in
      T3EarlySocket.forgetRelayHint()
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
      let tasks = self.withLock { self.connections.values.compactMap { $0.task } }
      tasks.forEach { $0.cancel() }
      T3EarlySocket.shared.invalidateOnModuleDestroy()
      self.session?.invalidateAndCancel()
    }
  }

  private func startTask(url: URL, protocols: [String], headers: [String: String]) -> Int {
    let connection = withLock { () -> Connection in
      let connection = Connection(id: nextId)
      nextId += 1
      connections[connection.id] = connection
      return connection
    }
    let session = self.session ?? makeSession()
    self.session = session
    let task: URLSessionWebSocketTask
    if headers.isEmpty {
      task = protocols.isEmpty
        ? session.webSocketTask(with: url)
        : session.webSocketTask(with: url, protocols: protocols)
    } else {
      // A request-based task takes its subprotocols from this header, as Apple documents.
      var request = URLRequest(url: url)
      for (name, value) in headers {
        request.setValue(value, forHTTPHeaderField: name)
      }
      if !protocols.isEmpty {
        request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
      }
      task = session.webSocketTask(with: request)
    }
    // The app splits frames at 48 KiB, but older servers and the outdated-host probe send whole
    // messages, so stay well above URLSession's 1 MiB default.
    task.maximumMessageSize = 128 * 1024 * 1024
    withLock { connection.task = task }
    task.resume()
    receive(on: connection, task: task)
    return connection.id
  }

  private func claimEarly(url: String, protocols: [String], headers: [String: String]) -> [String: Any]? {
    // A DPoP proof differs on each mint, so the credential is the access token in this header.
    let authorization = headers.first { $0.key.lowercased() == "authorization" }?.value
    let connection = withLock { () -> Connection in
      let connection = Connection(id: nextId)
      nextId += 1
      connections[connection.id] = connection
      return connection
    }
    guard let snapshot = T3EarlySocket.shared.claim(
      url: url,
      protocols: protocols,
      authorization: authorization,
      sink: { [weak self] event in
        guard let self else { return }
        switch event {
        case .open:
          self.didOpen(connection: connection)
        case .message(.string(let text)):
          self.sendEvent("message", ["id": connection.id, "text": text])
        case .message(.data(let data)):
          self.sendEvent("message", ["id": connection.id, "data": data])
        case .message:
          break
        case .receiveFailed(let task, let error):
          self.fail(connection, task: task, error: error)
        case .closed(let code, let reason):
          self.didClose(connection: connection, code: code, reason: reason)
        case .completed(let task, let error):
          self.didComplete(connection: connection, task: task, error: error)
        }
      }
    ) else {
      withLock { _ = connections.removeValue(forKey: connection.id) }
      return nil
    }
    withLock {
      if snapshot.alreadyClosed {
        connection.finished = true
        connections.removeValue(forKey: connection.id)
      } else if !connection.finished {
        connection.task = snapshot.task
      }
    }
    var result: [String: Any] = [
      "id": connection.id,
      "alreadyOpen": snapshot.alreadyOpen,
      "alreadyClosed": snapshot.alreadyClosed,
      "sentBootstrapFrames": snapshot.sentBootstrapFrames,
      "sentBootstrapFramePayloads": snapshot.sentBootstrapFramePayloads,
      "bufferedMessages": snapshot.bufferedMessages.map(\.dictionary),
      "bufferOverflowed": snapshot.bufferOverflowed,
    ]
    if let closeCode = snapshot.closeCode {
      result["closeCode"] = closeCode
    }
    if let closeReason = snapshot.closeReason {
      result["closeReason"] = closeReason
    }
    return result
  }

  private func makeSession() -> URLSession {
    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    return URLSession(configuration: configuration, delegate: SessionDelegate(module: self), delegateQueue: delegateQueue)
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
    didOpen(connection: connection)
  }

  private func didOpen(connection: Connection) {
    sendEvent("open", ["id": connection.id])
  }

  fileprivate func didClose(task: URLSessionWebSocketTask, code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    guard let connection = connection(for: task) else { return }
    didClose(connection: connection, code: code, reason: reason)
  }

  private func didClose(connection: Connection, code: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    finish(connection, code: code.rawValue, reason: reason.flatMap { String(data: $0, encoding: .utf8) } ?? "", clean: true)
  }

  fileprivate func didComplete(task: URLSessionTask, error: Error?) {
    guard let connection = connection(for: task) else { return }
    didComplete(connection: connection, task: task, error: error)
  }

  private func didComplete(connection: Connection, task: URLSessionTask?, error: Error?) {
    let (requested, failure) = withLock { (connection.requestedCloseCode, connection.failure) }
    if requested == nil, let message = failure ?? error?.localizedDescription {
      // A refused upgrade keeps the server's answer, so the app can tell it from a network failure.
      if let status = (task?.response as? HTTPURLResponse)?.statusCode, status != 101 {
        sendEvent("error", ["id": connection.id, "message": message, "status": status])
      } else {
        sendEvent("error", ["id": connection.id, "message": message])
      }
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

private final class SessionDelegate: NSObject, URLSessionWebSocketDelegate {
  weak var module: T3WebSocketModule?

  init(module: T3WebSocketModule) {
    self.module = module
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    module?.didOpen(task: webSocketTask)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    module?.didClose(task: webSocketTask, code: closeCode, reason: reason)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    module?.didComplete(task: task, error: error)
  }
}
