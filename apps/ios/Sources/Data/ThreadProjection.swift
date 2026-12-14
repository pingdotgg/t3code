import Foundation

enum WorkspaceReadError: LocalizedError {
    case invalidSnapshot, deletedThread, invalidPage, missingItem

    var errorDescription: String? {
        switch self {
        case .invalidSnapshot: String(localized: "The server returned an invalid snapshot.")
        case .deletedThread: String(localized: "This thread was deleted.")
        case .invalidPage: String(localized: "Could not load earlier messages.")
        case .missingItem: String(localized: "This item is no longer available.")
        }
    }
}

// Owned by WorkspaceData. Only the value snapshot crosses into UIKit.
final class ThreadProjection {
    private(set) var detail: ThreadDetail
    var sequence: Int { detail.sequence }
    var cursor: String? { detail.historyCursor }
    private var topSeam: HistorySeam?
    private var indices: [String: Int] = [:]
    private var firstRunOrdinals: [String: Int] = [:]
    private var unloadedEdits: [String: JSON] = [:]
    private var expandedWork: Set<String> = []
    private var messages: [String: JSON] = [:]
    private var subagentIndices: [String: Int] = [:]
    private var heldItems: [String: TimelineItem] = [:]
    private var requestItems: [String: JSON] = [:]
    private var resolvedRequests: [String: JSON] = [:]
    private var appRequests: [String: JSON] = [:]
    private var shellTasks: [JSON]?
    private var latestOrdinal: Int
    private var supersededRoots: Set<String> = []
    private var interruptRequests: [String: ThreadDetail.StopRequest] = [:]
    private var interruptResults: [String: String] = [:]
    private var latestStartedRun: String?
    private var sessions: [JSON]
    private var providerThreads: [JSON]
    private var runHistory = RunHistory()
    private var compactingRuns: Set<String> = []

    // A child can settle without a replayable parent event. Refresh the snapshot on reopen.
    var resumeSequence: Int? {
        detail.subagents.contains {
            $0["status"] == "pending" || $0["status"] == "running" || $0["status"] == "waiting"
        } ? nil : sequence
    }

    init(snapshot: JSON, subscription: RPCSubscription? = nil) throws {
        let projection = try snapshot.records(in: "projection")
        guard let thread = ThreadSummary(wire: projection["thread"]),
              let sequence = snapshot["snapshotSequence"].int,
              let visible = projection["visibleTurnItems"].array else { throw WorkspaceReadError.invalidSnapshot }
        sessions = projection["providerSessions"].array ?? []
        providerThreads = projection["providerThreads"].array ?? []
        let cursor = snapshot["hasMoreHistory"].bool == true ? snapshot["historyCursor"].string : nil
        latestOrdinal = snapshot["latestLocalTurnOrdinal"].int ?? -1
        detail = ThreadDetail(subscription: subscription, sequence: sequence, thread: thread, hasMoreHistory: cursor != nil,
                              historyCursor: cursor,
                              pendingRequests: (projection["runtimeRequests"].array ?? []).filter { $0["status"] == "pending" },
                              checkpoints: projection["checkpoints"].array ?? [],
                              plans: projection["plans"].array ?? [],
                              checkpointScopes: projection["checkpointScopes"].array ?? [])
        for run in projection["runs"].array ?? [] {
            if let id = run["id"].string { detail.rewindRuns[id] = run }
        }
        for attempt in projection["attempts"].array ?? [] {
            runHistory.recordAttempt(attempt)
            if attempt["status"] == "superseded", let id = attempt["rootNodeId"].string { supersededRoots.insert(id) }
        }
        for turn in projection["providerTurns"].array ?? [] { runHistory.recordTurn(turn) }
        for message in projection["messages"].array ?? [] {
            if let id = message["id"].string { messages[id] = message }
        }
        for agent in projection["subagents"].array ?? [] {
            if let id = agent["id"].string, subagentIndices[id] == nil {
                subagentIndices[id] = detail.subagents.count
                detail.subagents.append(agent)
            }
        }
        for request in projection["runtimeRequests"].array ?? [] where request["status"] != "pending" {
            if let id = request["id"].string { recordResolution(request, id: id) }
        }
        var planBodies: [String: JSON] = [:]
        for row in visible {
            let raw = restoreBody(projectedItem(row))
            guard let item = timelineItem(raw), indices[item.id] == nil else { continue }
            if cursor != nil, topSeam == nil { topSeam = HistorySeam(raw) }
            index(item, at: detail.items.count)
            detail.items.append(item)
            retainControlItem(raw)
            if let plan = item.raw["planId"].string { planBodies[plan] = item.raw }
        }
        // Compact snapshots omit local visible items here but retain pending cards outside the window.
        for raw in projection["turnItems"].array ?? [] {
            let row = restoreBody(raw)
            guard let id = row["id"].string, indices[id] == nil else { continue }
            retainControlItem(row)
            if row["inputIntent"] == "queued_turn", let item = TimelineItem(wire: row) { heldItems[id] = item }
        }
        for i in detail.plans.indices where detail.plans[i]["detailInTurnItem"].bool == true {
            guard let id = detail.plans[i]["id"].string, let row = planBodies[id] else { continue }
            if row["markdown"].string != nil { detail.plans[i]["markdown"] = row["markdown"] }
        }
        refreshRunState(runsChanged: true)
        refreshRequests()
    }

    func endSubscription() {
        detail.subscription = nil
    }

    private func recordResolution(_ request: JSON, id: String) {
        let status = request["status"]
        resolvedRequests[id] = status == "pending" ? nil : request
        if status == "cancelled" || status == "expired" {
            detail.unansweredRequestIDs.insert(id)
        } else {
            detail.unansweredRequestIDs.remove(id)
        }
    }

