import Foundation

enum MessageDelivery: Equatable, Sendable {
    case start, queue, steer(runID: String)
}

enum MessageCheckout: Equatable, Sendable {
    case guarded(JSON)
    case legacy(JSON?)
}

extension ThreadSummary {
    func matchesModes(_ selection: ChatSelection) -> Bool {
        runtimeMode == selection.runtimeMode && interactionMode == selection.interactionMode
    }

    func queueCheckout(in directory: String) -> JSON {
        ["projectId": .string(projectId), "directory": .string(directory),
         "branch": branch.map(JSON.string) ?? .null, "worktreePath": worktreePath.map(JSON.string) ?? .null]
    }
}

private extension RPCClient {
    // Check on the transport actor so a reconnect cannot queue a launch against an old catalog.
    func launchThread(_ payload: JSON, on socketID: Int?) async throws -> JSON {
        if let socketID, connectedSocketID != socketID { throw WorkspaceError.unavailable }
        return try await call("orchestration.launchThread", payload)
    }
}

struct ChatTurn: Sendable {
    // The other clients hide this exact marker when displaying attachment-only messages.
    static let attachmentPrompt = "[User attached one or more files without additional text. Respond using the conversation context and the attached files.]"

    let messageID: String
    let text: String
    let selection: ChatSelection
    var attachments: [JSON] = []
    var context: JSON?

    private var title: String {
        let title = ComposerReference.display(text, context: context ?? .null)
        let words = title.prefix(240).split(whereSeparator: \.isWhitespace)
        if !words.isEmpty { return String(words.joined(separator: " ").prefix(120)) }
        return attachments.first?["name"].string ?? String(localized: "New thread")
    }

    private var message: JSON {
        let needsPrompt = !attachments.isEmpty && text.allSatisfy(\.isWhitespace)
        var payload: JSON = ["messageId": .string(messageID), "text": .string(needsPrompt ? Self.attachmentPrompt : text),
                             "attachments": .array(attachments)]
        if let context { payload["context"] = context }
        return payload
    }

    func launch(projectID: String, threadID: String, workspace: JSON, generateTitle: Bool) -> JSON {
        [
            "commandId": .string(messageID), "creationSource": "mobile",
            "threadId": .string(threadID), "projectId": .string(projectID),
            "title": .string(title), "generateTitle": .bool(generateTitle),
            "modelSelection": selection.modelSelection,
            "runtimeMode": .string(selection.runtimeMode),
            "interactionMode": .string(selection.interactionMode),
            "workspaceStrategy": workspace, "initialMessage": message
        ]
    }

    func dispatch(threadID: String, delivery: MessageDelivery, planID: String? = nil, freshContext: Bool = false) -> JSON {
        var result = message
        result["type"] = "message.dispatch"
        result["commandId"] = .string(messageID)
        result["createdBy"] = "user"
        result["creationSource"] = "mobile"
        result["threadId"] = .string(threadID)
        result["modelSelection"] = selection.modelSelection
        result["titleSeed"] = .string(title)
        if freshContext { result["freshContext"] = true }
        switch delivery {
        case .queue:
            result["dispatchMode"] = ["type": "queue_after_active"]
        case .steer(let run):
            // A delivery intent would retarget the message to whichever run is active on arrival.
            result["dispatchMode"] = ["type": "steer_active", "targetRunId": .string(run), "onlyIfActive": true]
        case .start:
            // A new turn from another phone can start before this message arrives.
            result["dispatchMode"] = ["type": "start_immediately"]
        }
        if let planID {
            result["sourcePlanRef"] = ["threadId": .string(threadID), "planId": .string(planID)]
        }
        return result
    }

    func reply(to thread: ThreadSummary, checkout: MessageCheckout, delivery: MessageDelivery,
               planID: String? = nil, freshContext: Bool = false) throws -> JSON {
        var payload: JSON
        switch checkout {
        case .guarded(let target):
            payload = dispatch(threadID: thread.id, delivery: delivery, planID: planID, freshContext: freshContext)
            payload["queueCheckout"] = target
            payload["dispatchModes"] = [
                "expected": ["runtimeMode": .string(thread.runtimeMode), "interactionMode": .string(thread.interactionMode)],
                "selected": ["runtimeMode": .string(selection.runtimeMode), "interactionMode": .string(selection.interactionMode)]
            ]
        case .legacy(let target):
            guard delivery == .start, planID == nil, !freshContext, !thread.isRunning, thread.matchesModes(selection) else {
                throw WorkspaceError.unavailable
            }
            // A turn can start while the warning is open. Never steer it on an older host.
            payload = dispatch(threadID: thread.id, delivery: .queue)
            if let target {
                payload["queueCheckout"] = target
                payload["preserveHeldQueue"] = true
            }
        }
        return payload
    }

