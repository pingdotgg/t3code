import Foundation
import Synchronization

struct Project: Identifiable, Equatable, Sendable {
    var id: String
    var title: String
    var workspaceRoot = ""
    var defaultModelSelection: JSON?
    var raw: JSON = [:]
}

struct ThreadDates: Equatable, Sendable {
    let createdAt: Date?
    let unsettledAt: Date?
    let completedAt: Date?
    let activityAt: Date?

    init(_ row: JSON) {
        createdAt = row["createdAt"].workspaceDate
        unsettledAt = row["unsettledAt"].workspaceDate
        completedAt = row["latestRunCompletedAt"].workspaceDate
        activityAt = [row["latestUserMessageAt"].workspaceDate, row["latestRunRequestedAt"].workspaceDate,
                      row["latestRunStartedAt"].workspaceDate, completedAt].compactMap { $0 }.max()
    }
}

// Both live and cached rows use the memberwise initializer. Parse dates once when the
// wire fields change so sorting and searching never reparse the entire shell.
@propertyWrapper
struct ThreadFields: Equatable, Sendable {
    var wrappedValue: JSON { didSet { projectedValue = ThreadDates(wrappedValue) } }
    private(set) var projectedValue: ThreadDates

    init(wrappedValue: JSON) {
        self.wrappedValue = wrappedValue
        projectedValue = ThreadDates(wrappedValue)
    }
}

struct ThreadSummary: Identifiable, Equatable, Sendable {
    var id: String
    var projectId: String
    var title: String
    var status = "idle"
    var runtimeMode = "approval-required"
    var interactionMode = "default"
    var modelSelection: JSON?
    var branch: String?
    var worktreePath: String?
    var parentThreadId: String?
    var preview: String?
    var searchMessageID: String?
    var searchSnippet: String?
    var searchByUser = false
    var activeRunId: String?
    var updatedAt: Date?
    var archivedAt: Date?
    var settledAt: Date?
    var lastVisitedAt: Date?
    var snoozedUntil: Date?
    var isRunning = false
    var hasBackgroundWorkInCheckout = false
    var isUnread = false
    var needsAttention = false
    var isPinned = false
    var isSettled = false
    @ThreadFields var raw: JSON = [:]
    var dates: ThreadDates { $raw }
}

struct ShellSnapshot: Equatable, Sendable {
    var synchronizedSocketID: Int?
    var sequence = 0
    var searchRevision: Int?
    var projects: [Project] = []
    var threads: [ThreadSummary] = []
    var hasOlderSettled = false
    var isCached = false
    var cachedThreadIDs = Set<String>()
    var queuedTriage: [String: String] = [:]
}

struct ThreadDetail: Equatable, Sendable {
    struct StopRequest: Equatable, Sendable {
        let run: String
        let unresponsive: Bool
    }

    var subscription: RPCSubscription?
    var sequence = 0
    var thread: ThreadSummary
    var items: [TimelineItem] = []
    var hasMoreHistory = false
    var historyCursor: String?
    var historyGaps: [HistoryGap] = []
    var pendingRequests: [JSON] = []
    var unansweredRequestIDs: Set<String> = []
    var checkpoints: [JSON] = []
    var plans: [JSON] = []
    var queuedRuns: [JSON] = []
    var queuedItems: [JSON] = []
    var resumableRunID: String?
    var requestItems: [JSON] = []
    var supportsSteer = true
    var reportedModel: String?
    var lockedProviderID: String?
    var activeCompactionCommand = false
    var isCached = false
    var offlineModel: OfflineModel?
    var checkpointScopes: [JSON] = []
    var rewindRuns: [String: JSON] = [:]
    var supportsRollback: Bool?
    var nonForkableProviderThreadIDs: Set<String> = []
    var goal: ThreadGoal? = nil
    var subagents: [JSON] = []
    var backgroundTasks: [JSON] = []
    var workspaceFailure: WorkspaceFolderFailure?
    var stopRequest: StopRequest?
    var latestRunStopRequested = false
    // A fresh server window can omit the reader's current position after a long disconnect.
    let timelineSnapshot = UUID()
    // Unchanged for text edits and tail appends, so the timeline can keep existing row indices.
    var timelineOrder = UUID()
    var visibilityRevision = TimelineVisibilityRevision()
}