    struct DeltaMismatch: Error {}

    @discardableResult
    func apply(_ update: JSON, from subscription: RPCSubscription? = nil) throws -> Bool {
        // A replay can have no events. Only its completion marker makes the saved projection current.
        if update["kind"] == "synchronized" {
            guard detail.subscription != subscription else { return false }
            detail.subscription = subscription
            return true
        }
        if detail.subscription != subscription { endSubscription() }
        if update["kind"] == "text-delta" {
            guard let next = update["sequence"].int else { throw DeltaMismatch() }
            guard next > sequence else { return false }
            let changed = try appendText(update)
            detail.sequence = next
            return changed
        }
        guard let next = update["sequence"].int, next > sequence else { return false }
        let event = update["event"]
        guard event["threadId"].string == detail.thread.id else { return false }
        let payload = event["payload"]
        let type = event["type"].string ?? ""
        detail.sequence = next
        switch type {
        case "thread.deleted":
            throw WorkspaceReadError.deletedThread
        case "run.created", "run.updated":
            guard let id = payload["id"].string else { return false }
            let previous = detail.rewindRuns.updateValue(payload, forKey: id)
            let status = payload["status"]
            if status == "rolled_back" || status == "queued" || status == "cancelled" {
                if status == "queued" {
                    for item in detail.items where item.runId == id && item.raw["inputIntent"] == "queued_turn" {
                        heldItems[item.id] = item
                    }
                }
                pruneHiddenItems()
            }
            if previous?["status"] == "queued" && status != "queued" {
                for item in heldItems.values.filter({ $0.runId == id }) {
                    heldItems[item.id] = nil
                    if isVisible(item) { insert(item) }
                }
            }
            refreshRunState(runsChanged: true)
            if status == "rolled_back" { refreshRequests() }
        case "run-attempt.updated", "run-attempt.created":
            runHistory.recordAttempt(payload)
            let changed = refreshResume()
            guard payload["status"] == "superseded", let id = payload["rootNodeId"].string else { return changed }
            supersededRoots.insert(id)
            return pruneHiddenItems() || changed
        case "provider-turn.updated":
            runHistory.recordTurn(payload)
            return refreshCapabilities()
        case "provider-session.attached", "provider-session.updated":
            upsert(payload, in: &sessions)
            return refreshCapabilities()
        case "provider-session.detached":
            sessions.removeAll { $0["id"] == payload["providerSessionId"] }
            for i in providerThreads.indices where providerThreads[i]["providerSessionId"] == payload["providerSessionId"] {
                providerThreads[i]["providerSessionId"] = .null
            }
            return refreshCapabilities()
        case "provider-thread.updated":
            upsert(payload, in: &providerThreads)
            let previous = detail.thread.raw["activeProviderThreadId"]
            let placeholder = payload["status"] == "not_loaded" && payload["firstRunOrdinal"] == .null &&
                payload["nativeThreadRef"] == .null && payload["providerSessionId"] == .null
            if payload["appThreadId"].string == detail.thread.id && !placeholder && previous != payload["id"] {
                detail.thread.raw["activeProviderThreadId"] = payload["id"]
            }
            let changed = refreshBackgroundTasks()
            return refreshCapabilities() || changed || previous != detail.thread.raw["activeProviderThreadId"]
        case "runtime-request.updated":
            guard let id = payload["id"].string else { return false }
            detail.pendingRequests.removeAll { $0["id"] == payload["id"] }
            if payload["status"] == "pending" { detail.pendingRequests.append(payload) }
            recordResolution(payload, id: id)
            if let row = requestItems[id], let itemID = row["id"].string, let index = indices[itemID],
               let item = timelineItem(row) {
                detail.items[index] = item
            }
            refreshRequests()
        case "plan.updated":
            upsert(payload, in: &detail.plans)
            refreshRequests()
        case "checkpoint.captured":
            upsert(payload, in: &detail.checkpoints)
        case "checkpoint-scope.created":
            upsert(payload, in: &detail.checkpointScopes)
        case "message.updated":
            guard let id = payload["id"].string else { return false }
            messages[id] = payload
            guard payload["role"] == "user" else { return false }
            if let active = detail.thread.activeRunId, detail.rewindRuns[active]?["userMessageId"] == payload["id"] {
                return refreshCapabilities()
            }
            guard detail.rewindRuns.values.contains(where: { $0["status"] == "queued" && $0["userMessageId"] == payload["id"] }) else { return false }
            refreshRunState()
        case "subagent.updated":
            guard let id = payload["id"].string else { return false }
            if let index = subagentIndices[id] {
                let next = restoreBody(payload, previousAgent: detail.subagents[index])
                guard detail.subagents[index] != next else { return false }
                detail.subagents[index] = next
            } else {
                subagentIndices[id] = detail.subagents.count
                detail.subagents.append(payload)
            }
        case "turn-item.updated":
            return updateItem(restoreBody(payload))
        default:
            guard type.hasPrefix("thread."), let thread = ThreadSummary(wire: payload) else { return false }
            detail.thread = thread
            refreshRunState()
            refreshRequests()
        }
        return true
    }

