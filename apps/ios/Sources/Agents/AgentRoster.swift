import Foundation

extension ThreadSummary {
    var isProviderAgent: Bool {
        raw["lineage"]["relationshipToParent"] == "subagent" && raw["creationSource"] == "provider"
    }
}

enum AgentThread: Equatable, Sendable {
    case local(String)
    case linked(environment: String, thread: String, label: String)

    init?(_ raw: JSON) {
        if let child = raw["childThreadId"].string {
            self = .local(child)
        } else {
            let remote = raw["remoteChild"]
            guard let environment = remote["environmentId"].string, let id = remote["threadId"].string else { return nil }
            self = .linked(environment: environment, thread: id, label: remote["label"].string ?? environment)
        }
    }
}

struct AgentRecord: Identifiable, Equatable, Sendable {
    let raw: JSON
    let id: String
    let started: Date?
    let updated: Date?

    init?(_ raw: JSON) {
        guard let id = raw["subagentId"].string ?? raw["id"].string else { return nil }
        self.raw = raw
        self.id = id
        started = raw["startedAt"].workspaceDate
        updated = raw["updatedAt"].workspaceDate
    }

    var active: Bool { ["pending", "running", "waiting"].contains(raw["status"].string ?? "") }
    var workflow: Bool { raw["workflow"] != .null }
    var destination: AgentThread? { AgentThread(raw) }
    var name: String {
        for key in [raw["workflow"]["name"], raw["title"], raw["prompt"]] {
            if let value = key.string?.prefix(140).trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
                return value
            }
        }
        return String(localized: "Agent")
    }

    var preview: String? {
        let text = active ? raw["progress"].string : raw["result"].string ?? raw["progress"].string
        return text ?? raw["prompt"].string
    }

    static func status(_ value: JSON) -> String {
        switch value {
        case "pending", "queued": String(localized: "Queued")
        case "running": String(localized: "Working")
        case "waiting": String(localized: "Waiting")
        case "completed": String(localized: "Completed")
        case "failed": String(localized: "Failed")
        case "cancelled": String(localized: "Cancelled")
        case "interrupted": String(localized: "Interrupted")
        default: String(localized: "Idle")
        }
    }

    var stop: AgentStop? {
        guard active, let thread = raw["threadId"].string else { return nil }
        let run = raw["runId"].string
        if !workflow, raw["origin"] == "app_owned", let child = raw["childThreadId"].string {
            return .child(thread: thread, run: run, id: id, child: child)
        }
        guard raw["origin"] == "provider_native", raw["driver"] == "claudeAgent",
              let native = raw["nativeTaskRef"]["nativeId"].string, !native.isEmpty else { return nil }
        if workflow { return raw["status"] == "running" ? .workflow(thread: thread, id: id) : nil }
        guard let run, raw["nativeTaskRef"]["strength"] == "strong" else { return nil }
        return .native(thread: thread, run: run, id: id)
    }
}

enum AgentStop: Hashable, Sendable {
    case child(thread: String, run: String?, id: String, child: String)
    case native(thread: String, run: String, id: String)
    case workflow(thread: String, id: String)
    case background(thread: String, run: String?, tasks: Set<String>)

    func send(using commands: ChatCommands, catalog: ProviderCatalog?, childRun: String?) async throws {
        func interrupt(_ thread: String, _ run: String, _ id: String) async throws {
            _ = try await commands.rpc.call("orchestration.dispatchCommand", [
                "type": "subagent.stop", "commandId": .string(UUID().uuidString),
                "threadId": .string(thread), "runId": .string(run), "subagentId": .string(id)
            ], whileActive: commands.subscription)
        }
        switch self {
        case let .child(thread, run, id, child):
            guard let catalog else { throw ComposerProblem("Reconnecting to the host. Try Stop again.") }
            guard catalog.supportsDelegatedStop else {
                throw ComposerProblem("Open the agent’s thread to stop its current turn. Update the host to stop it here.")
            }
            // The parent settles unbound work. The child must still be on this task and turn.
            if let run { try await interrupt(thread, run, id) }
            try await commands.stop(threadID: child, expectedActiveRunID: childRun, checked: true, taskID: id)
        case let .native(thread, run, id):
            try await interrupt(thread, run, id)
        case let .workflow(thread, id):
            _ = try await commands.rpc.call("orchestration.stopWorkflow", [
                "threadId": .string(thread), "subagentId": .string(id)
            ], whileActive: commands.subscription)
        case let .background(thread, run, _):
            if run == nil, catalog == nil { throw ComposerProblem("Reconnecting to the host. Try Stop again.") }
            try await commands.stop(threadID: thread, expectedActiveRunID: run, checked: catalog?.supportsGuardedStop == true)
        }
    }
}