    static func continuation(thread: ThreadSummary, directory: String, sequence: Int,
                             runID: String, messageID: String, selection: ChatSelection) throws -> JSON {
        guard let model = thread.modelSelection else { throw WorkspaceError.noModel }
        let turn = Self(messageID: messageID, text: "Continue where you left off.", selection: selection)
        var command = turn.dispatch(threadID: thread.id, delivery: .start)
        command["manualContinuationOfRunId"] = .string(runID)
        command["ifUnchangedSinceSequence"] = .number(Double(sequence))
        if !thread.matchesModes(selection) {
            command["manualContinuationModes"] = [
                "runtimeMode": .string(selection.runtimeMode), "interactionMode": .string(selection.interactionMode)
            ]
        }
        // Guard the saved model, even if the user picked a different one to get past a usage limit.
        var expected = thread.queueCheckout(in: directory)
        expected["modelSelection"] = model
        expected["runtimeMode"] = .string(thread.runtimeMode)
        expected["interactionMode"] = .string(thread.interactionMode)
        command["expectedThread"] = expected
        return command
    }
}

struct ChatCommands: Sendable {
    let rpc: RPCClient
    var subscription: RPCSubscription?

    func catalog() async throws -> ProviderCatalog {
        ProviderCatalog(config: try await rpc.call("server.getConfig", [:]))
    }

    struct Configuration: Equatable, Sendable {
        let catalog: ProviderCatalog
        let subscription: RPCSubscription
        let projectDefaults: ProjectThreadDefaults?
        var pressure: HostPressure?
        var usage: [SubscriptionStatus.Window]?
    }