    // The server can pack a message and its visible row into one delta. Validate
    // both bases before committing either change. Wire offsets count UTF-16 units.
    private func appendText(_ delta: JSON) throws -> Bool {
        guard let id = delta["id"].string, let target = delta["target"].string,
              let offset = delta["offset"].int, let chunk = delta["chunk"].string,
              let time = delta["occurredAt"].string else { throw DeltaMismatch() }
        let done = delta["done"] == true
        let updated = delta["updatedAt"].string ?? time
        let itemID = target == "turn-item" ? id : delta["mirrorItemId"].string
        var item: [String: JSON]?
        var appended: (before: String, after: JSON)?
        func extending(_ body: JSON?) throws -> JSON {
            guard let text = body?.string else { throw DeltaMismatch() }
            if let appended, appended.before.utf8.elementsEqual(text.utf8) { return appended.after }
            guard text.utf16.count == offset else { throw DeltaMismatch() }
            let next = JSON.string(text + chunk)
            appended = (text, next)
            return next
        }
        if let itemID {
            guard let position = indices[itemID], var row = detail.items[position].raw.object,
                  row["threadId"]?.string == detail.thread.id, row["streaming"] == true, row["status"] == "running",
                  let kind = row["type"]?.string else { throw DeltaMismatch() }
            switch (target, kind) {
            case ("turn-item", "assistant_message"), ("turn-item", "reasoning"), ("turn-item", "proposed_plan"): break
            case ("message", "assistant_message") where row["messageId"]?.string == id: break
            case ("plan", "proposed_plan") where row["planId"]?.string == id: break
            default: throw DeltaMismatch()
            }
            let field = kind == "proposed_plan" ? "markdown" : "text"
            row[field] = try extending(row[field])
            row["updatedAt"] = .string(delta["mirrorUpdatedAt"].string ?? updated)
            if done {
                row["status"] = "completed"
                row["streaming"] = false
                row["completedAt"] = row["updatedAt"]
            }
            item = row
        }
        switch target {
        case "message":
            guard var message = messages[id]?.object, message["streaming"] == true else { throw DeltaMismatch() }
            message["text"] = try extending(message["text"])
            message["updatedAt"] = .string(updated)
            if done { message["streaming"] = false }
            messages[id] = .object(message)
        case "plan":
            guard !done, let index = detail.plans.lastIndex(where: { $0["id"].string == id }),
                  var plan = detail.plans[index].object, plan["kind"] == "proposed_plan",
                  plan["status"] == "draft" || plan["status"] == "active" else { throw DeltaMismatch() }
            plan["markdown"] = try extending(plan["markdown"])
            detail.plans[index] = .object(plan)
        case "turn-item": break
        default: throw DeltaMismatch()
        }
        if let item { return updateItem(.object(item)) }
        return target == "plan"
    }

    // Compact turn items can reuse the latest message, checkpoint or subagent body.
    private func restoreBody(_ row: JSON, previousAgent: JSON? = nil) -> JSON {
        guard row["textOmitted"] == true || row["filesOmitted"] == true ||
              row["promptOmitted"] == true || row["resultOmitted"] == true,
              var fields = row.object else { return row }
        func copy(_ key: String, from record: JSON?) {
            let marker = key + "Omitted"
            guard fields[marker] == true, let value = record?.object?[key] else { return }
            fields[key] = value
            fields[marker] = nil
        }
        if let id = row["messageId"].string {
            copy("text", from: messages[id])
        } else if let id = row["checkpointId"].string {
            copy("files", from: detail.checkpoints.last { $0["id"].string == id })
        } else {
            let agent = previousAgent ?? subagentIndices[row["subagentId"].string ?? ""].map { detail.subagents[$0] }
            copy("prompt", from: agent)
            copy("result", from: agent)
        }
        return .object(fields)
    }

    // A fork can display an unanswered card. Only the thread that owns it may answer.
    private func projectedItem(_ projection: JSON) -> JSON {
        var item = projection["item"]
        let card = ThreadPrompt.appRequest(item)
        let signIn = item["type"] == "system_notice" && item["mcpSignIn"] != .null
        guard card != nil || signIn else { return item }
        let needsOwner = signIn || card?.kind == .secret || card?.kind == .link
        if ((needsOwner || projection["visibility"] != .null) && projection["visibility"] != "local") ||
            (projection["sourceThreadId"] != .null && projection["sourceThreadId"].string != detail.thread.id) ||
            item["threadId"].string != detail.thread.id {
            item["requestFromOtherThread"] = true
        }
        return item
    }

    private func retainControlItem(_ row: JSON) {
        if let source = row["threadId"].string, source != detail.thread.id { return }
        if row["type"] == "error", let id = row["id"].string {
            runHistory.failures[id] = row["status"] == "failed" ? row : nil
        }
        if let request = row["requestId"].string { requestItems[request] = row }
        if ThreadPrompt.appRequest(row) != nil, row["requestFromOtherThread"] != true, let id = row["id"].string {
            appRequests[id] = row
        }
        if row["type"] == "run_interrupt_request", let id = row["id"].string, let run = row["runId"].string {
            interruptRequests[id] = row["status"] == "cancelled" ? nil :
                .init(run: run, unresponsive: row["unresponsiveAt"] != .null)
        }
        if row["type"] == "run_interrupt_result", let id = row["id"].string {
            interruptResults[id] = row["status"] == "cancelled" ? nil : row["runId"].string
        }
        if row["type"] == "compaction", let id = row["runId"].string {
            if row["status"] == "running" { compactingRuns.insert(id) }
            else { compactingRuns.remove(id) }
        }
    }

    private func refreshRequests() {
        let pending = appRequests.values.filter {
            guard ThreadPrompt.appRequest($0)?.pending == true else { return false }
            return detail.rewindRuns[$0["runId"].string ?? ""]?["status"] != "rolled_back"
        }.sorted { ($0["ordinal"].int ?? 0) < ($1["ordinal"].int ?? 0) }
        detail.requestItems = detail.pendingRequests.compactMap { requestItems[$0["id"].string ?? ""] } + pending
        detail.thread.needsAttention = !detail.pendingRequests.isEmpty || !pending.isEmpty || detail.plans.contains {
            $0["kind"] == "proposed_plan" && $0["status"] == "active"
        }
    }

