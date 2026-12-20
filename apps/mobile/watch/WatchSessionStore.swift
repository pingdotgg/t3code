import Foundation
import Observation
import WatchConnectivity

/// Watch side of the phone bridge (modules/t3-watch-connectivity). Reads the
/// thread inbox from the application context and sends replies back.
@MainActor
@Observable
final class WatchSessionStore: NSObject {
  enum ReplyState: Equatable {
    case sending
    /// The iPhone has saved the reply.
    case sent
    /// Queued on the watch until the phone is reachable.
    case queued
    case failed(String)
  }

  private(set) var threads: [WatchThread] = []
  private(set) var hasSnapshot = false
  private(set) var replyStates: [String: ReplyState] = [:]

  private var pendingReplies: [String: (id: String, text: String)] = [:]

  private func updateReply(_ id: String, for key: String, state: ReplyState) {
    guard pendingReplies[key]?.id == id else { return }
    if state == .sent { pendingReplies[key] = nil }
    replyStates[key] = state
  }

  func activate() {
    guard WCSession.isSupported() else { return }
    let session = WCSession.default
    session.delegate = self
    session.activate()
  }

  func thread(id: String) -> WatchThread? {
    threads.first { $0.id == id }
  }

  func sendReply(_ text: String, to thread: WatchThread) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    pendingReplies[thread.id] = (UUID().uuidString, trimmed)
    sendPendingReply(to: thread)
  }

  func retryReply(to thread: WatchThread) {
    guard case .failed = replyStates[thread.id] else { return }
    sendPendingReply(to: thread)
  }

  private func sendPendingReply(to thread: WatchThread) {
    guard let (replyID, text) = pendingReplies[thread.id] else { return }
    let session = WCSession.default
    guard session.activationState == .activated else {
      replyStates[thread.id] = .failed("Not connected to iPhone")
      return
    }
    let threadKey = thread.id
    let payload: [String: String] = [
      "type": "reply",
      // Becomes the message and command id on the phone, so a reply that
      // arrives both live and from the queue is sent once.
      "id": replyID,
      "environmentId": thread.environmentId,
      "threadId": thread.threadId,
      "text": text,
    ]
    guard session.isReachable else {
      session.transferUserInfo(payload)
      replyStates[threadKey] = .queued
      return
    }
    replyStates[threadKey] = .sending
    session.sendMessage(
      payload,
      replyHandler: { _ in
        Task { @MainActor in self.updateReply(replyID, for: threadKey, state: .sent) }
      },
      errorHandler: { _ in
        // The phone went away mid-send; queue it for the next connection.
        Task { @MainActor in
          self.updateReply(replyID, for: threadKey, state: .queued)
          session.transferUserInfo(payload)
        }
      }
    )
  }

  private func apply(snapshot json: String?) {
    guard
      let data = json?.data(using: .utf8),
      let snapshot = try? JSONDecoder().decode(WatchSnapshot.self, from: data),
      snapshot.version == WatchSnapshot.supportedVersion
    else { return }
    threads = snapshot.threads
    hasSnapshot = true
  }
}

extension WatchSessionStore: WCSessionDelegate {
  nonisolated func session(
    _ session: WCSession,
    activationDidCompleteWith activationState: WCSessionActivationState,
    error: Error?
  ) {
    // The last context survives relaunches, so the list shows at once.
    receive(context: session.receivedApplicationContext)
  }

  nonisolated func session(
    _ session: WCSession,
    didReceiveApplicationContext applicationContext: [String: Any]
  ) {
    receive(context: applicationContext)
  }

  nonisolated func session(
    _ session: WCSession,
    didFinish userInfoTransfer: WCSessionUserInfoTransfer,
    error: Error?
  ) {
    let payload = userInfoTransfer.userInfo
    guard let id = payload["id"] as? String,
          let environment = payload["environmentId"] as? String,
          let thread = payload["threadId"] as? String else { return }
    let state: ReplyState = error == nil ? .sent : .failed("Could not send to iPhone")
    Task { @MainActor in
      self.updateReply(id, for: "\(environment):\(thread)", state: state)
    }
  }

  nonisolated private func receive(context: [String: Any]) {
    // Only Sendable values cross to the main actor.
    let snapshot = context["snapshot"] as? String
    Task { @MainActor in
      self.apply(snapshot: snapshot)
    }
  }
}
