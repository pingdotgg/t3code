import ActivityKit
import Foundation

struct AgentActivity: ActivityAttributes {
    struct ContentState: Codable, Hashable, Sendable {
        enum Phase: Int, Codable {
            case approval, input, failed, working, done
        }

        struct Row: Codable, Hashable, Identifiable {
            let id: String
            let title: String
            let machine: String
            let phase: Phase
            var url: URL { WidgetSnapshot.agentsURL.appending(path: id) }
        }

        var active = 0
        var waiting = 0
        var offline = 0
        var rows: [Row] = []
    }
}

struct SubscriptionStatus: Codable, Equatable, Sendable {
    struct Window: Codable, Equatable {
        let provider: String
        var machine: String
        let period: String
        let remaining: Int
        let reset: Date?
        let checked: Date

        func isCurrent(at date: Date) -> Bool {
            date.timeIntervalSince(checked) < WidgetSnapshot.lifetime && reset.map { $0 > date } != false
        }
    }

    var windows: [Window] = []
    var offline = 0
}

struct WidgetSnapshot: Codable, Equatable, Sendable {
    static let agentKind = "T3AgentActivity"
    static let usageKind = "T3SubscriptionUsage"
    static let settingsURL = URL(string: "t3code-native://widgets")!
    static let agentsURL = URL(string: "t3code-native://activity")!
    static let limitsURL = URL(string: "t3code-native://limits")!
    static let lifetime: TimeInterval = 10 * 60

    let date: Date
    var agents: AgentActivity.ContentState?
    var usage: SubscriptionStatus?

    static var file: URL? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "T3ShareGroup") as? String,
              !group.isEmpty,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
        else { return nil }
        return container.appending(path: "Library/Caches/WidgetSnapshot.json")
    }

    static func load() -> Self? {
        guard let file, let bytes = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: bytes)
    }
}
