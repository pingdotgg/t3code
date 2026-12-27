import ActivityKit
import Foundation
import SwiftUI

/// Matches the relay APNs `content-state: { name, props }` schema used by T3 Connect.
public struct LiveActivityAttributes: ActivityAttributes {
  public var url: String?

  public struct ContentState: Codable, Hashable, Sendable {
    public var name: String
    public var props: String?

    public init(name: String, props: String?) {
      self.name = name
      self.props = props
    }
  }

  public init(url: String? = nil) {
    self.url = url
  }
}

enum WidgetAppGroup {
  static let suiteName = "group.com.t3tools.nitrotrial"

  static var urlScheme: String {
    (Bundle.main.object(forInfoDictionaryKey: "APP_URL_SCHEME") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty ?? "t3nitro"
  }

  static func readJSON<T: Decodable>(_ type: T.Type, forKind kind: String) -> T? {
    guard let defaults = UserDefaults(suiteName: suiteName),
      let raw = defaults.string(forKey: "t3.widget.\(kind)"),
      let data = raw.data(using: .utf8)
    else { return nil }
    return try? JSONDecoder().decode(type, from: data)
  }

  static func decodeJSON<T: Decodable>(_ type: T.Type, from raw: String?) -> T? {
    guard let raw, let data = raw.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(type, from: data)
  }

  static func deepLinkURL(from path: String?) -> URL? {
    guard let path, path.hasPrefix("/"), !path.hasPrefix("//") else { return nil }
    return URL(string: "\(urlScheme)://\(path.dropFirst())")
  }
}

extension String {
  var nilIfEmpty: String? { isEmpty ? nil : self }
}

// MARK: - Agent Activity Payload

struct AgentActivityRow: Codable, Hashable, Sendable, Identifiable {
  var environmentId: String
  var threadId: String
  var projectTitle: String
  var threadTitle: String
  var modelTitle: String
  var phase: String
  var status: String
  var updatedAt: String
  var deepLink: String

  var id: String { "\(environmentId):\(threadId):\(phase):\(status)" }
  var needsAttention: Bool { phase == "waiting_for_approval" || phase == "waiting_for_input" }
}

struct AgentActivityText: Codable, Hashable, Sendable {
  var outOfDate: String?
  var failed: String?
  var done: String?
  var workFailed: String?
  var workCompleted: String?
  var statusOutOfDate: String?
  var approval: String?
  var input: String?
  var noActiveAgents: String?
  var activeAgents: [String: String]?
  var active: [String: String]?
  var needAttention: [String: String]?
  var needYou: [String: String]?
}

struct AgentActivityPayload: Codable, Hashable, Sendable {
  var text: AgentActivityText?
  var title: String?
  var subtitle: String?
  var activeCount: Int?
  var attentionCount: Int?
  var updatedAt: String?
  var staleAt: Double?
  var activities: [AgentActivityRow]?

  var effectiveAttentionCount: Int {
    let visible = (activities ?? []).filter(\.needsAttention).count
    let active = max(0, activeCount ?? visible)
    guard let total = attentionCount, total >= visible, total <= active,
      total <= 9_007_199_254_740_991 else { return min(visible, active) }
    return total
  }
}

extension AgentActivityPayload {
  // A malformed optional count must not discard the rest of a cached or APNs snapshot.
  init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: CodingKeys.self)
    text = try fields.decodeIfPresent(AgentActivityText.self, forKey: .text)
    title = try fields.decodeIfPresent(String.self, forKey: .title)
    subtitle = try fields.decodeIfPresent(String.self, forKey: .subtitle)
    activeCount = try fields.decodeIfPresent(Int.self, forKey: .activeCount)
    attentionCount = try? fields.decode(Int.self, forKey: .attentionCount)
    updatedAt = try fields.decodeIfPresent(String.self, forKey: .updatedAt)
    staleAt = try? fields.decode(Double.self, forKey: .staleAt)
    activities = try fields.decodeIfPresent([AgentActivityRow].self, forKey: .activities)
  }
}

enum AgentPhaseStyle {
  static func priority(_ phase: String) -> Int {
    switch phase {
    case "waiting_for_approval", "waiting_for_input": return 0
    case "failed": return 1
    case "running", "starting": return 2
    default: return 3
    }
  }

