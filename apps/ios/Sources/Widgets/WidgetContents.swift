import CryptoKit
import Foundation

// Keep host and thread IDs in the app. Only the opaque tap target, machine
// name, title and status go to WidgetKit or ActivityKit.
struct WidgetContents: Sendable {
    struct Machine: Sendable {
        let id: String
        let name: String
        var threads: [ThreadSummary]?
        var hiddenTags: Set<String> = []
        var limits: [SubscriptionStatus.Window]?
        var canReadLimits = false
    }

    var agents = AgentActivity.ContentState()
    var usage = SubscriptionStatus()
    var destinations: [String: [String]] = [:]

    @concurrent static func prepare(_ machines: [Machine], now: Date) async -> Self {
        Self(machines, now: now)
    }

    init(_ machines: [Machine], now: Date) {
        typealias Phase = AgentActivity.ContentState.Phase
        var candidates: [(phase: Phase, machine: String, name: String, thread: ThreadSummary)] = []
        for machine in machines {
            if machine.canReadLimits {
                if let limits = machine.limits {
                    for var window in limits {
                        window.machine = Self.label(machine.name, bytes: 52)
                        usage.windows.append(window)
                    }
                } else { usage.offline += 1 }
            }
            guard let threads = machine.threads else { agents.offline += 1; continue }
            let tags = SidebarTags(environmentID: machine.id, hidden: machine.hiddenTags)
            let hidden = tags.hiddenIDs(in: threads, isCached: false)
            for thread in threads {
                guard thread.archivedAt == nil, !hidden.contains(thread.id),
                      thread.needsAttention || !thread.isNestedThread else { continue }
                let phase: Phase
                switch thread.sidebarState(at: now) {
                case .attention:
                    switch thread.raw["pendingRuntimeRequest"]["kind"].string {
                    case "command", "file-change", "file-read", "mcp-elicitation", "permission": phase = .approval
                    default: phase = .input
                    }
                    agents.waiting += 1
                    agents.active += 1
                case .working:
                    phase = .working
                    agents.active += 1
                case .failed, .unread:
                    guard thread.isUnread, let completed = thread.dates.completedAt,
                          now.timeIntervalSince(completed) < WidgetSnapshot.lifetime else { continue }
                    phase = thread.status == "failed" ? .failed : .done
                default: continue
                }
                candidates.append((phase, machine.id, machine.name, thread))
            }
        }
        candidates.sort {
            if $0.phase != $1.phase { return $0.phase.rawValue < $1.phase.rawValue }
            let lhs = $0.thread.dates.activityAt ?? .distantPast
            let rhs = $1.thread.dates.activityAt ?? .distantPast
            return lhs != rhs ? lhs > rhs : ($0.machine, $0.thread.id) < ($1.machine, $1.thread.id)
        }
        for item in candidates.prefix(5) {
            let address = [item.machine, item.thread.id]
            let hash = SHA256.hash(data: Data((String(item.machine.utf8.count) + "/" + item.machine + item.thread.id).utf8))
            let token = hash.prefix(16).map { String(format: "%02x", $0) }.joined()
            guard destinations[token] == nil else { continue }
            destinations[token] = address
            let title = item.thread.title.isEmpty ? String(localized: "Untitled thread") : item.thread.title
            agents.rows.append(.init(id: token, title: Self.label(title, bytes: 116),
                                     machine: Self.label(item.name, bytes: 52), phase: item.phase))
        }
        usage.windows.sort { $0.precedes($1, at: now) }
        usage.windows = Array(usage.windows.prefix(12))
    }

    // ActivityKit bounds the entire payload, including escaped strings.
    static func label(_ text: String, bytes: Int) -> String {
        var value = ""
        for character in text {
            if value.utf8.count + character.utf8.count > bytes { break }
            let control = character.unicodeScalars.contains { $0.value < 32 || $0.value == 127 }
            value.append(control || character.isNewline ? " " : character)
        }
        return value
    }
}

extension SubscriptionStatus.Window {
    static func remaining(in window: JSON) -> Int? {
        guard let used = window["usedPercent"].double, (0...100).contains(used) else { return nil }
        return Int((100 - used).rounded())
    }

    func precedes(_ other: Self, at now: Date) -> Bool {
        let current = isCurrent(at: now)
        return current == other.isCurrent(at: now) ? remaining < other.remaining : current
    }
}

extension SubscriptionStatus {
    static func windows(_ config: JSON, catalog: ProviderCatalog) -> [Window] {
        var result: [Window] = []
        func add(_ limits: JSON, provider: String?, checkedAt: Date? = nil) {
            guard let provider, !provider.isEmpty, !provider.contains("@"),
                  let checked = checkedAt ?? limits["checkedAt"].workspaceDate,
                  limits["needsUsageAccess"] != true, limits["unavailable"] == .null else { return }
            for window in limits["windows"].array ?? [] {
                guard let remaining = Window.remaining(in: window),
                      let label = window["label"].string, !label.contains("@") else { continue }
                let reset = window["resetsAt"].workspaceDate
                result.append(Window(provider: WidgetContents.label(provider, bytes: 60), machine: "",
                                     period: WidgetContents.label(label, bytes: 48),
                                     remaining: remaining,
                                     reset: reset, checked: checked))
            }
        }
        let providers = Set(catalog.providers.map(\.id))
        for item in config["providers"].array ?? [] {
            guard let id = item["instanceId"].string, providers.contains(id) else { continue }
            add(item["usageLimits"], provider: item["driver"].string.map(UsageProvider.name))
        }
        for source in config["usageLimitSources"].array ?? [] where source["error"] == .null {
            for account in source["accounts"].array ?? [] {
                add(account["usageLimits"], provider: account["driver"].string.map(UsageProvider.name))
            }
            for account in source["quotaAccounts"].array ?? [] {
                add(account, provider: source["label"].string, checkedAt: source["checkedAt"].workspaceDate)
            }
        }
        return result
    }
}
