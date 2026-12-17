import Foundation
import SwiftUI

/// Mirrors `WatchSnapshot` in src/features/watch/watchSnapshot.ts. The phone
/// sends it as JSON in the session's application context.
struct WatchSnapshot: Decodable {
  static let supportedVersion = 1

  let version: Int
  let threads: [WatchThread]
}

struct WatchThread: Decodable, Hashable, Identifiable {
  let environmentId: String
  let threadId: String
  let title: String
  let projectTitle: String
  let status: WatchThreadStatus
  let preview: Preview?

  var id: String { "\(environmentId):\(threadId)" }

  var displayTitle: String {
    title.isEmpty ? String(localized: "Untitled thread") : title
  }

  struct Preview: Decodable, Hashable {
    let role: String
    let text: String
  }
}

/// `ThreadListStatus` on the phone. Unknown values from a newer phone build
/// still decode so one new status cannot empty the list.
enum WatchThreadStatus: String, Decodable {
  case approval, input, action, request, preparing, working, waiting, connecting, reconnecting, offline
  case failed, limited, ready, unknown

  init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = WatchThreadStatus(rawValue: raw) ?? .unknown
  }

  var label: String {
    switch self {
    case .approval: "Needs approval"
    case .input: "Needs input"
    case .request: "Guest waiting"
    case .action: "Needs action"
    case .preparing: "Preparing"
    case .working: "Working"
    case .waiting: "Waiting"
    case .connecting: "Connecting"
    case .reconnecting: "Reconnecting"
    case .offline: "Offline"
    case .failed: "Failed"
    case .limited: "Usage limit"
    case .ready, .unknown: "Ready"
    }
  }

  var symbol: String {
    switch self {
    case .approval: "hand.raised.fill"
    case .input: "questionmark.bubble.fill"
    case .request: "person.fill.questionmark"
    case .action: "iphone"
    case .preparing: "hourglass"
    case .working: "circle.dotted"
    case .waiting: "hourglass"
    case .connecting, .reconnecting: "antenna.radiowaves.left.and.right"
    case .offline: "wifi.slash"
    case .failed: "exclamationmark.triangle.fill"
    case .limited: "gauge.with.dots.needle.100percent"
    case .ready, .unknown: "checkmark.circle.fill"
    }
  }

  /// The web sidebar's status pill colors.
  var tint: Color {
    switch self {
    case .approval: .orange
    case .input, .action, .request: .indigo
    case .preparing, .working, .waiting, .connecting, .reconnecting: .cyan
    case .offline: .secondary
    case .failed, .limited: .red
    case .ready, .unknown: .green
    }
  }

  /// Approvals, questions and guest requests are answered on the iPhone.
  var needsPhone: Bool { self == .approval || self == .input || self == .action || self == .request }
}