    func updateShell(_ row: ThreadSummary?) -> Bool {
        let failure = WorkspaceFolderFailure(row)
        // Stop can mark an already completed run outside the current history window.
        let stopped = row?.raw["latestRunStopRequested"] == true
        let changed = failure != detail.workspaceFailure || stopped != detail.latestRunStopRequested
        if changed {
            detail.workspaceFailure = failure
            detail.latestRunStopRequested = stopped
        }
        return setShellTasks(row.map { $0.raw["pendingBackgroundTasks"].array ?? [] }) || changed
    }

    // The shell also knows about watches and tasks outside our history window. For omitted
    // threads, fall back to the provider's own pending list until the server sends a shell row.
    func setShellTasks(_ tasks: [JSON]?) -> Bool {
        guard tasks != shellTasks else { return false }
        shellTasks = tasks
        return refreshBackgroundTasks()
    }

    @discardableResult
    private func refreshBackgroundTasks() -> Bool {
        let tasks: [JSON]
        if ["preparing", "starting", "running"].contains(detail.thread.status) {
            tasks = []
        } else if let shellTasks {
            tasks = shellTasks
        } else if ["completed", "failed", "interrupted", "cancelled", "waiting"].contains(detail.thread.status) {
            let active = detail.thread.raw["activeProviderThreadId"]
            var seen = Set<String>()
            var children = Set<String>()
            tasks = providerThreads.filter { active == .null || $0["id"] == active }.flatMap { provider in
                (provider["pendingBackgroundTasks"].array ?? []).compactMap { task -> JSON? in
                    guard let id = task["taskId"].string, !id.isEmpty, seen.insert(id).inserted else { return nil }
                    guard task["kind"] == "subagent" else { return task }
                    if let child = task["childThreadId"].string, !children.insert(child).inserted { return nil }
                    var owned = task
                    owned["providerInstanceId"] = provider["providerInstanceId"]
                    return owned
                }
            }
        } else {
            tasks = []
        }
        guard tasks != detail.backgroundTasks else { return false }
        detail.backgroundTasks = tasks
        refreshStop()
        return true
    }

    private func refreshStop() {
        let active = ["preparing", "starting", "running"].contains(detail.thread.status)
        guard let id = active ? detail.thread.activeRunId : latestStartedRun,
              !interruptResults.values.contains(id),
              let request = interruptRequests.values.first(where: { $0.run == id }),
              active || (request.unresponsive && !detail.backgroundTasks.isEmpty) else {
            detail.stopRequest = nil
            return
        }
        detail.stopRequest = request
    }

    private func refreshRunState(runsChanged: Bool = false) {
        var latest: JSON = .null
        var started: JSON = .null
        var active: JSON = .null
        var queued: [JSON] = []
        for run in detail.rewindRuns.values {
            let ordinal = run["ordinal"].int ?? 0
            if ordinal > (latest["ordinal"].int ?? -1) { latest = run }
            if run["status"] != "queued", ordinal > (started["ordinal"].int ?? -1) { started = run }
            if run["status"] == "queued" {
                let message = messages[run["userMessageId"].string ?? ""] ?? .null
                if message["delegatedCompletion"] != .null || message["notification"] != .null { continue }
                queued.append(run)
            } else if ThreadSummary.liveStatuses.contains(run["status"].string ?? ""),
                      ordinal > (active["ordinal"].int ?? -1) {
                active = run
            }
        }
        detail.thread.status = active["status"].string ?? latest["status"].string ?? "idle"
        detail.thread.activeRunId = active["id"].string
        detail.thread.isRunning = active != .null
        if runsChanged {
            runHistory.latest = active == .null ? RunHistory.latestExecuted(detail.rewindRuns.values) : nil
        }
        latestStartedRun = started["id"].string
        detail.queuedRuns = queued.sorted {
            ($0["queuePosition"].int ?? $0["ordinal"].int ?? 0) < ($1["queuePosition"].int ?? $1["ordinal"].int ?? 0)
        }
        detail.queuedItems = detail.queuedRuns.compactMap { run in
            guard var message = messages[run["userMessageId"].string ?? ""] else {
                return heldItems.values.first { $0.runId == run["id"].string }?.raw
            }
            message["runId"] = run["id"]
            return message
        }
        refreshCapabilities()
        refreshBackgroundTasks()
        refreshStop()
    }

    private func refreshResume() -> Bool {
        let next = runHistory.resumableRun(in: detail, sessions: sessions, providerThreads: providerThreads)
        guard next != detail.resumableRunID else { return false }
        detail.resumableRunID = next
        return true
    }

