import Foundation

struct RewindTarget: Equatable, Sendable {
    let threadID: String
    let scopeID: String
    let checkpointID: String
    let worktree: String?
    let status: String
    private let ordinal: Int
    private let lastRunID: String
    private let previousRequest: String?

    init?(_ item: TimelineItem, detail: ThreadDetail, catalog: ProviderCatalog?) {
        let thread = detail.thread
        let provider = thread.modelSelection?["instanceId"].string
        guard !detail.isCached, !thread.isRunning, thread.archivedAt == nil, detail.queuedRuns.isEmpty,
              detail.supportsRollback != false,
              catalog?.providers.first(where: { $0.id == provider })?.supportsRollback != false,
              item.kind == .user, item.raw["threadId"].string == thread.id,
              item.raw["inputIntent"] == "turn_start" || item.raw["inputIntent"] == "queued_turn",
              let runID = item.runId, detail.rewindRuns[runID]?["status"] != "rolled_back",
              let visible = detail.items.first(where: { $0.id == item.id }),
              visible.runId == runID, visible.text == item.text, visible.attachments == item.attachments
        else { return nil }

        // A gap can hide the actual predecessor even if its seam row has disappeared.
        var rangeStart: Int?
        if !detail.historyGaps.isEmpty {
            guard let position = visible.raw["ordinal"].int else { return nil }
            rangeStart = detail.historyGaps.lazy.filter { position > $0.afterOrdinal }.map(\.ordinal).max()
            if let rangeStart, position < rangeStart { return nil }
        }

        // Run ordinals keep increasing after a rewind. Use only the current stretch of loaded history.
        var seen = Set<String>()
        var preceding: String?
        for row in detail.items where row.raw["threadId"].string == thread.id {
            if let rangeStart, (row.raw["ordinal"].int ?? .min) < rangeStart { continue }
            guard row.kind == .user || row.kind == .assistant || row.raw["type"] == "notification",
                  let id = row.runId, seen.insert(id).inserted else { continue }
            if id == runID { break }
            preceding = id
        }
        guard preceding != nil || (!detail.hasMoreHistory && rangeStart == nil) else { return nil }
        let repositories = Self.repositoryScopes(detail)
        guard let checkpoint = detail.checkpoints.last(where: { point in
            guard point["threadId"].string == thread.id, let scope = point["scopeId"].string,
                  !repositories.contains(scope), point["status"] != "stale" else { return false }
            if let preceding {
                return point["runId"].string == preceding && point["appRunOrdinal"].int != nil
            }
            return point["appRunOrdinal"] == .null && point["ordinalWithinScope"] == 0
        }), let scope = checkpoint["scopeId"].string, let id = checkpoint["id"].string,
              let status = checkpoint["status"].string, ["ready", "missing", "error"].contains(status)
        else { return nil }
        let ordinal = checkpoint["appRunOrdinal"].int ?? 0
        // A paged message can outlive its run record. The server marks the suffix in ordinal order.
        let current = detail.rewindRuns[runID]?["ordinal"].int
        if let current, current <= ordinal { return nil }
        var lastOrdinal = ordinal
        var lastID: String?
        for run in detail.rewindRuns.values {
            guard let index = run["ordinal"].int, index > ordinal,
                  ["completed", "interrupted", "failed", "cancelled"].contains(run["status"].string ?? "") else { continue }
            if let current, index < current, run["status"] != "cancelled" || run["startedAt"] != .null { return nil }
            if index > lastOrdinal {
                lastOrdinal = index
                lastID = run["id"].string
            }
        }
        guard let lastRunID = lastID else { return nil }
        self.threadID = thread.id
        self.scopeID = scope
        self.checkpointID = id
        self.ordinal = ordinal
        self.status = status
        self.worktree = thread.worktreePath
        self.lastRunID = lastRunID
        self.previousRequest = thread.raw["rollbackRequestId"].string
    }

    private static func repositoryScopes(_ detail: ThreadDetail) -> Set<String> {
        Set(detail.checkpointScopes.compactMap { $0["repositoryPath"].string == nil ? nil : $0["id"].string })
    }

    // Tracked repositories have sparse snapshots. A later baseline is safe only if every intervening
    // change was captured. Keep this in sync with repositoryRewindCheckpoint in orchestrationV2.ts.
    func hasRepositorySnapshot(in detail: ThreadDetail) -> Bool {
        guard status == "missing", worktree != nil else { return false }
        let repositories = Self.repositoryScopes(detail)
        let points = detail.checkpoints.filter {
            $0["threadId"].string == threadID && repositories.contains($0["scopeId"].string ?? "") &&
                ($0["ordinalWithinScope"].int ?? -1) >= ordinal
        }
        return Dictionary(grouping: points, by: { $0["scopeId"] }).values.contains { group in
            guard let first = group.filter({ $0["status"] == "ready" }).min(by: {
                ($0["ordinalWithinScope"].int ?? 0) < ($1["ordinalWithinScope"].int ?? 0)
            }), let end = first["ordinalWithinScope"].int,
                  end == ordinal || first["runId"] == .null else { return false }
            return !group.contains { point in
                let index = point["ordinalWithinScope"].int ?? 0
                return index > ordinal && index < end && point["runId"] != .null &&
                    (point["status"] == "missing" || point["status"] == "error")
            }
        }
    }

    // Dispatch acknowledges the request before the provider rolls back. The last run confirms commit.
    func completion(in detail: ThreadDetail, requestID: String) throws -> [String]? {
        let thread = detail.thread.raw
        guard detail.thread.id == threadID, !detail.isCached else { return nil }
        let failure = thread["rollbackFailure"]
        if failure["requestId"].string == requestID {
            throw RPCError(failure["message"].string ?? String(localized: "The server could not rewind this chat."))
        }
        guard thread["rollbackRequestId"].string == requestID,
              detail.rewindRuns[lastRunID]?["status"] == "rolled_back" else { return nil }
        let skipped = thread["rollbackUnrestored"]
        guard skipped["requestId"].string == requestID else { return [] }
        return skipped["repositories"].array?.compactMap(\.string) ?? []
    }
}
