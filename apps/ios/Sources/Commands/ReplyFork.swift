import Foundation

struct ReplyFork: Sendable {
    let threadID: String
    let runID: String

    init?(_ item: TimelineItem, detail: ThreadDetail, at index: Int? = nil) {
        guard !detail.isCached, item.kind == .assistant, item.raw["type"] == "assistant_message",
              item.status == "completed", !item.isStreaming,
              let source = item.raw["threadId"].string, let run = item.runId else { return nil }
        // Visible rows know their position. A menu action can outlive a history
        // insertion, so check membership again at activation.
        if let index {
            guard detail.items.indices.contains(index), detail.items[index] === item else { return nil }
        } else if !detail.items.contains(item) { return nil }
        if let provider = item.raw["providerThreadId"].string, detail.nonForkableProviderThreadIDs.contains(provider) {
            return nil
        }
        if let status = detail.rewindRuns[run]?["status"].string,
           !["completed", "waiting", "failed", "interrupted", "cancelled"].contains(status) {
            return nil
        }
        // An inherited reply still belongs to its original thread.
        threadID = source
        runID = run
    }

    static func unsupportedProviderThreads(_ threads: [JSON], sessions: [JSON]) -> Set<String> {
        // Old replies can outlive their session. Leave the server's portable fallback available.
        let unsupported = Set(sessions.compactMap { session -> String? in
            let capabilities = session["capabilities"]
            guard capabilities != .null, capabilities["context"]["supportsFullThreadHandoff"] != true else { return nil }
            let native = capabilities["threads"]["canForkThread"] == true &&
                capabilities["threads"]["canForkFromTurn"] == true &&
                capabilities["identity"]["nativeThreadIds"] == "strong"
            return native ? nil : session["id"].string
        })
        guard !unsupported.isEmpty else { return [] }
        return Set(threads.compactMap { thread in
            guard let session = thread["providerSessionId"].string, unsupported.contains(session) else { return nil }
            return thread["id"].string
        })
    }
}

struct ThreadMergeBack: Equatable, Sendable {
    let source: String
    let target: String
    let run: String

    init?(_ detail: ThreadDetail) {
        let thread = detail.thread
        guard !detail.isCached, thread.raw["lineage"]["relationshipToParent"] == "fork",
              let parent = thread.parentThreadId, parent != thread.id else { return nil }
        let fork = thread.raw["forkedFrom"]
        guard fork["type"] != "run" || fork["threadId"].string == parent else { return nil }
        // A waiting run has finished its provider turn. A newer active turn blocks
        // merging older history, but a queued or failed one does not.
        let latest = detail.rewindRuns.values.lazy.filter { run in
            switch run["status"].string {
            case "preparing", "starting", "running", "waiting", "completed": true
            default: false
            }
        }.max { ($0["ordinal"].int ?? -1) < ($1["ordinal"].int ?? -1) }
        guard let latest, latest["status"] == "waiting" || latest["status"] == "completed",
              let id = latest["id"].string else { return nil }
        source = thread.id
        target = parent
        run = id
    }

    var command: JSON {
        [
            "type": "thread.merge_back", "commandId": .string(UUID().uuidString),
            "createdBy": "user", "creationSource": "mobile",
            "sourceThreadId": .string(source), "targetThreadId": .string(target),
            "sourcePoint": ["type": "run", "runId": .string(run)]
        ]
    }
}
