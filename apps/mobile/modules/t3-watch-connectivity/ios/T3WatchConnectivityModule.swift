import ExpoModulesCore
import WatchConnectivity

private let availabilityEvent = "onAvailabilityChange"
private let repliesEvent = "onRepliesAvailable"

/// Phone side of the T3 Code watch app (apps/mobile/watch).
///
/// JS publishes the thread inbox with `updateSnapshot`; the watch reads it as
/// the session's application context, which survives either app being
/// closed. Replies dictated on the watch arrive as a live message or as
/// queued user info. Each is saved before the watch is told it arrived and
/// stays saved until JS acknowledges it, after the thread outbox holds it.
public final class T3WatchConnectivityModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3WatchConnectivity")

    Events(availabilityEvent, repliesEvent)

    OnCreate {
      T3WatchSessionBridge.shared.setCallbacks(
        onAvailabilityChange: { [weak self] available in
          self?.sendEvent(availabilityEvent, ["available": available])
        },
        onRepliesAvailable: { [weak self] in
          self?.sendEvent(repliesEvent, [:])
        }
      )
      T3WatchSessionBridge.shared.activate()
    }

    OnDestroy {
      T3WatchSessionBridge.shared.setCallbacks(onAvailabilityChange: nil, onRepliesAvailable: nil)
    }

    Function("isAvailable") { () -> Bool in
      T3WatchSessionBridge.shared.isAvailable
    }

    Function("updateSnapshot") { (json: String) -> Bool in
      T3WatchSessionBridge.shared.updateSnapshot(json)
    }

    Function("pendingReplies") { () -> [[String: String]] in
      T3WatchSessionBridge.shared.pendingReplies()
    }

    Function("acknowledgeReplies") { (ids: [String]) in
      T3WatchSessionBridge.shared.acknowledgeReplies(ids)
    }
  }
}

// Sendable because `lock` guards all mutable state.
final class T3WatchSessionBridge: NSObject, WCSessionDelegate, @unchecked Sendable {
  static let shared = T3WatchSessionBridge()

  private static let pendingRepliesKey = "T3WatchConnectivity.pendingReplies"
  private static let acknowledgedIdsKey = "T3WatchConnectivity.acknowledgedReplyIds"
  // Enough to cover a queued copy that lands after its live twin was handled.
  private static let acknowledgedIdsLimit = 100
  private static let replyFields = ["id", "environmentId", "threadId", "text"]

  // Guards everything below: Expo sets the callbacks on the JS thread while
  // WatchConnectivity calls the delegate on a background queue.
  private let lock = NSLock()
  private var onAvailabilityChange: ((Bool) -> Void)?
  private var onRepliesAvailable: (() -> Void)?
  // UserDefaults persists through cfprefsd, a separate process, so a saved
  // reply survives the app being killed.
  private lazy var replies: [[String: String]] =
    UserDefaults.standard.array(forKey: Self.pendingRepliesKey) as? [[String: String]] ?? []
  private lazy var acknowledgedIds: [String] =
    UserDefaults.standard.stringArray(forKey: Self.acknowledgedIdsKey) ?? []

  private var session: WCSession? {
    WCSession.isSupported() ? WCSession.default : nil
  }

  func setCallbacks(onAvailabilityChange: ((Bool) -> Void)?, onRepliesAvailable: (() -> Void)?) {
    lock.lock()
    self.onAvailabilityChange = onAvailabilityChange
    self.onRepliesAvailable = onRepliesAvailable
    lock.unlock()
  }

  func activate() {
    guard let session, session.delegate !== self else { return }
    session.delegate = self
    session.activate()
  }

  /// True once a paired watch has the T3 Code watch app installed.
  var isAvailable: Bool {
    guard let session, session.activationState == .activated else { return false }
    return session.isPaired && session.isWatchAppInstalled
  }

  /// False when the snapshot was not handed to WatchConnectivity.
  func updateSnapshot(_ json: String) -> Bool {
    guard let session, isAvailable else { return false }
    do {
      try session.updateApplicationContext([
        "snapshot": json,
        // Makes every context distinct, so a resend after switching watches
        // is delivered even when the inbox did not change.
        "publishedAt": Date().timeIntervalSince1970,
      ])
      return true
    } catch {
      NSLog("[T3WatchConnectivity] Could not update the watch snapshot: \(error)")
      return false
    }
  }

  func pendingReplies() -> [[String: String]] {
    lock.lock()
    defer { lock.unlock() }
    return replies
  }

  func acknowledgeReplies(_ ids: [String]) {
    let acknowledged = Set(ids)
    lock.lock()
    replies.removeAll { acknowledged.contains($0["id"] ?? "") }
    acknowledgedIds = Array((acknowledgedIds + ids).suffix(Self.acknowledgedIdsLimit))
    saveReplies()
    lock.unlock()
  }

  /// Must be called with the lock held.
  private func saveReplies() {
    UserDefaults.standard.set(replies, forKey: Self.pendingRepliesKey)
    UserDefaults.standard.set(acknowledgedIds, forKey: Self.acknowledgedIdsKey)
  }

  private func receive(_ payload: [String: Any]) {
    guard payload["type"] as? String == "reply" else { return }
    var reply: [String: String] = [:]
    for field in Self.replyFields {
      guard let value = payload[field] as? String else { return }
      reply[field] = value
    }
    lock.lock()
    // The watch may deliver a reply twice: live, then from its queue, possibly
    // after the first copy was already handed to the outbox.
    let id = reply["id"] ?? ""
    if !replies.contains(where: { $0["id"] == id }) && !acknowledgedIds.contains(id) {
      replies.append(reply)
      saveReplies()
    }
    let notify = onRepliesAvailable
    lock.unlock()
    notify?()
  }

  private func notifyAvailability() {
    lock.lock()
    let notify = onAvailabilityChange
    lock.unlock()
    notify?(isAvailable)
  }

  // MARK: WCSessionDelegate

  func session(
    _ session: WCSession,
    activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    if let error {
      NSLog("[T3WatchConnectivity] Activation failed: \(error)")
    }
    notifyAvailability()
  }

  func sessionWatchStateDidChange(_ session: WCSession) {
    notifyAvailability()
  }

  func sessionDidBecomeInactive(_ session: WCSession) {}

  func sessionDidDeactivate(_ session: WCSession) {
    // The user switched watches; start a session with the new one.
    session.activate()
  }

  func session(
    _ session: WCSession,
    didReceiveMessage message: [String: Any],
    replyHandler: @escaping ([String: Any]) -> Void
  ) {
    // Saved before answering, so "Sent to iPhone" on the watch is true.
    receive(message)
    replyHandler(["received": true])
  }

  func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
    receive(message)
  }

  func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
    receive(userInfo)
  }
}
