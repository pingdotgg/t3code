import Foundation

struct PendingSend: Codable, Equatable, Sendable {
    var messageID = UUID().uuidString
    let threadID: String
    let workspace: JSON?
    let message: DraftMessage

    func launchedThread(projectID: String, text: String, selection: ChatSelection) -> ThreadSummary {
        let title = ComposerReference.display(text, context: message.context ?? .null)
        var summary = ThreadSummary(id: threadID, projectId: projectID, title: String(title.prefix(70)))
        summary.modelSelection = selection.modelSelection
        summary.runtimeMode = selection.runtimeMode
        summary.interactionMode = selection.interactionMode
        summary.branch = workspace?["expectedBranch"].string ?? workspace?["branch"].string
        summary.worktreePath = workspace?["worktreePath"].string
        summary.isRunning = true
        return summary
    }

    func wasAccepted(detail: ThreadDetail?, call: (String, JSON) async throws -> JSON) async throws -> Bool {
        // A queued run has a message ID before it has a timeline item.
        if let detail, !detail.isCached, detail.thread.id == threadID,
           detail.queuedRuns.contains(where: { $0["userMessageId"].string == messageID }) {
            return true
        }
        // IdAllocator.userTurnItem derives this key from the client UUID, even outside the loaded window.
        let itemID = "turn-item:message:" + messageID
        let response = try await call("orchestration.getTurnItem", [
            "threadId": .string(threadID), "itemId": .string(itemID)
        ])
        if response.object?["item"] == .null { return false }
        let item = response["item"]
        guard item["type"] == "user_message", item["id"].string == itemID,
              item["threadId"].string == threadID, item["messageId"].string == messageID else {
            throw ComposerProblem("Could not confirm the previous send. Check the thread and try again.")
        }
        return true
    }
}

extension ChatCommands {
    func launchWorkspace(_ selected: JSON?, project: Project, catalog: ProviderCatalog?, permissions: Set<String>) async throws -> JSON {
        guard let selected else {
            guard let catalog else { throw WorkspaceError.noModel }
            let target = try await defaultWorkspace(project: project, catalog: catalog)
            guard !catalog.prefersWorktree(for: project) || target["type"] == "worktree" else {
                throw ComposerProblem("This project cannot create a worktree. Choose a workspace before sending.")
            }
            return target
        }
        if selected["type"] == "pull_request" {
            guard permissions.isSuperset(of: ["orchestration:operate", "source-control:write"]) else { throw WorkspaceError.readOnly }
            return try await ReviewTriage.checkout(selected, cwd: project.workspaceRoot) {
                try await rpc.call("git.preparePullRequestThread", $0)
            }
        }
        return try await Self.validateWorkspace(selected, project: project) { try await rpc.call("vcs.listRefs", $0) }
    }

    static func validateWorkspace(_ workspace: JSON, project: Project, listRefs: (JSON) async throws -> JSON) async throws -> JSON {
        let unavailable = ComposerProblem("This workspace is no longer available. Choose a workspace before sending.")
        let kind = workspace["type"].string
        let ref: String?
        switch kind {
        case "root":
            if workspace["expectedBranch"] == .null { return workspace }
            ref = workspace["expectedBranch"].string
        case "existing_worktree": ref = workspace["branch"].string
        case "worktree": ref = workspace["baseRef"].string
        default: throw unavailable
        }
        guard kind == "existing_worktree" || ref != nil else { throw unavailable }
        var input: JSON = [
            "cwd": .string(project.workspaceRoot), "includeMatchingRemoteRefs": true, "refresh": true
        ]
        if let ref { input["query"] = .string(ref) }
        while true {
            let page = try await listRefs(input)
            if kind == "worktree", ref == "HEAD",
               page["isRepo"] == true || project.raw["trackedFolders"].array?.isEmpty == false {
                return workspace
            }
            guard page["isRepo"] == true else { throw unavailable }
            for branch in page["refs"].array ?? [] {
                if let ref, branch["name"].string?.utf8.elementsEqual(ref.utf8) != true { continue }
                if kind == "root" {
                    if branch["current"] == true && branch["isRemote"] != true { return workspace }
                } else if kind == "existing_worktree" {
                    if let path = workspace["worktreePath"].string, branch["worktreePath"].string == path { return workspace }
                } else if workspace["startFromOrigin"] != true || branch["isRemote"] == true || page["hasPrimaryRemote"] == true {
                    return workspace
                }
            }
            guard let cursor = page["nextCursor"].int, cursor > (input["cursor"].int ?? 0) else { throw unavailable }
            input["cursor"] = .number(Double(cursor))
            input["refresh"] = false
        }
    }
}
