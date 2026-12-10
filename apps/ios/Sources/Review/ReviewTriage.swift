import Foundation

enum ReviewTriage {
    enum Failure: LocalizedError {
        case prompt, checkout, pendingSend

        var errorDescription: String? {
            switch self {
            case .prompt: String(localized: "The server did not return a triage prompt.")
            case .checkout: String(localized: "The worktree is not at the pull request head. Check for local changes and try again.")
            case .pendingSend: String(localized: "Check the previous send before changing this draft.")
            }
        }
    }

    static func prepare(client: JSON, call: (String, JSON) async throws -> JSON) async throws -> (projectID: String, prompt: String) {
        let id = try await Project.ensureScratchID(call: call)
        try Task.checkCancellation()
        let session = try await call("server.prepareTriage", ["client": client])
        guard let prompt = session["prompt"].string, !prompt.allSatisfy(\.isWhitespace) else { throw Failure.prompt }
        return (id, prompt)
    }

    // Resolve at send time. A fork can have the same branch name as a local branch.
    static func checkout(_ selection: JSON, cwd: String, prepare: (JSON) async throws -> JSON) async throws -> JSON {
        guard let url = ReviewItem.webURL(selection["reference"]) else { throw Failure.checkout }
        let result = try await prepare(["cwd": .string(cwd), "reference": .string(url.absoluteString), "mode": "worktree"])
        let atHead = result.object?["isOnPullRequestHead"] ?? true
        guard atHead == true,
              let path = result["worktreePath"].string, !path.isEmpty,
              let branch = result["branch"].string, !branch.isEmpty else { throw Failure.checkout }
        return ["type": "existing_worktree", "worktreePath": .string(path), "branch": .string(branch)]
    }
}

struct ReviewThread {
    let id: String
    let title: String
    let archived: Bool
    let settled: Bool

    init?(_ row: JSON) {
        guard let id = row["id"].string, !id.isEmpty else { return nil }
        self.id = id
        let name = row["title"].string ?? ""
        title = name.isEmpty ? String(localized: "Untitled thread") : name
        archived = row["archivedAt"] != .null
        settled = row["settled"].bool == true
    }
}

struct ReviewWatch: Equatable {
    let threadID: String
    let projectID: String
    private let key: JSON
    private let linkedAt: JSON
    private let startedAt: JSON
    private let endedWatch: JSON

    var watching: Bool { startedAt != .null }

    init?(_ thread: JSON, item: ReviewItem) {
        guard item.kind == .pullRequest, let id = thread["id"].string, let project = thread["projectId"].string,
              thread["deletedAt"] == .null, thread["lineage"]["sideChat"] != true,
              let link = thread["pullRequests"].array?.first(where: {
                  $0["source"] != "stack-dismissed" && $0["number"] == item.reference["number"] &&
                  $0["host"].string?.lowercased() == item.reference["host"].string?.lowercased() &&
                  $0["repository"].string?.lowercased() == item.reference["repository"].string?.lowercased()
              }) else { return nil }
        if link["watch"] == .null {
            guard thread["archivedAt"] == .null, thread["settledAt"] == .null, thread["settledOverride"] != "settled",
                  thread["lineage"]["relationshipToParent"] != "subagent",
                  link["snapshot"] == .null || link["snapshot"]["state"] == "open" else { return nil }
        }
        threadID = id
        projectID = project
        key = ["host": link["host"], "repository": link["repository"], "number": link["number"]]
        linkedAt = link["linkedAt"]
        startedAt = link["watch"]["startedAt"]
        endedWatch = link["endedWatch"]["startedAt"]
    }

    var command: JSON {
        var input = key
        input["type"] = "thread.pull-request.watch"
        input["threadId"] = .string(threadID)
        input["commandId"] = .string(UUID().uuidString)
        input["watching"] = .bool(!watching)
        // A late tap must not undo a Stop or cancel a replacement watch on another device.
        if watching { input["expectedActiveWatch"] = startedAt }
        else { input["expectedEndedWatch"] = endedWatch }
        return input
    }
}

extension ReviewItem {
    func draftCheckout(branch: String?, permissions: Set<String>) -> JSON? {
        guard kind == .pullRequest, let branch, !branch.isEmpty, let url,
              permissions.contains("orchestration:operate"), permissions.contains("source-control:write") else { return nil }
        return ["type": "pull_request", "reference": .string(url.absoluteString), "branch": .string(branch)]
    }

    // Issue links belong to the tracker even when several projects read the same issue.
    private var linkKey: JSON {
        switch kind {
        case .issue:
            ["tracker": reference["tracker"], "host": reference["host"], "scope": reference["scope"], "key": reference["key"]]
        case .pullRequest:
            ["host": reference["host"], "repository": reference["repository"], "number": reference["number"]]
        }
    }

    var linkedThreadsInput: JSON { kind == .issue ? linkKey : reference }

    func matches(_ other: ReviewItem?) -> Bool {
        guard let other, kind == other.kind else { return false }
        if kind == .pullRequest, let url, url == other.url { return true }
        return linkKey == other.linkKey
    }

    func linkAfterSend(threadID: String, text: String) -> JSON? {
        guard let url, text.split(whereSeparator: \.isWhitespace).contains(Substring(url.absoluteString)) else { return nil }
        return linkCommand(threadID: threadID, link: true)
    }

    func linkCommand(threadID: String, link: Bool) -> JSON? {
        let type = kind == .issue ? "thread.issue." : "thread.pull-request."
        var input = linkKey
        input["type"] = .string(type + (link ? "link" : "unlink"))
        input["threadId"] = .string(threadID)
        input["commandId"] = .string(UUID().uuidString)
        if link {
            guard let url else { return nil }
            input["url"] = .string(url.absoluteString)
            input["source"] = "manual"
            if kind == .issue {
                input["projectId"] = reference["projectId"]
                input["displayKey"] = .string(key)
                input["title"] = .string(title)
            }
        }
        return input
    }

    static func linked(in thread: JSON, projectID: String) -> [Self] {
        let pulls = thread["pullRequests"].array ?? [thread["linkedPullRequest"]]
        let requests = pulls.compactMap { entry -> Self? in
            guard entry["source"] != "stack-dismissed", let url = webURL(entry["url"]), let host = url.host else { return nil }
            var row = entry
            if row["projectId"] == .null { row["projectId"] = .string(projectID) }
            if row["host"] == .null { row["host"] = .string(host + (url.port.map { ":\($0)" } ?? "")) }
            if url.path.contains("/-/merge_requests/") { row["provider"] = "gitlab" }
            row["title"] = entry["snapshot"]["title"].string.map(JSON.string) ?? entry["repository"]
            return Self(row, kind: .pullRequest)
        }
        return requests + (thread["issues"].array ?? []).compactMap { Self($0, kind: .issue) }
    }
}
