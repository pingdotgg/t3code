internal import Foundation
internal import NitroModules

final class HybridT3WebSocket: HybridT3WebSocketSpec, @unchecked Sendable {
  private let task: URLSessionWebSocketTask
  private let delegate: T3WebSocketDelegate?
  private let preconnected: T3PreconnectedWebSocket?
  private let queue = DispatchQueue(label: "com.t3tools.platform.websocket")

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
    let reused = T3StartupPrefetch.shared.takePreconnectedWebSocket(url: url, headers: headers)
    if let reused {
      self.task = reused.task
      self.delegate = nil
      self.preconnected = reused
      try super.init()
      if let state = reused.attach(owner: self) {
        if state.opened {
          queue.async {
            guard !self.isClosed, !self.isOpened else { return }
            self.isOpened = true
            self.onOpened?.callAndForget(())
          }
        }
        queue.async { self.startReceiving() }
      } else {
        queue.async { self.finish(errorMessage: "Preconnected WebSocket expired") }
      }
      return
    }
    var request = URLRequest(url: parsed)
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }
    let freshDelegate = T3WebSocketDelegate()
    self.task = T3StartupNetwork.session.webSocketTask(with: request)
    self.task.maximumMessageSize = 16 * 1024 * 1024
    self.delegate = freshDelegate
    self.preconnected = nil
    try super.init()
    freshDelegate.socket = self
    task.delegate = freshDelegate
    task.resume()
    queue.async { self.startReceiving() }
  }

  deinit {
    receiveTask?.cancel()
    task.cancel(with: .goingAway, reason: nil)
  }

  func send(data: Variant_ArrayBuffer_String) throws -> any Promise<Void> {
    let message: URLSessionWebSocketTask.Message
    switch data {
    case .first(let buffer):
      message = .data(buffer.toData(copyIfNeeded: true))
    case .second(let text):
      message = .string(text)
    }
    return .async { [task] in
      try await task.send(message)
    }
  }

  func close() throws {
    queue.async { self.finish(errorMessage: nil) }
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

  func didClose(closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    let failure = Self.closeFailureMessage(closeCode: closeCode, reason: reason)
    queue.async {
      self.finish(errorMessage: failure)
    }
  }

  func didComplete(error: Error?) {
    let failure =
      error?.localizedDescription
      ?? Self.closeFailureMessage(closeCode: task.closeCode, reason: task.closeReason)
    queue.async {
      self.finish(errorMessage: failure)
    }
  }

  private func startReceiving() {
    guard !isClosed, receiveTask == nil else { return }
    receiveTask = Task { [weak self, task] in
      do {
        while !Task.isCancelled {
          let message = try await task.receive()
          self?.didReceive(message)
        }
      } catch {
        let closeCode = task.closeCode
        let failure: String?
        if closeCode == .normalClosure || closeCode == .goingAway {
          failure = nil
        } else if closeCode == .invalid || closeCode == .abnormalClosure {
          failure = error.localizedDescription
        } else {
          failure =
            Self.closeFailureMessage(closeCode: closeCode, reason: task.closeReason)
            ?? error.localizedDescription
        }
        self?.queue.async { [weak self] in self?.finish(errorMessage: failure) }
      }
    }
  }

  private static func closeFailureMessage(
    closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) -> String? {
    if closeCode == .normalClosure || closeCode == .goingAway {
      return nil
    }
    if let reason, !reason.isEmpty,
      let text = String(data: reason, encoding: .utf8),
      !text.isEmpty
    {
      return text
    }
    return "WebSocket closed (\(closeCode.rawValue))"
  }

  private func didReceive(_ message: URLSessionWebSocketTask.Message) {
    queue.async {
      guard !self.isClosed else { return }
      if !self.isOpened || self.onMessage == nil {
        let byteCount: Int
        switch message {
        case .string(let text): byteCount = text.utf8.count
        case .data(let data): byteCount = data.count
        @unknown default:
          self.finish(errorMessage: "Unsupported WebSocket message type")
          return
        }
        guard self.pendingMessages.count < 64, self.pendingByteCount + byteCount <= 1_048_576 else {
          self.finish(errorMessage: "WebSocket receive buffer is full.")
          return
        }
        self.pendingMessages.append(message)
        self.pendingByteCount += byteCount
      } else {
        self.emitMessage(message)
      }
    }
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
    socket?.didClose(closeCode: closeCode, reason: reason)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    didCompleteWithError error: Error?
  ) {
    socket?.didComplete(error: error)
  }
}