  static func symbol(_ phase: String) -> String {
    switch phase {
    case "waiting_for_approval": return "exclamationmark.circle.fill"
    case "waiting_for_input": return "questionmark.circle.fill"
    case "failed": return "xmark.octagon.fill"
    case "completed": return "checkmark.circle.fill"
    case "starting": return "circle.dotted"
    case "stale": return "clock.arrow.circlepath"
    default: return "circle.dashed"
    }
  }

  static func color(
    _ phase: String?,
    colorScheme: ColorScheme,
    monochrome: Bool,
    isLuminanceReduced: Bool = false
  ) -> Color {
    if isLuminanceReduced { return .secondary }
    if monochrome { return .primary }
    let light = colorScheme == .light
    switch phase {
    case "waiting_for_approval": return Color(hex: light ? "#d97706" : "#fcd34d")
    case "waiting_for_input": return Color(hex: light ? "#4f46e5" : "#a5b4fc")
    case "failed": return Color(hex: light ? "#dc2626" : "#fca5a5")
    case "completed": return Color(hex: light ? "#059669" : "#6ee7b7")
    case "stale": return .secondary
    default: return Color(hex: light ? "#0284c7" : "#7dd3fc")
    }
  }

  static func staleRows(
    _ rows: [AgentActivityRow],
    outOfDateLabel: String
  ) -> [AgentActivityRow] {
    rows.map { row in
      if row.phase == "completed" || row.phase == "failed" { return row }
      var copy = row
      copy.phase = "stale"
      copy.status = outOfDateLabel
      return copy
    }
  }
}

// MARK: - Subscription Usage Payload

struct WidgetPalette: Codable, Hashable, Sendable {
  var background: String
  var foreground: String
  var secondary: String
  var track: String
  var danger: String
}

struct WidgetTheme: Codable, Hashable, Sendable {
  var mode: String
  var light: WidgetPalette
  var dark: WidgetPalette
}

struct SubscriptionUsageText: Codable, Hashable, Sendable {
  var refresh: String?
  var noSessionLimit: String?
  var noWeeklyLimit: String?
  var subscriptionRemaining: String?
  var percentLeft: String?
  var windowPercentLeft: String?
  var left: String?
  var notApplicable: String?
  var openApp: String?
  var noLimits: String?
  var asOf: String?
  var tapToConnect: String?
  var providerAccessibility: String?
  var windowAccessibility: String?
  var moreInApp: [String: String]?
}

struct SubscriptionUsageWindow: Codable, Hashable, Sendable, Identifiable {
  var kind: String?
  var label: String
  var remaining: Int
  var reset: String

  var id: String { "\(kind ?? ""):\(label)" }
}

struct SubscriptionUsageProvider: Codable, Hashable, Sendable, Identifiable {
  var name: String
  var detail: String
  var windows: [SubscriptionUsageWindow]
  var expiresAt: Double
  var totalWindows: Int?

  var id: String { name }
}

struct SubscriptionUsagePayload: Codable, Hashable, Sendable {
  var theme: WidgetTheme?
  var url: String?
  var text: SubscriptionUsageText?
  var checkedAt: Double
  var providers: [SubscriptionUsageProvider]
}

// MARK: - Color Hex Helper

extension Color {
  init(hex: String) {
    let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
    var int: UInt64 = 0
    Scanner(string: cleaned).scanHexInt64(&int)
    let r, g, b, a: UInt64
    switch cleaned.count {
    case 6:
      (r, g, b, a) = ((int >> 16) & 0xFF, (int >> 8) & 0xFF, int & 0xFF, 255)
    case 8:
      (r, g, b, a) = ((int >> 24) & 0xFF, (int >> 16) & 0xFF, (int >> 8) & 0xFF, int & 0xFF)
    default:
      (r, g, b, a) = (128, 128, 128, 255)
    }
    self.init(
      .sRGB,
      red: Double(r) / 255.0,
      green: Double(g) / 255.0,
      blue: Double(b) / 255.0,
      opacity: Double(a) / 255.0
    )
  }
}

struct T3MarkLogo: View {
  let height: CGFloat
  let color: Color

  var body: some View {
    Image("T3Mark")
      .renderingMode(.template)
      .resizable()
      .aspectRatio(contentMode: .fit)
      .frame(width: height * 1.5, height: height)
      .foregroundStyle(color)
  }
}