// The bar compares these shared arrays before doing any work. Streaming a reply never scans the timeline.
struct AgentSource: Equatable {
    let id: String
    let parent: String?
    let native: Bool
    let inspect: Bool
    let activeRun: String?
    let runs: [String: JSON]
    let agents: [JSON]
    let background: [JSON]
    let canOperate: Bool

    init(detail: ThreadDetail, canOperate: Bool, catalog: ProviderCatalog? = nil) {
        let thread = detail.thread
        id = thread.id
        parent = thread.raw["lineage"]["relationshipToParent"] == "subagent" ? thread.parentThreadId : nil
        native = thread.isProviderAgent
        let instance = thread.modelSelection?["instanceId"].string
        let driver = native ? catalog?.providers.first { $0.id == instance }?.driver : nil
        inspect = native && (driver ?? instance) == "antigravity"
        activeRun = thread.activeRunId
        runs = detail.subagents.isEmpty ? [:] : detail.rewindRuns
        agents = detail.subagents
        background = detail.backgroundTasks
        self.canOperate = canOperate && !detail.isCached
    }
}

struct AgentRoster {
    let source: AgentSource
    let all: [AgentRecord]
    let current: [AgentRecord]
    let background: [(task: JSON, destination: AgentThread?)]

    init(_ source: AgentSource, items: [TimelineItem]) {
        self.source = source
        let agents = source.agents.compactMap(AgentRecord.init).filter { agent in
            guard agent.raw["threadId"].string == source.id else { return false }
            return agent.raw["runId"].string.flatMap { source.runs[$0] }?["status"] != "rolled_back"
        }.sorted { lhs, rhs in
            if lhs.active != rhs.active { return lhs.active }
            let left = lhs.started ?? lhs.updated ?? .distantPast
            let right = rhs.started ?? rhs.updated ?? .distantPast
            return left == right ? lhs.id < rhs.id : left < right
        }
        all = agents
        let latest = source.runs.values.filter { $0["startedAt"] != .null && $0["status"] != "rolled_back" }
            .max { ($0["ordinal"].int ?? 0) < ($1["ordinal"].int ?? 0) }?["id"].string
        let recent = agents.max { ($0.updated ?? .distantPast) < ($1.updated ?? .distantPast) }
        let turn = source.activeRun ?? latest ?? recent?.raw["runId"].string
        current = agents.filter { $0.active || $0.workflow || $0.raw["runId"].string == turn }
        background = source.background.map { task in
            guard task["kind"] == "subagent" else { return (task, nil) }
            if let target = AgentThread(task) { return (task, target) }
            if let target = agents.first(where: {
                $0.raw["nativeTaskRef"]["nativeId"].string == task["taskId"].string
            })?.destination { return (task, target) }
            let item = items.last { row in
                if let id = task["itemId"].string { return row.id == id }
                return (row.raw["nativeItemRef"]["nativeId"].string ?? row.id) ==
                    (task["nativeItemId"].string ?? task["taskId"].string)
            }
            return (task, item.flatMap { AgentThread($0.raw) })
        }
    }

    var backgroundStop: AgentStop? {
        guard source.canOperate, !background.isEmpty else { return nil }
        return .background(thread: source.id, run: source.activeRun, tasks: Set(background.compactMap { $0.task["taskId"].string }))
    }

    func permits(_ target: AgentStop) -> Bool {
        source.canOperate && (target == backgroundStop || all.contains { $0.stop == target })
    }
}
