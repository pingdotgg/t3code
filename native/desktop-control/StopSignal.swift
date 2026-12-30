import Foundation

/// Why the running batch must end early, and which pill request is the newest.
///
/// The agent picks its next batch while nothing runs here, so a request can arrive when there is no
/// batch to stop. Each batch therefore names the newest request its agent had read, and one that is
/// behind stops before its first step.
final class StopSignal {
  private let lock = NSLock()
  private var reason: String?
  private var newest = 0
  private var cancelledThrough = 0

  var current: String? { lock.withLock { reason } }
  func set(_ why: String) { lock.withLock { if reason == nil { reason = why } } }

  /// A new pill request: ends the running batch when it `interrupt`s (see VoiceIntent) and returns
  /// the request's generation number.
  func request(interrupt: Bool = true) -> Int {
    lock.withLock {
      if !interrupt { return newest }
      newest += 1
      if reason == nil { reason = "steer" }
      return newest
    }
  }

  /// The server called off the requests up to this line, whether they run already or not.
  func cancel(through line: Int) {
    lock.withLock {
      cancelledThrough = line
      if reason == nil { reason = "cancelled" }
    }
  }

  func begin(generation: Int, line: Int = .max) {
    lock.withLock {
      reason = line <= cancelledThrough ? "cancelled" : generation < newest ? "steer" : nil
    }
  }
}