    @discardableResult
    private func refreshCapabilities() -> Bool {
        let resumeChanged = refreshResume()
        let previous = detail.supportsSteer
        let wasCompacting = detail.activeCompactionCommand
        let rollback = detail.supportsRollback
        let oldGoal = detail.goal
        let nonForkable = detail.nonForkableProviderThreadIDs
        let active = providerThreads.first { $0["id"] == detail.thread.raw["activeProviderThreadId"] }
        detail.goal = active.flatMap(ThreadGoal.init(providerThread:))
        detail.nonForkableProviderThreadIDs = ReplyFork.unsupportedProviderThreads(providerThreads, sessions: sessions)
        let previousLock = detail.lockedProviderID
        let run = detail.thread.activeRunId.flatMap { detail.rewindRuns[$0] }
        let turn = runHistory.runningTurn(for: run)
        let previousModel = detail.reportedModel
        detail.reportedModel = turn?["model"].string
        let providerID = run?["providerThreadId"].string ?? detail.thread.raw["activeProviderThreadId"].string
        let provider = providerThreads.first { $0["id"].string == providerID }
            ?? providerThreads.first { $0["appThreadId"].string == detail.thread.id && $0["providerSessionId"] != .null }
        let session: JSON?
        if let key = provider?["providerSessionId"].string {
            session = sessions.first { $0["id"].string == key }
        } else {
            session = sessions.last { $0["status"] != "stopped" && $0["status"] != "error" }
        }
        let instance = detail.thread.modelSelection?["instanceId"].string ?? detail.thread.modelSelection?["provider"].string
        // A stopped provider can still hand off from its saved thread history.
        let saved = active?["appThreadId"].string == detail.thread.id && active?["providerInstanceId"].string == instance
        let canSwitch = session.map { $0["capabilities"]["sessions"]["supportsProviderSwitchingViaHandoff"] == true }
            ?? (detail.thread.activeRunId == nil && (detail.rewindRuns.isEmpty || detail.thread.raw["historyOrigin"] == "v1_import" || saved))
        detail.lockedProviderID = canSwitch ? nil : instance
        let providerChanged = resumeChanged || previousModel != detail.reportedModel ||
            oldGoal != detail.goal || nonForkable != detail.nonForkableProviderThreadIDs ||
            previousLock != detail.lockedProviderID
        if let sessionID = active?["providerSessionId"].string {
            detail.supportsRollback = sessions.first { $0["id"].string == sessionID }.map { session in
                let capabilities = session["capabilities"]
                let checkpointing = capabilities["checkpointing"]
                return capabilities["threads"]["canRollbackThread"] != false &&
                    checkpointing["providerRollbackReturnsSnapshot"] != false &&
                    (checkpointing["providerCanRollbackConversation"] != false ||
                     capabilities["context"]["canConsumeHandoffSummaries"] == true)
            }
        } else {
            detail.supportsRollback = false
        }
        guard let id = detail.thread.activeRunId, let run else {
            detail.supportsSteer = true
            detail.activeCompactionCommand = false
            return providerChanged || !previous || wasCompacting || rollback != detail.supportsRollback
        }
        let turns = session?["capabilities"]["turns"] ?? .null
        let supported = turns["supportsActiveSteering"].bool == true ||
            (turns["supportsInterrupt"].bool == true && turns["supportsSteeringByInterruptRestart"].bool == true)
        let message = messages[run["userMessageId"].string ?? ""]
        let text = (message?["text"].string ?? "").drop(while: \.isWhitespace)
        let command = text.prefix { !$0.isWhitespace }
        let compact = command.lowercased() == "/compact"
        let standalone = text[command.endIndex...].allSatisfy(\.isWhitespace) &&
            message?["role"] == "user" && message?["attachments"].array?.isEmpty != false
        detail.activeCompactionCommand = compact && standalone
        let blocked = detail.activeCompactionCommand || (standalone && command.lowercased() == "/logout") ||
            (compactingRuns.contains(id) && (turns["activeSteeringDuringCompaction"] != true || compact))
        // A parked message can start a new turn if the intended provider turn never starts.
        detail.supportsSteer = supported && !blocked && turn != nil &&
            !interruptRequests.values.contains { $0.run == id }
        return providerChanged || previous != detail.supportsSteer || wasCompacting != detail.activeCompactionCommand ||
            rollback != detail.supportsRollback
    }

    private func isVisible(_ item: TimelineItem) -> Bool {
        guard let id = item.runId else { return true }
        let run = detail.rewindRuns[id] ?? .null
        if run["status"] == "rolled_back" { return false }
        if item.raw["inputIntent"] == "queued_turn",
           run["status"] == "queued" || (run["status"] == "cancelled" && run["startedAt"] == .null) {
            return false
        }
        if item.raw["type"] == "run_interrupt_result", let node = item.raw["nodeId"].string,
           supersededRoots.contains(node), !interruptRequests.values.contains(where: { $0.run == id }) { return false }
        return true
    }

    @discardableResult
    private func pruneHiddenItems() -> Bool {
        let kept = detail.items.filter(isVisible)
        guard kept.count != detail.items.count else { return false }
        detail.items = kept
        reindex()
        return true
    }

    private func timelineItem(_ row: JSON) -> TimelineItem? {
        guard let id = row["requestId"].string, let resolved = resolvedRequests[id],
              row["threadId"].string == nil || row["threadId"].string == detail.thread.id else {
            return TimelineItem(wire: row)
        }
        var enriched = row
        enriched["resolvedRequest"] = resolved
        return TimelineItem(wire: enriched)
    }

