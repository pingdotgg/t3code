internal import Foundation
internal import NitroModules

final class HybridT3WebSocket: HybridT3WebSocketSpec, @unchecked Sendable {
  // With an early socket's backlog in hand, a few live frames still fit before JS listens.
  private static let maxPendingMessages = T3EarlyWebSocket.maxBufferedFrames * 2
  private static let maxPendingBytes = T3EarlyWebSocket.maxBufferedBytes * 2

  private var task: URLSessionWebSocketTask!
  private var delegate: T3WebSocketDelegate?
  private var early: T3EarlyWebSocket?
  private var earlyClaim: T3EarlyWebSocket.Claim?
  private let queue = DispatchQueue(label: "com.t3tools.platform.websocket")
  private let statusLock = NSLock()
  private var refusedStatus: Int?

  // Accessed only on `queue`.
  private var isOpened = false
  private var isClosed = false
  private var terminalError: String?
  private var receiveTask: Task<Void, Never>?
  private var onOpened: (any Callback<(), Void>)?
  private var onMessage: (any Callback<(Variant_ArrayBuffer_String), Void>)?
  private var onError: (any Callback<(String), Void>)?
  private var onClosed: (any Callback<(), Void>)?
  private var pendingMessages: [URLSessionWebSocketTask.Message] = []
  private var pendingByteCount = 0

