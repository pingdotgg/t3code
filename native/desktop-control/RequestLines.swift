import Foundation

/// The server's requests, read on one thread and answered one at a time, in order, on another.
///
/// `cancel-act` is taken off the line as it is read, so it reaches a batch that is running, and so is
/// `tandem-call`, because a live call and the microphone can't wait for one. The rest wait their turn. A cancel
/// covers the requests read before it and none after: a cancel that arrives as its batch ends must
/// not stop the next one.
final class RequestLines {
  struct Line {
    let number: Int
    let text: String
  }

  private let lock = NSLock()
  private let ready = DispatchSemaphore(value: 0)
  private var waiting: [Line] = []
  private var read = 0
  private let signal: StopSignal

  private let onCall: ([String: Any]) -> Void

  init(stopping signal: StopSignal, onCall: @escaping ([String: Any]) -> Void = { _ in }) {
    self.signal = signal
    self.onCall = onCall
  }

  func add(_ text: String) {
    if text.hasPrefix(#"{"op":"tandem-call""#) {
      if let request = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] {
        onCall(request)
      }
      return
    }
    if isCancel(text) { return signal.cancel(through: lock.withLock { read }) }
    lock.withLock {
      read += 1
      waiting.append(Line(number: read, text: text))
    }
    ready.signal()
  }

  /// Nothing more is coming; `next` answers nil once every line before this was taken.
  func close() { ready.signal() }

  func next() -> Line? {
    ready.wait()
    return lock.withLock { waiting.isEmpty ? nil : waiting.removeFirst() }
  }

  private func isCancel(_ text: String) -> Bool {
    // Most lines are no cancel, and some carry a second of audio.
    guard text.utf8.count < 200, text.contains("cancel-act"),
      let request = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
    else { return false }
    return request["op"] as? String == "cancel-act"
  }
}