    private func updateItem(_ payload: JSON) -> Bool {
        var row = payload
        if let id = row["id"].string, let index = indices[id], row.object?["deferredWork"] == nil {
            let deferred = detail.items[index].raw["deferredWork"]
            if deferred != .null { row["deferredWork"] = deferred }
        }
        guard let item = timelineItem(row) else { return false }
        let ordinal = row["ordinal"].int ?? 0
        retainControlItem(row)
        let resumeChanged = row["type"] == "error" && refreshResume()
        let request = row["requestId"].string != nil || ThreadPrompt.appRequest(row) != nil
        let interrupt = row["type"] == "run_interrupt_request" || row["type"] == "run_interrupt_result"
        if interrupt { refreshStop() }
        if request { refreshRequests() }
        if row["type"] == "run_interrupt_request" { pruneHiddenItems() }
        if row["type"] == "run_interrupt_request" || row["type"] == "compaction" { refreshCapabilities() }
        guard isVisible(item) else {
            if unloadedEdits[item.id] != nil { unloadedEdits[item.id] = row }
            if row["inputIntent"] == "queued_turn" {
                heldItems[item.id] = item
                refreshRunState()
            }
            if let index = indices[item.id] {
                detail.items.remove(at: index)
                reindex()
            }
            return true
        }
        if let index = indices[item.id], detail.items[index].raw["ordinal"].int == ordinal,
           detail.items[index].runId == item.runId {
            let previous = detail.items[index]
            if previous.kind != item.kind || previous.sender != item.sender ||
                (previous.status != item.status && previous.isControlItem != item.isControlItem) ||
                previous.raw["deferredWork"] != item.raw["deferredWork"] {
                detail.timelineOrder = UUID()
            }
            detail.visibilityRevision.record(from: previous.displayKind, to: item.displayKind)
            detail.items[index] = item
            return true
        }
        // Late edits to unloaded history must not insert an isolated row above the window.
        if cursor != nil || !detail.historyGaps.isEmpty, indices[item.id] == nil, ordinal <= latestOrdinal {
            let live = item.runId.flatMap { detail.rewindRuns[$0]?["status"].string }.map(ThreadSummary.liveStatuses.contains) ?? false
            let inWindow = item.runId.flatMap { firstRunOrdinals[$0] }.map { $0 <= ordinal } ?? false
            if !live && !inWindow {
                unloadedEdits[item.id] = row
                return request || interrupt || resumeChanged
            }
        }
        latestOrdinal = max(latestOrdinal, ordinal)
        insert(item)
        return true
    }

    private func insert(_ item: TimelineItem) {
        unloadedEdits[item.id] = nil
        if let previous = indices.removeValue(forKey: item.id) {
            detail.items.remove(at: previous)
            reindex()
        }
        let ordinal = item.raw["ordinal"].int ?? .max
        if let last = detail.items.last, last.raw["threadId"].string == detail.thread.id,
           (last.raw["ordinal"].int ?? 0) >= ordinal,
           let index = detail.items.firstIndex(where: {
               guard $0.raw["threadId"].string == detail.thread.id else { return false }
               let other = $0.raw["ordinal"].int ?? 0
               return other > ordinal || (other == ordinal && $0.id > item.id)
           }) {
            detail.items.insert(item, at: index)
            reindex()
        } else {
            index(item, at: detail.items.count)
            detail.items.append(item)
            if item.raw["deferredWork"] != .null { detail.timelineOrder = UUID() }
        }
    }

    private func index(_ item: TimelineItem, at position: Int) {
        indices[item.id] = position
        if let run = item.runId, item.raw["threadId"].string == detail.thread.id, let ordinal = item.raw["ordinal"].int {
            firstRunOrdinals[run] = min(firstRunOrdinals[run] ?? .max, ordinal)
        }
    }

    private func reindex() {
        detail.timelineOrder = UUID()
        indices.removeAll(keepingCapacity: true)
        firstRunOrdinals.removeAll(keepingCapacity: true)
        for (position, item) in detail.items.enumerated() { index(item, at: position) }
    }

    func sourceThreadID(of itemID: String) -> String? {
        guard let index = indices[itemID] else { return nil }
        return detail.items[index].raw["threadId"].string
    }

    func historyCursor(throughEntryID: String? = nil, gapBefore: String? = nil, workAnchor: String? = nil) -> String? {
        if let workAnchor {
            guard let index = indices[workAnchor] else { return nil }
            return detail.items[index].raw["deferredWork"]["cursor"].string
        }
        if let gapBefore { return detail.historyGaps.first { $0.seamItemID == gapBefore }?.cursor }
        // Every missing entry is above the newest gap's seam.
        if throughEntryID != nil, let gap = detail.historyGaps.last { return gap.cursor }
        return cursor
    }

    // Returns a cursor only when the same action should continue within its request budget.
    @discardableResult
    func prepend(_ response: JSON, requestedCursor: String, throughEntryID: String? = nil,
                 workAnchor: String? = nil) throws -> String? {
        let gap = detail.historyGaps.first { $0.cursor == requestedCursor }
        if let workAnchor {
            guard historyCursor(workAnchor: workAnchor) == requestedCursor else { return nil }
        } else if requestedCursor != cursor && gap == nil { return nil }

        let page = try response.records()
        let next = page["nextCursor"].string
        guard let rows = page["items"].array, next != requestedCursor, next != "",
              page["hasMoreHistory"].bool == (next != nil) else { throw WorkspaceReadError.invalidPage }
        let items = rows.map(projectedItem)
        if let workAnchor {
            try mergeWork(items, anchorID: workAnchor, next: next)
            mergeSubagents(page)
            return next
        }

        let detached = page["detached"] == true
        let previousGaps = detail.historyGaps
        let incoming = historyItems(items)
        if incoming.contains(where: { indices[$0.id] == nil }) {
            // Forks restart ordinals. Their pages always join the window at the top.
            if detached || !previousGaps.isEmpty ||
                (incoming.allSatisfy(isLocalOrdinal) && detail.items.allSatisfy(isLocalOrdinal)) {
                mergeByOrdinal(incoming, in: detail.items.indices)
            } else {
                interleave(incoming)
            }
            reindex()
        }
        detail.advanceHistory(items, requested: requestedCursor, next: next, detached: detached, top: &topSeam)
        if previousGaps != detail.historyGaps { detail.timelineOrder = UUID() }
        if cursor == nil && detail.historyGaps.isEmpty { unloadedEdits.removeAll() }
        mergeSubagents(page)
        refreshRequests()
        guard !detached, let next else { return nil }
        if let throughEntryID {
            guard !items.contains(where: { $0["id"].string == throughEntryID || $0["messageId"].string == throughEntryID })
            else { return nil }
            return historyCursor(throughEntryID: throughEntryID)
        }
        if let gap, items.contains(where: { (HistorySeam($0)?.ordinal ?? .max) <= gap.afterOrdinal }) { return nil }
        guard next == cursor || detail.historyGaps.contains(where: { $0.cursor == next }) else { return nil }
        let startsTurn = items.contains {
            $0["type"] == "notification" || ($0["type"] == "user_message" &&
                $0["inputIntent"] != "steer" && $0["inputIntent"] != "promoted_queued_to_steer")
        }
        return page["hasEarlierUserMessage"] == true || !startsTurn ? next : nil
    }