  init(url: String, headers: [String: String]) throws {
    guard let parsed = URL(string: url),
      let scheme = parsed.scheme?.lowercased(),
      scheme == "ws" || scheme == "wss"
    else {
      throw RuntimeError("Invalid WebSocket URL: \(url)")
    }
    try super.init()
    // An early socket that already ended is not taken over: this dial replaces it.
    if let early = T3StartupPrefetch.shared.takeEarlySocket(url: url, headers: headers) {
      // Before the claim: it hands `self` to the early socket, whose events use the task.
      self.task = early.task
      if let claim = early.claim(owner: self) {
        self.early = early
        self.earlyClaim = claim
        return
      }
    }
    var request = URLRequest(url: parsed)
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }
    let freshDelegate = T3WebSocketDelegate()
    let task = T3StartupNetwork.session.webSocketTask(with: request)
    task.maximumMessageSize = 16 * 1024 * 1024
    self.task = task
    self.delegate = freshDelegate
    freshDelegate.socket = self
    task.delegate = freshDelegate
    task.resume()
    queue.async { self.startReceiving() }
  }

  func earlyState() throws -> EarlySocketState? {
    earlyClaim.map { EarlySocketState(opened: $0.opened, sentBootstrapFrames: $0.sentFrames) }
  }

  func upgradeStatus() throws -> Double? {
    statusLock.withLock { refusedStatus.map(Double.init) }
  }

  /// Called by the early socket inside its claim, so these replies precede any later one.
  func adoptEarly(opened: Bool, messages: [URLSessionWebSocketTask.Message]) {
    queue.async {
      self.isOpened = opened
      for message in messages { self.hold(message) }
    }
  }

  func earlyDidFinish(error: Error?) {
    queue.async { self.finish(errorMessage: error?.localizedDescription) }
  }

  deinit {
    receiveTask?.cancel()
    task?.cancel(with: .goingAway, reason: nil)
  }

  func send(data: Variant_ArrayBuffer_String) throws -> any Promise<Void> {
    let message: URLSessionWebSocketTask.Message
    switch data {
    case .first(let buffer):
      message = .data(buffer.toData(copyIfNeeded: true))
    case .second(let text):
      message = .string(text)
    }
    guard let task else { throw RuntimeError("WebSocket is not open") }
    return .async {
      try await task.send(message)
    }
  }

  func close() throws {
    queue.async { self.finish(errorMessage: nil) }
    task.cancel(with: .normalClosure, reason: nil)
  }

  func setOnOpened(listener: (any Callback<(), Void>)?) throws {
    queue.async {
      self.onOpened = listener
      if self.isOpened, !self.isClosed, let listener {
        listener.callAndForget(())
      }
    }
  }

  func setOnMessage(listener: (any Callback<(Variant_ArrayBuffer_String), Void>)?) throws {
    queue.async {
      self.onMessage = listener
      guard listener != nil, self.isOpened, !self.isClosed else { return }
      self.flushPendingMessages()
    }
  }

  func setOnError(listener: (any Callback<(String), Void>)?) throws {
    queue.async {
      self.onError = listener
      if let terminalError = self.terminalError, let listener {
        listener.callAndForget(terminalError)
      }
    }
  }

  func setOnClosed(listener: (any Callback<(), Void>)?) throws {
    queue.async {
      self.onClosed = listener
      if self.isClosed, let listener {
        listener.callAndForget(())
      }
    }
  }

  func didOpen() {
    queue.async {
      guard !self.isClosed, !self.isOpened else { return }
      self.isOpened = true
      self.onOpened?.callAndForget(())
      if self.onMessage != nil {
        self.flushPendingMessages()
      }
    }
  }

  func didComplete(error: Error?) {
    queue.async {
      if self.receiveTask == nil {
        self.finish(errorMessage: error?.localizedDescription)
      }
    }
  }

  private func startReceiving() {
    guard !isClosed, receiveTask == nil, let task else { return }
    receiveTask = Task { [weak self] in
      do {
        while !Task.isCancelled {
          let message = try await task.receive()
          self?.didReceive(message)
        }
      } catch {
        let failure =
          task.closeCode == .invalid || task.closeCode == .abnormalClosure
          ? error.localizedDescription : nil
        self?.queue.async { [weak self] in self?.finish(errorMessage: failure) }
      }
    }
  }

  func didReceive(_ message: URLSessionWebSocketTask.Message) {
    queue.async {
      guard !self.isClosed else { return }
      if !self.isOpened || self.onMessage == nil {
        self.hold(message)
      } else {
        self.emitMessage(message)
      }
    }
  }

  private func hold(_ message: URLSessionWebSocketTask.Message) {
    let byteCount: Int
    switch message {
    case .string(let text): byteCount = text.utf8.count
    case .data(let data): byteCount = data.count
    @unknown default:
      finish(errorMessage: "Unsupported WebSocket message type")
      return
    }
    guard pendingMessages.count < Self.maxPendingMessages,
      pendingByteCount + byteCount <= Self.maxPendingBytes
    else {
      finish(errorMessage: "WebSocket receive buffer is full.")
      return
    }
    pendingMessages.append(message)
    pendingByteCount += byteCount
  }

  private func flushPendingMessages() {
    guard !pendingMessages.isEmpty else { return }
    let queued = pendingMessages
    pendingMessages.removeAll()
    pendingByteCount = 0
    for message in queued {
      emitMessage(message)
    }
  }

  private func emitMessage(_ message: URLSessionWebSocketTask.Message) {
    guard !isClosed, let onMessage else { return }
    do {
      let value: Variant_ArrayBuffer_String
      switch message {
      case .string(let text):
        value = .second(text)
      case .data(let data):
        let buffer = try ArrayBuffer.copy(data: data)
        value = .first(buffer)
      @unknown default:
        throw RuntimeError("Unsupported WebSocket message type")
      }
      onMessage.callAndForget(value)
    } catch {
      finish(errorMessage: error.localizedDescription)
    }
  }

  private func finish(errorMessage: String?) {
    guard !isClosed else { return }
    if !isOpened, let status = (task.response as? HTTPURLResponse)?.statusCode, status != 101 {
      statusLock.withLock { refusedStatus = status }
    }
    isClosed = true
    receiveTask?.cancel()
    receiveTask = nil
    pendingMessages.removeAll()
    pendingByteCount = 0
    task.cancel(with: .normalClosure, reason: nil)
    if let errorMessage {
      terminalError = errorMessage
      onError?.callAndForget(errorMessage)
    }
    onClosed?.callAndForget(())
    onOpened = nil
    onMessage = nil
    onError = nil
    onClosed = nil
  }
}

private final class T3WebSocketDelegate: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
  weak var socket: HybridT3WebSocket?

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocol: String?
  ) {
    socket?.didOpen()
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    socket?.didComplete(error: nil)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didCompleteWithError error: Error?
  ) {
    socket?.didComplete(error: error)
  }
}
