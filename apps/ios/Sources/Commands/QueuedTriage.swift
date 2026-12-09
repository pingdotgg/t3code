import Foundation

/// Keep only reversible inbox actions and the fields needed to reject stale work.
struct QueuedTriage: Codable, Equatable, Sendable {
    enum Intent: Codable, Equatable, Sendable {
        case settle(Bool), snooze(Date?)

        var title: String {
            switch self {
            case .settle(true): String(localized: "Settle")
            case .settle(false): String(localized: "Unsettle")
            case .snooze(.some): String(localized: "Snooze")
            case .snooze(nil): String(localized: "Wake now")
            }
        }
    }

    let commandID: String
    let threadID: String
    let projectID: String
    let intent: Intent
    private let activity: Date?
    private let question: Date?
    private let settled: Bool
    private let snoozed: Date?
    private let pinned: Bool
    private let needsAttention: Bool

    init?(_ action: SidebarTriage, thread: ThreadSummary, now: Date = Date()) {
        guard thread.archivedAt == nil else { return nil }
        switch action {
        case .settle(let value) where value != thread.isSettled:
            intent = .settle(value)
        case .snooze(let date) where date.map({ $0 > now && thread.canSnooze }) ?? (thread.snoozedUntil != nil):
            intent = .snooze(date)
        default: return nil
        }
        commandID = UUID().uuidString
        threadID = thread.id
        projectID = thread.projectId
        activity = thread.dates.activityAt
        question = thread.raw["pendingRuntimeRequest"]["createdAt"].workspaceDate
        settled = thread.isSettled
        snoozed = thread.snoozedUntil
        pinned = thread.isPinned
        needsAttention = thread.needsAttention
    }

    // A new run, a new question or another user's triage must win over a stale swipe.
    func command(for thread: ThreadSummary, sequence: Int, now: Date = Date()) -> JSON? {
        guard threadID == thread.id, projectID == thread.projectId, thread.archivedAt == nil,
              needsAttention == thread.needsAttention, activity == thread.dates.activityAt,
              settled == thread.isSettled, pinned == thread.isPinned,
              snoozed == thread.snoozedUntil, question == thread.raw["pendingRuntimeRequest"]["createdAt"].workspaceDate
        else { return nil }
        var input: JSON = [
            "commandId": .string(commandID), "threadId": .string(threadID),
            "ifUnchangedSinceSequence": .number(Double(sequence)),
        ]
        switch intent {
        case .settle(true): input["type"] = "thread.settle"
        case .settle(false):
            input["type"] = "thread.unsettle"
            input["reason"] = "user"
        case .snooze(let until?):
            guard until > now, thread.canSnooze else { return nil }
            input["type"] = "thread.snooze"
            input["snoozedUntil"] = .string(until.ISO8601Format())
        case .snooze(nil):
            input["type"] = "thread.unsnooze"
            input["reason"] = "user"
        }
        return input
    }

    struct Notice: Codable, Sendable {
        enum Reason: String, Codable { case changed, expired, incompatible, failed }

        let commandID: String
        let threadID: String
        let intent: Intent
        let reason: Reason

        init(_ item: QueuedTriage, reason: Reason) {
            commandID = item.commandID
            threadID = item.threadID
            intent = item.intent
            if reason == .changed, case .snooze(let date?) = intent, date <= Date() {
                self.reason = .expired
            } else { self.reason = reason }
        }

        var message: String {
            switch reason {
            case .changed: String(localized: "Skipped \(intent.title). The thread changed.")
            case .expired: String(localized: "Skipped Snooze. The wake time passed.")
            case .incompatible: String(localized: "Skipped \(intent.title). Update the host to use offline actions.")
            case .failed: String(localized: "Could not apply \(intent.title). Check the thread.")
            }
        }
    }

    // Keep the outcome and removal in one write. Never persist thread titles here.
    struct State: Codable, Sendable {
        var pending: [QueuedTriage] = []
        var notices: [Notice] = []
    }

    static func load(_ machine: String) -> State {
        guard let data = UserDefaults.standard.data(forKey: "queuedTriage/" + machine) else { return State() }
        let decoder = PropertyListDecoder()
        if let state = try? decoder.decode(State.self, from: data) { return state }
        // Earlier versions stored only the pending array.
        return State(pending: (try? decoder.decode([Self].self, from: data)) ?? [])
    }

    static func save(_ entries: [QueuedTriage], notices: [Notice] = [], for machine: String) {
        let key = "queuedTriage/" + machine
        let state = State(pending: entries, notices: notices)
        if entries.isEmpty && notices.isEmpty { UserDefaults.standard.removeObject(forKey: key) }
        else if let data = try? PropertyListEncoder().encode(state) { UserDefaults.standard.set(data, forKey: key) }
    }
}

extension RPCClient {
    func dispatchTriage(_ command: JSON, on socket: Int) async throws {
        guard connectedSocketID == socket else { throw RPCSubscription.changed }
        _ = try await call("orchestration.dispatchCommand", command)
    }
}
