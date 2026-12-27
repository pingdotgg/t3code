import Foundation

/// The URLSession every socket runs on. It outlives the JS module, so a socket opened before JS
/// started keeps its delegate when the module adopts it.
final class T3SocketSession: NSObject, URLSessionWebSocketDelegate {
  static let shared = T3SocketSession()

  private let queue: OperationQueue = {
    let queue = OperationQueue()
    queue.maxConcurrentOperationCount = 1
    return queue
  }()
  // Made in `init`: native and JS can dial at once, and a lazy property is not thread-safe.
  private var session: URLSession!
  // Both are touched only on `queue`.
  private weak var module: T3WebSocketModule?
  private var openTasks = Set<Int>()

  private override init() {
    super.init()
    let configuration = URLSessionConfiguration.default
    // Dev clients register URLProtocol classes that intercept the upgrade and drop the socket.
    configuration.protocolClasses = []
    session = URLSession(configuration: configuration, delegate: self, delegateQueue: queue)
  }

  func makeTask(with request: URLRequest) -> URLSessionWebSocketTask {
    let task = session.webSocketTask(with: request)
    // The app splits frames at 48 KiB, but older servers and the outdated-host probe send whole
    // messages, so stay well above URLSession's 1 MiB default.
    task.maximumMessageSize = 128 * 1024 * 1024
    return task
  }

  func attach(_ module: T3WebSocketModule) {
    queue.addOperation { self.module = module }
  }

  /// Reports what happened to an adopted task before the module knew it. Repeats are ignored.
  func replay(_ task: URLSessionWebSocketTask) {
    queue.addOperation {
      if self.openTasks.contains(task.taskIdentifier) { self.module?.didOpen(task: task) }
      if task.closeCode != .invalid { self.module?.didClose(task: task, code: task.closeCode, reason: task.closeReason) }
      if task.state == .completed { self.module?.didComplete(task: task, error: task.error) }
    }
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
    openTasks.insert(webSocketTask.taskIdentifier)
    module?.didOpen(task: webSocketTask)
  }

  func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
    module?.didClose(task: webSocketTask, code: closeCode, reason: reason)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    openTasks.remove(task.taskIdentifier)
    module?.didComplete(task: task, error: error)
  }
}