    private func isLocalOrdinal(_ item: TimelineItem) -> Bool {
        item.raw["threadId"].string == detail.thread.id && item.raw["type"] != "fork" && item.raw["ordinal"].int != nil
    }

    private func historyItems(_ items: [JSON]) -> [TimelineItem] {
        var seen = Set<String>()
        return items.compactMap { source in
            guard let id = source["id"].string, seen.insert(id).inserted else { return nil }
            if let index = indices[id] {
                let current = detail.items[index]
                if source["deferredWork"] != .null, current.raw["deferredWork"] == .null, !expandedWork.contains(id) {
                    detail.items[index] = current.withDeferredWork(source["deferredWork"])
                    detail.timelineOrder = UUID()
                }
                return detail.items[index]
            }
            var raw = source
            if raw["threadId"].string == detail.thread.id, raw["requestFromOtherThread"] != true {
                if let edit = unloadedEdits.removeValue(forKey: id) {
                    raw = edit
                    if source["deferredWork"] != .null { raw["deferredWork"] = source["deferredWork"] }
                } else if let request = raw["requestId"].string {
                    raw = requestItems[request] ?? raw
                } else if let request = appRequests[id] {
                    raw = request
                }
                if raw["requestId"].string != nil || ThreadPrompt.appRequest(raw) != nil {
                    retainControlItem(raw)
                }
            }
            guard let item = timelineItem(raw), isVisible(item) else { return nil }
            return item
        }
    }

    private func mergeWork(_ items: [JSON], anchorID: String, next: String?) throws {
        guard let start = indices[anchorID] else { return }
        let anchor = detail.items[start]
        var deferred = anchor.raw["deferredWork"]
        guard let first = anchor.raw["ordinal"].int, let last = deferred["lastOrdinal"].int, first <= last
        else { throw WorkspaceReadError.invalidPage }
        let source = anchor.raw["threadId"]
        let incoming = historyItems(items.filter {
            $0["threadId"] == source && (first...last).contains($0["ordinal"].int ?? -1)
        })
        if let next {
            deferred["cursor"] = .string(next)
        } else {
            deferred = .null
            expandedWork.insert(anchorID)
        }
        detail.items[start] = anchor.withDeferredWork(deferred)
        var end = start + 1
        while end < detail.items.count {
            let item = detail.items[end].raw
            guard item["threadId"] == source, item["type"] != "fork", (item["ordinal"].int ?? .max) <= last else { break }
            end += 1
        }
        if incoming.contains(where: { indices[$0.id] == nil }) {
            mergeByOrdinal(incoming, in: start..<end)
            reindex()
        } else {
            detail.timelineOrder = UUID()
        }
    }

    private func mergeByOrdinal(_ page: [TimelineItem], in range: Range<Int>) {
        var merged: [TimelineItem] = []
        var position = range.lowerBound
        for item in page where indices[item.id] == nil {
            let ordinal = item.raw["ordinal"].int ?? .max
            while position < range.upperBound, (detail.items[position].raw["ordinal"].int ?? .max) <= ordinal {
                merged.append(detail.items[position])
                position += 1
            }
            merged.append(item)
        }
        detail.items.replaceSubrange(range.lowerBound..<position, with: merged)
    }

    private func interleave(_ page: [TimelineItem]) {
        var merged: [TimelineItem] = []
        var pending: [TimelineItem] = []
        var start = 0
        for item in page {
            if let index = indices[item.id] {
                guard index >= start else { continue }
                merged.append(contentsOf: detail.items[start..<index])
                merged.append(contentsOf: pending)
                pending.removeAll(keepingCapacity: true)
                merged.append(item)
                start = index + 1
            } else {
                pending.append(item)
            }
        }
        merged.append(contentsOf: pending)
        detail.items.replaceSubrange(..<start, with: merged)
    }

    private func mergeSubagents(_ page: JSON) {
        var seen = Set(subagentIndices.keys)
        let older = (page["subagents"].array ?? []).filter { row in
            guard let id = row["id"].string else { return false }
            return seen.insert(id).inserted
        }
        if !older.isEmpty {
            detail.subagents.insert(contentsOf: older, at: 0)
            for (index, agent) in detail.subagents.enumerated() {
                if let id = agent["id"].string { subagentIndices[id] = index }
            }
        }
    }
}

private extension TimelineItem {
    func withDeferredWork(_ value: JSON) -> TimelineItem {
        var fields = raw.object ?? [:]
        fields["deferredWork"] = value == .null ? nil : value
        return TimelineItem(id: id, kind: kind, title: title, text: text, status: status, isStreaming: isStreaming,
                            createdAt: createdAt, attachments: attachments, raw: .object(fields), runId: runId, sender: sender)
    }
}

