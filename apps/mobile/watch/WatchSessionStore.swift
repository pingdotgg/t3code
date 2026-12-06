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
    let session = WCSession.default
    guard session.activationState == .activated else {
      replyStates[thread.id] = .failed("Not connected to iPhone")
      return
    }
    let threadKey = thread.id
    let payload: [String: Any] = [
      "type": "reply",
      // Becomes the message and command id on the phone, so a reply that
      // arrives both live and from the queue is sent once.
      "id": UUID().uuidString,
      "environmentId": thread.environmentId,
      "threadId": thread.threadId,
      "text": trimmed,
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
        Task { @MainActor in self.replyStates[threadKey] = .sent }
      },
      errorHandler: { _ in
        // The phone went away mid-send; queue it for the next connection.
        session.transferUserInfo(payload)
        Task { @MainActor in self.replyStates[threadKey] = .queued }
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

  nonisolated private func receive(context: [String: Any]) {
    // Only Sendable values cross to the main actor.
    let snapshot = context["snapshot"] as? String
    Task { @MainActor in
      self.apply(snapshot: snapshot)
    }
  }
}
