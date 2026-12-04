import Foundation

struct ReplyFork: Sendable {
    let threadID: String
    let runID: String

    init?(_ item: TimelineItem, detail: ThreadDetail) {
        guard !detail.isCached, item.kind == .assistant, item.raw["type"] == "assistant_message",
              item.status == "completed", !item.isStreaming,
              let source = item.raw["threadId"].string, let run = item.runId,
              detail.items.contains(item) else { return nil }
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