// A provider without native resume can still receive a prompt it never accepted.
// Retain only delivery identities and attempt order, not the provider turn bodies.
private struct RunHistory {
    var latest: JSON?
    var failures: [String: JSON] = [:]
    private var attempts: [String: [String: (ordinal: Int, restarted: Bool)]] = [:]
    private var deliveries: [String: String] = [:]
    private var running: [String: JSON] = [:]

    func runningTurn(for run: JSON?) -> JSON? {
        guard let run, run["status"] == "running", let attempt = run["activeAttemptId"].string else { return nil }
        return running.values.lazy.filter {
            $0["runAttemptId"].string == attempt && $0["nodeId"] == run["rootNodeId"]
        }.max { ($0["ordinal"].int ?? 0) < ($1["ordinal"].int ?? 0) }
    }

    mutating func recordAttempt(_ row: JSON) {
        guard let run = row["runId"].string, let id = row["id"].string, let ordinal = row["attemptOrdinal"].int else { return }
        attempts[run, default: [:]][id] = (ordinal, row["reason"] == "steering_restart")
    }

    mutating func recordTurn(_ row: JSON) {
        guard let id = row["id"].string else { return }
        let attempt = row["runAttemptId"].string
        deliveries[id] = row["promptDropped"] == true ? nil : attempt
        running[id] = row["status"] == "running" ? row : nil
    }

    static func latestExecuted(_ runs: Dictionary<String, JSON>.Values) -> JSON? {
        // A held queue can run out of ordinal order. Match the host's latestExecutedRun.
        guard runs.contains(where: { $0["status"] == "interrupted" || $0["status"] == "failed" }) else { return nil }
        var latest: JSON?
        var end = (Date.distantPast, -1)
        for run in runs where run["status"] != "queued" && !(run["status"] == "cancelled" && run["startedAt"] == .null) {
            let key = (run["completedAt"].workspaceDate ?? .distantFuture, run["ordinal"].int ?? 0)
            if key > end { latest = run; end = key }
        }
        return latest
    }

    func resumableRun(in detail: ThreadDetail, sessions: [JSON], providerThreads: [JSON]) -> String? {
        guard let run = latest, let id = run["id"].string else { return nil }
        if run["status"] == "failed" {
            let error = failures.values.lazy.filter { $0["runId"] == run["id"] && $0["nodeId"] == run["rootNodeId"] }
                .max { failureOrder($0) < failureOrder($1) }?["failure"]
            let session = sessions.last { $0["providerInstanceId"] == detail.thread.raw["providerInstanceId"] }
            guard error?["class"] == "usage_limit",
                  session?["lastError"].string == nil || session?["lastError"] == error?["message"] else { return nil }
        } else if run["status"] != "interrupted" { return nil }
        let sessionID = providerThreads.first { $0["id"] == run["providerThreadId"] }?["providerSessionId"].string
        let session = sessionID.map { key in sessions.first { $0["id"].string == key } }
            ?? sessions.last { $0["providerInstanceId"] == run["providerInstanceId"] }
        if session?["capabilities"]["turns"]["supportsNativeResume"] == false && !hasUnsentInput(id, in: detail) { return nil }
        return id
    }

    private func failureOrder(_ row: JSON) -> (Date, Int, String) {
        (row["updatedAt"].workspaceDate ?? .distantPast, row["ordinal"].int ?? 0, row["id"].string ?? "")
    }

    private func hasUnsentInput(_ id: String, in detail: ThreadDetail) -> Bool {
        let received = Set(deliveries.values)
        var seen = Set<String>()
        var current = id
        while seen.insert(current).inserted, let run = detail.rewindRuns[current] {
            var accepted = 0
            var restart = 0
            for (key, attempt) in attempts[current] ?? [:] {
                if received.contains(key) { accepted = max(accepted, attempt.ordinal) }
                if attempt.restarted { restart = max(restart, attempt.ordinal) }
            }
            if restart > accepted { return true }
            if accepted > 0 { return false }
            guard let source = run["manualContinuationOfRunId"].string else { return true }
            current = source
        }
        return false
    }
}

private func upsert(_ row: JSON, in rows: inout [JSON]) {
    if let i = rows.lastIndex(where: { $0["id"] == row["id"] }) { rows[i] = row }
    else { rows.append(row) }
}

private extension JSON {
    // orchestrationV2IdTable indexes IDs only on records and their projected `item`.
    // A tool's input can use the same keys for unrelated numbers.
    func records(in key: String? = nil) throws -> JSON {
        let container = key.map { self[$0] } ?? self
        guard let ids = self["ids"].array else { return container }
        func reference(_ value: JSON) throws -> JSON {
            guard value.double != nil else { return value }
            guard let index = value.int, ids.indices.contains(index) else { throw WorkspaceReadError.invalidSnapshot }
            return ids[index]
        }
        func record(_ value: JSON) throws -> JSON {
            guard var fields = value.object else { return value }
            for (name, field) in fields {
                if name == "item" {
                    fields[name] = try record(field)
                } else if field.double != nil && (name == "id" || name.hasSuffix("Id")) {
                    fields[name] = try reference(field)
                } else if name.hasSuffix("Ids"), let values = field.array {
                    fields[name] = .array(try values.map(reference))
                }
            }
            return .object(fields)
        }
        guard var fields = container.object else { throw WorkspaceReadError.invalidSnapshot }
        fields["ids"] = nil
        return .object(try fields.mapValues { value in
            if let rows = value.array { return .array(try rows.map(record)) }
            return try record(value)
        })
    }
}