    func configurationUpdates(includeUsage: Bool = false) -> AsyncThrowingStream<Configuration, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingNewest(1)) { continuation in
            let task = Task {
                do {
                    let stream = try await rpc.stream("subscribeServerConfig", [
                        "omitKeybindings": true, "workspaceSnapshotsOnDemand": true,
                        "providerCatalogsOnDemand": true, "hostPressure": true, "usageLimitSources": .bool(includeUsage)
                    ]) { ($0, $1) }
                    var config = ServerConfiguration()
                    var previous: Configuration?
                    for try await (event, subscription) in stream {
                        guard config.apply(event, from: subscription) else { continue }
                        if var next = previous, event["type"] == "hostPressureUpdated" {
                            next.pressure = HostPressure(config.value["hostPressure"])
                            if next.pressure != previous?.pressure { previous = next; continuation.yield(next) }
                            continue
                        }
                        let catalog: ProviderCatalog
                        if let previous, event["type"] == "usageLimitSourcesUpdated" { catalog = previous.catalog }
                        else { catalog = ProviderCatalog(config: config.value, synchronizedSocketID: subscription.socketID) }
                        let usage = includeUsage ? SubscriptionStatus.windows(config.value, catalog: catalog) : nil
                        let next = Configuration(catalog: catalog, subscription: subscription,
                                                 projectDefaults: ProjectThreadDefaults(config: config.value),
                                                 pressure: HostPressure(config.value["hostPressure"]), usage: usage)
                        if previous != next {
                            previous = next
                            continuation.yield(next)
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    @discardableResult
    func createProject(path: String, title: String? = nil) async throws -> String {
        let root = path.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let fallback = root.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? root
        let id = UUID().uuidString
        let project = try await rpc.call("projects.mutate", [
            "type": "project.create", "commandId": .string(UUID().uuidString), "projectId": .string(id),
            "title": .string(name.isEmpty ? fallback : name), "workspaceRoot": .string(root),
            "createWorkspaceRootIfMissing": true
        ])
        return project["id"].string ?? id
    }

    func defaultWorkspace(project: Project, catalog: ProviderCatalog) async throws -> JSON {
        guard catalog.prefersWorktree(for: project) else { return ["type": "root"] }
        let refs = try await rpc.call("vcs.listRefs", [
            "cwd": .string(project.workspaceRoot), "includeMatchingRemoteRefs": true
        ])
        return catalog.worktreeBase(project: project, refs: refs)
    }

    func launch(projectID: String, text: String, selection: ChatSelection, attachments: [JSON] = [], context: JSON? = nil,
                workspace: JSON = ["type": "root"], threadID: String = UUID().uuidString,
                messageID: String = UUID().uuidString, generateTitle: Bool = true, socketID: Int? = nil) async throws -> String {
        let turn = ChatTurn(messageID: messageID, text: text, selection: selection, attachments: attachments, context: context)
        let payload = turn.launch(projectID: projectID, threadID: threadID, workspace: workspace, generateTitle: generateTitle)
        let result = try await rpc.launchThread(payload, on: socketID)
        return result["threadId"].string ?? threadID
    }

    func send(thread: ThreadSummary, text: String, selection: ChatSelection,
              attachments: [JSON] = [], context: JSON? = nil, delivery: MessageDelivery = .start,
              freshContext: Bool = false, messageID: String = UUID().uuidString, planID: String? = nil,
              checkout: MessageCheckout) async throws {
        let turn = ChatTurn(messageID: messageID, text: text, selection: selection, attachments: attachments, context: context)
        let payload = try turn.reply(to: thread, checkout: checkout, delivery: delivery, planID: planID, freshContext: freshContext)
        _ = try await rpc.call("orchestration.dispatchCommand", payload, whileActive: subscription)
    }

    func implementPlan(thread: ThreadSummary, planID: String, text: String, selection: ChatSelection, queueCheckout: JSON) async throws {
        var build = selection
        build.interactionMode = "default"
        try await send(thread: thread, text: text, selection: build, planID: planID, checkout: .guarded(queueCheckout))
    }

    func stop(threadID: String, expectedActiveRunID: String?, checked: Bool, taskID: String? = nil) async throws {
        if checked {
            var fields: [String: JSON] = ["expectedActiveRunId": expectedActiveRunID.map(JSON.string) ?? .null]
            if let taskID { fields["expectedDelegatedTaskId"] = .string(taskID) }
            try await dispatch("thread.stop", threadID, fields)
        } else if let runID = expectedActiveRunID, taskID == nil {
            // Older hosts ignore unknown Stop fields. Interrupt the named turn directly.
            try await dispatch("run.interrupt", threadID, ["runId": .string(runID), "holdQueue": true])
        } else {
            throw ComposerProblem("Update the host to stop this work safely.")
        }
    }

    func rewind(_ item: TimelineItem, target: RewindTarget, catalog: ProviderCatalog?, restoreFiles: Bool,
                updates: AsyncThrowingStream<ThreadDetail, Error>) async throws -> [String] {
        let requestID = UUID().uuidString
        let unknown = RPCError(String(localized: "The server did not confirm the rewind. Check the chat before you try again."))
        return try await withThrowingTaskGroup(of: [String].self) { group in
            defer { group.cancelAll() }
            group.addTask {
                var submitted = false
                for try await detail in updates {
                    if submitted {
                        if let skipped = try target.completion(in: detail, requestID: requestID) { return skipped }
                        continue
                    }
                    // Downloading the original attachments can outlast this thread's connection.
                    guard let subscription = detail.subscription else { continue }
                    guard RewindTarget(item, detail: detail, catalog: catalog) == target else {
                        throw RPCError(String(localized: "The chat changed. Select the message again."))
                    }
                    try Task.checkCancellation()
                    let current = ChatCommands(rpc: rpc, subscription: subscription)
                    try await current.dispatch("checkpoint.rollback", target.threadID, [
                        "scopeId": .string(target.scopeID), "checkpointId": .string(target.checkpointID),
                        "restoreFiles": .bool(restoreFiles)
                    ], id: requestID)
                    submitted = true
                }
                throw unknown
            }
            group.addTask {
                try await Task.sleep(for: .seconds(120))
                throw unknown
            }
            guard let result = try await group.next() else { throw unknown }
            return result
        }
    }

    func resume(detail: ThreadDetail, directory: String, runID: String, selection: ChatSelection) async throws {
        let payload = try ChatTurn.continuation(thread: detail.thread, directory: directory, sequence: detail.sequence,
                                               runID: runID, messageID: UUID().uuidString, selection: selection)
        _ = try await rpc.call("orchestration.dispatchCommand", payload, whileActive: subscription)
    }

    func cancelQueued(threadID: String, runID: String, revision: QueuedMessageRevision) async throws {
        try await dispatch("queued-run.cancel", threadID, ["runId": .string(runID), "expectedMessage": revision.wire])
    }

    func resumeQueue(threadID: String, sequence: Int, checkout: JSON) async throws {
        try await dispatch("queue.resume", threadID, ["ifUnchangedSinceSequence": .number(Double(sequence)),
                                                       "queueCheckout": checkout])
    }

    func startQueued(threadID: String, runID: String, revision: QueuedMessageRevision, checkout: JSON) async throws {
        try await dispatch("queued-run.start", threadID, ["runId": .string(runID), "expectedMessage": revision.wire,
                                                         "queueCheckout": checkout])
    }

    func retryPreparation(threadID: String, runID: String) async throws {
        try await dispatch("prepared-run.retry", threadID, ["runId": .string(runID)])
    }

    func steerQueued(threadID: String, runID: String, targetRunID: String, revision: QueuedMessageRevision) async throws {
        try await dispatch("queued-message.promote-to-steer", threadID,
                           ["queuedRunId": .string(runID), "targetRunId": .string(targetRunID),
                            "expectedMessage": revision.wire])
    }

    func respond(threadID: String, requestID: String, decision: String, feedback: String? = nil) async throws {
        var fields: [String: JSON] = ["requestId": .string(requestID), "decision": .string(decision)]
        fields["feedback"] = feedback.map(JSON.string)
        try await dispatch("runtime-request.respond", threadID, fields)
    }

    func answer(threadID: String, requestID: String, answers: [String: JSON],
                attachmentsByQuestionID: [String: JSON] = [:]) async throws {
        var fields: [String: JSON] = ["requestId": .string(requestID), "answers": .object(answers)]
        if !attachmentsByQuestionID.isEmpty { fields["attachmentsByQuestionId"] = .object(attachmentsByQuestionID) }
        try await dispatch("runtime-request.respond", threadID, fields)
    }

    func dismiss(threadID: String, requestID: String) async throws {
        try await dispatch("thread.user-input.dismiss", threadID, ["requestId": .string(requestID)])
    }

    func rename(threadID: String, title: String) async throws {
        try await dispatch("thread.metadata.update", threadID, ["title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines))])
    }

    func setBranch(threadID: String, branch: String) async throws {
        try await dispatch("thread.metadata.update", threadID, ["branch": .string(branch)])
    }

    func deleteThread(_ id: String) async throws {
        try await dispatch("thread.delete", id)
    }

    func setArchived(threadID: String, archived: Bool) async throws {
        try await dispatch(archived ? "thread.archive" : "thread.unarchive", threadID)
    }

    // Undo passes the original row. Restore its position when returning to the original state.
    func setPinned(_ thread: ThreadSummary, pinned: Bool, newOrder: String? = nil) async throws {
        let order = pinned ? (thread.isPinned ? thread.raw["pinOrderKey"].string : newOrder) : nil
        try await dispatch(pinned ? "thread.pin" : "thread.unpin", thread.id,
                           order.map { ["orderKey": .string($0)] } ?? [:])
    }

    func setSettled(_ thread: ThreadSummary, settled: Bool) async throws {
        if settled {
            let date = thread.isSettled ? thread.raw["settledAt"].string : nil
            try await dispatch("thread.settle", thread.id, date.map { ["settledAt": .string($0)] } ?? [:])
        } else if thread.isSettled {
            try await dispatch("thread.unsettle", thread.id, ["reason": "user"])
        } else {
            try await dispatch("thread.unsettle", thread.id,
                               ["reason": "user", "restoreUnsettledAt": thread.raw["unsettledAt"]])
            if let key = thread.raw["activeOrderKey"].string {
                try await dispatch("thread.active.reorder", thread.id, ["orderKey": .string(key)])
            }
        }
    }

    func reorder(threadID: String, pinned: Bool, orderKey: String) async throws {
        try await dispatch(pinned ? "thread.pin.reorder" : "thread.active.reorder", threadID, ["orderKey": .string(orderKey)])
    }

    func visit(threadID: String, opened: Bool = true) async throws {
        try await dispatch("thread.visit", threadID, [
            "visitedAt": .string(Date().ISO8601Format(.iso8601(timeZone: .gmt, includingFractionalSeconds: true))),
            "opened": .bool(opened)
        ])
    }

    func markUnread(threadID: String) async throws {
        try await dispatch("thread.mark-unread", threadID)
    }

    func snooze(threadID: String, until: Date?) async throws {
        if let until {
            try await dispatch("thread.snooze", threadID, ["snoozedUntil": .string(until.ISO8601Format())])
        } else {
            try await dispatch("thread.unsnooze", threadID, ["reason": "user"])
        }
    }

    func fork(threadID: String, sideChat: Bool = false, runID: String? = nil) async throws -> String {
        let target = UUID().uuidString
        let command = Self.forkCommand(threadID: threadID, targetID: target, sideChat: sideChat, runID: runID)
        _ = try await rpc.call("orchestration.dispatchCommand", command, whileActive: subscription)
        return target
    }

    static func forkCommand(threadID: String, targetID: String, sideChat: Bool, runID: String?) -> JSON {
        let point: JSON = runID.map { ["type": "run", "runId": .string($0)] } ?? ["type": "latest_stable"]
        return [
            "type": "thread.fork", "commandId": .string(UUID().uuidString),
            "createdBy": "user", "creationSource": "mobile",
            "sourceThreadId": .string(threadID), "targetThreadId": .string(targetID),
            "sourcePoint": point, "sideChat": .bool(sideChat)
        ]
    }

    private func dispatch(_ type: String, _ threadID: String, _ fields: [String: JSON] = [:],
                          id: String = UUID().uuidString) async throws {
        var payload = fields
        payload["type"] = .string(type)
        payload["threadId"] = .string(threadID)
        payload["commandId"] = .string(id)
        _ = try await rpc.call("orchestration.dispatchCommand", .object(payload), whileActive: subscription)
    }
}