// A streamed edit replaces one immutable row. Copies of the array share all unchanged rows.
final class TimelineItem: Identifiable, Equatable, Sendable {
    enum Kind: Sendable, Hashable {
        case user, assistant, reasoning, tool, plan, system
    }

    private static let nextRevision = Mutex<UInt64>(0)

    let id: String
    let kind: Kind
    let title: String?
    let text: String
    let status: String
    let isStreaming: Bool
    let createdAt: Date?
    let attachments: [JSON]
    let raw: JSON
    let runId: String?
    let sender: MessageSender?
    let revision: UInt64

    init(id: String, kind: Kind, title: String? = nil, text: String, status: String = "completed",
         isStreaming: Bool = false, createdAt: Date? = nil, attachments: [JSON] = [],
         raw: JSON = [:], runId: String? = nil, sender: MessageSender? = nil) {
        self.id = id
        self.kind = kind
        self.title = title
        self.text = text
        self.status = status
        self.isStreaming = isStreaming
        self.createdAt = createdAt
        self.attachments = attachments
        self.raw = raw
        self.runId = runId
        self.sender = sender
        revision = Self.nextRevision.withLock {
            $0 &+= 1
            return $0
        }
    }

    static func == (lhs: TimelineItem, rhs: TimelineItem) -> Bool { lhs === rhs }
}

extension JSON {
    var workspaceDate: Date? {
        if let double { return Date(timeIntervalSince1970: double / 1_000) }
        guard let string else { return nil }
        return try? Date.ISO8601FormatStyle(includingFractionalSeconds: string.contains(".")).parse(string)
    }
}

extension Project {
    init?(wire: JSON) {
        guard let id = wire["id"].string else { return nil }
        let root = wire["workspaceRoot"].string ?? ""
        self.init(id: id, title: wire["title"].string ?? root, workspaceRoot: root,
                  defaultModelSelection: wire["defaultModelSelection"].object.map(JSON.object), raw: wire)
    }
}

extension ThreadSummary {
    // A provider-native child can have a transcript but still work in its parent's checkout.
    static func usesCheckout(_ task: JSON) -> Bool {
        if task["kind"] == "monitor" { return false }
        return task["kind"] != "subagent" || task["origin"] != "app_owned" || task["childThreadId"].string == nil
    }

    static let liveStatuses: Set<String> = ["queued", "preparing", "starting", "running", "waiting"]

    init?(wire: JSON) {
        guard let id = wire["id"].string, let project = wire["projectId"].string else { return nil }
        self.init(id: id, projectId: project, title: wire["title"].string ?? "", raw: wire)
        status = wire["status"].string ?? status
        runtimeMode = wire["runtimeMode"].string ?? runtimeMode
        interactionMode = wire["interactionMode"].string ?? interactionMode
        modelSelection = wire["modelSelection"].object.map(JSON.object)
        branch = wire["branch"].string
        worktreePath = wire["worktreePath"].string
        parentThreadId = wire["lineage"]["parentThreadId"].string
        preview = wire["latestVisibleMessage"]["text"].string
        activeRunId = wire["activeRunId"].string
        updatedAt = wire["updatedAt"].workspaceDate
        archivedAt = wire["archivedAt"].workspaceDate
        settledAt = wire["settledAt"].workspaceDate
        lastVisitedAt = wire["lastVisitedAt"].workspaceDate
        snoozedUntil = wire["snoozedUntil"].workspaceDate
        isRunning = activeRunId != nil || Self.liveStatuses.contains(status) || wire["activityRunStatus"].string != nil
        hasBackgroundWorkInCheckout = wire["pendingBackgroundTasks"].array?.contains(where: Self.usesCheckout) == true
        isUnread = (dates.completedAt ?? .distantPast) > (lastVisitedAt ?? .distantPast)
        needsAttention = wire["pendingRuntimeRequest"] != .null || wire["hasActionableProposedPlan"].bool == true
        isPinned = wire["pinnedAt"] != .null
        isSettled = wire["settledOverride"].string == "settled"
    }
}
