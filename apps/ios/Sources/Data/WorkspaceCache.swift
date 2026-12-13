import CryptoKit
import Foundation

// Saved previews never enter the live reducers or carry a subscription cursor.
actor WorkspaceCache {
    static let shared = WorkspaceCache(root: URL.cachesDirectory.appendingPathComponent("workspace-v1"))

    struct Owner: Sendable {
        let directory: String
        let opened = ContinuousClock.now

        init(_ environmentID: String) {
            directory = digest(environmentID)
        }
    }

    enum Record: Sendable {
        case shell(ShellSnapshot)
        case thread(ThreadDetail, catalog: ProviderCatalog? = nil)
    }

    private let root: URL
    private let files = FileManager.default
    private var purged: [String: ContinuousClock.Instant] = [:]
    private var searchesCleared: ContinuousClock.Instant?
    private var pending: [URL: Record] = [:]
    private var timers: [URL: Task<Void, Never>] = [:]
    private static let byteLimit = 512 * 1024

    init(root: URL) {
        self.root = root
    }

    private func directory(_ owner: Owner) -> URL? {
        if let cutoff = purged[owner.directory], owner.opened <= cutoff { return nil }
        return root.appendingPathComponent(owner.directory, isDirectory: true)
    }

    func purge(_ environmentID: String) throws {
        purged[digest(environmentID)] = .now
        try clearPreviews(environmentID: environmentID)
        // A search can include multiple machines. Forget the shared history on sign-out or removal.
        try clearRecentSearches()
    }

    private var searchHistory: URL { root.appending(path: "searches/recent") }

    func recentSearches() -> [String] {
        read(searchHistory) ?? []
    }

    func rememberSearch(_ query: String, at time: ContinuousClock.Instant) {
        guard !query.isEmpty, searchesCleared.map({ time > $0 }) ?? true else { return }
        var recent = recentSearches()
        guard recent.first != query else { return }
        recent.removeAll { $0 == query }
        recent.insert(query, at: 0)
        do {
            try files.createDirectory(at: searchHistory.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(Array(recent.prefix(10))).write(to: searchHistory, options: [.atomic, .completeFileProtection])
        } catch {
            // Like previews, history is optional when iOS locks or evicts the cache.
        }
    }

    func clearRecentSearches() throws {
        searchesCleared = .now
        do { try files.removeItem(at: searchHistory) }
        catch CocoaError.fileNoSuchFile {}
    }

    func previewUsage() throws -> [String: Int64] {
        try LocalPreviewStorage.bytes(in: root)
    }

    func clearPreviews(environmentID: String?) throws {
        if environmentID == nil { searchesCleared = .now }
        let folder = environmentID.map { root.appendingPathComponent(digest($0), isDirectory: true) } ?? root
        for path in timers.keys where environmentID == nil || path.deletingLastPathComponent().path == folder.path {
            cancel(path)
        }
        do { try files.removeItem(at: folder) }
        catch CocoaError.fileNoSuchFile {}
    }

    func removeThread(_ id: String, owner: Owner) {
        guard let folder = directory(owner) else { return }
        let path = folder.appendingPathComponent(digest(id))
        cancel(path)
        try? files.removeItem(at: path)
        let sidebar = folder.appendingPathComponent("shell")
        if case .shell(var shell) = pending[sidebar] {
            shell.threads.removeAll { $0.id == id }
            pending[sidebar] = .shell(shell)
        }
        guard var saved: SavedShell = read(sidebar), saved.threads.contains(where: { $0.id == id }) else { return }
        saved.threads.removeAll { $0.id == id }
        do {
            try JSONEncoder().encode(saved).write(to: sidebar, options: [.atomic, .completeFileProtection])
        } catch {
            try? files.removeItem(at: sidebar)
        }
    }

    private func cancel(_ path: URL) {
        timers.removeValue(forKey: path)?.cancel()
        pending[path] = nil
    }

    func flushPending(_ owner: Owner) {
        guard let folder = directory(owner) else { return }
        for path in pending.keys where path.deletingLastPathComponent().path == folder.path {
            timers[path]?.cancel()
            flush(path)
        }
    }

    func shell(_ owner: Owner) -> ShellSnapshot? {
        guard let folder = directory(owner),
              let saved: SavedShell = read(folder.appendingPathComponent("shell")) else { return nil }
        var threads = saved.threads.map(\.value)
        let listed = Set(threads.map(\.id))
        let projects = Set(saved.projects.map(\.id))
        var available = Set<String>()
        // A recently opened thread can be older than the sidebar window.
        for name in (try? files.contentsOfDirectory(atPath: folder.path)) ?? [] where name != "shell" {
            guard let header: SavedThread.Header = read(folder.appendingPathComponent(name)),
                  digest(header.thread.id) == name, header.thread.archived == nil,
                  projects.contains(header.thread.project) else { continue }
            if !listed.contains(header.thread.id) { threads.append(header.thread.value) }
            available.insert(header.thread.id)
        }
        return ShellSnapshot(projects: saved.projects.map(\.value), threads: threads,
                             isCached: true, cachedThreadIDs: available)
    }

    func thread(_ id: String, owner: Owner) -> ThreadDetail? {
        guard let path = directory(owner)?.appendingPathComponent(digest(id)),
              let saved: SavedThread = read(path), saved.thread.id == id else { return nil }
        var thread = saved.thread.value
        // The sidebar preview omits modes. The composer compares them before it queues a reply.
        if let choice = saved.offlineModel?.choice {
            thread.runtimeMode = choice.runtimeMode
            thread.interactionMode = choice.interactionMode
        }
        return ThreadDetail(thread: thread, items: saved.messages.map(\.value),
                            supportsSteer: false, isCached: true, offlineModel: saved.offlineModel)
    }

    private func read<T: Decodable>(_ path: URL) -> T? {
        guard let size = try? path.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= Self.byteLimit,
              let bytes = try? Data(contentsOf: path) else { return nil }
        return try? JSONDecoder().decode(T.self, from: bytes)
    }

    // Save the first snapshot immediately. During a stream, only encode the latest value every
    // five seconds. A purge cancels these writes and rejects future submissions from old owners.
    func save(_ record: Record, owner: Owner) {
        guard let folder = directory(owner) else { return }
        let name: String
        switch record {
        case .shell: name = "shell"
        case .thread(let detail, _): name = digest(detail.thread.id)
        }
        let path = folder.appendingPathComponent(name)
        pending[path] = record
        if timers[path] == nil { flush(path) }
    }

    private func flush(_ path: URL) {
        timers[path] = nil
        guard let record = pending.removeValue(forKey: path) else { return }
        timers[path] = Task {
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            if !Task.isCancelled { flush(path) }
        }
        do {
            let folder = path.deletingLastPathComponent()
            let bytes: Data
            switch record {
            case .shell(let shell): bytes = try SavedShell(shell).encoded(limit: Self.byteLimit)
            case .thread(let thread, let catalog): bytes = try JSONEncoder().encode(SavedThread(thread, catalog: catalog))
            }
            guard bytes.count <= Self.byteLimit else { try? files.removeItem(at: path); return }
            try files.createDirectory(at: folder, withIntermediateDirectories: true)
            try bytes.write(to: path, options: [.atomic, .completeFileProtection])
            if case .thread = record {
                let dates = [URLResourceKey.contentModificationDateKey]
                let entries = try files.contentsOfDirectory(at: folder, includingPropertiesForKeys: dates)
                    .filter { $0.lastPathComponent != "shell" && $0.lastPathComponent != path.lastPathComponent }
                    .map { ($0, try $0.resourceValues(forKeys: Set(dates)).contentModificationDate ?? .distantPast) }
                    .sorted { $0.1 > $1.1 }
                for (old, _) in entries.dropFirst(3) {
                    cancel(folder.appendingPathComponent(old.lastPathComponent))
                    try files.removeItem(at: old)
                }
            }
        } catch {
            // iOS can lock or evict this directory. Live reads remain independent of disk access.
        }
    }
}

private func digest(_ id: String) -> String {
    Data(SHA256.hash(data: Data(id.utf8))).base64EncodedString().replacingOccurrences(of: "/", with: "_")
}

private struct SavedShell: Codable {
    struct Folder: Codable {
        let id: String
        let title: String
        let root: String
        let pinnedAt: JSON?
        let archivedAt: JSON?
        let isScratch: Bool?

        var value: Project {
            var raw: JSON = [:]
            if let pinnedAt { raw["pinnedAt"] = pinnedAt }
            if let archivedAt { raw["archivedAt"] = archivedAt }
            if isScratch == true { raw["isScratch"] = true }
            return Project(id: id, title: title, workspaceRoot: root, raw: raw)
        }
    }

    let projects: [Folder]
    var threads: [SavedSummary]

    init(_ shell: ShellSnapshot) {
        projects = shell.projects.prefix(256).map {
            Folder(id: $0.id, title: preview($0.title, limit: 256), root: preview($0.workspaceRoot, limit: 2048),
                   pinnedAt: $0.raw["pinnedAt"].workspaceDate == nil ? nil : $0.raw["pinnedAt"],
                   archivedAt: $0.raw["archivedAt"].workspaceDate == nil ? nil : $0.raw["archivedAt"],
                   isScratch: $0.raw["isScratch"].bool)
        }
        let ids = Set(projects.map(\.id))
        threads = shell.threads.filter { row in
            let lineage = row.raw["lineage"]
            return ids.contains(row.projectId) && row.archivedAt == nil && lineage["relationshipToParent"] != "subagent" &&
                lineage["sideChat"] != true && lineage["workflowStep"] != true
        }
            .sorted {
                if $0.isPinned != $1.isPinned { return $0.isPinned }
                return ($0.updatedAt ?? .distantPast) > ($1.updatedAt ?? .distantPast)
            }
            .prefix(500).map(SavedSummary.init)
    }

    func encoded(limit: Int) throws -> Data {
        var saved = self
        let encoder = JSONEncoder()
        var bytes = try encoder.encode(saved)
        // A few long paths or tags should only shorten the offline window.
        while bytes.count > limit && !saved.threads.isEmpty {
            let count = saved.threads.count
            let keep = count * limit / bytes.count
            saved.threads.removeLast(count - keep)
            bytes = try encoder.encode(saved)
        }
        return bytes
    }
}

private struct SavedSummary: Codable {
    let id: String
    let project: String
    let title: String
    let branch: String?
    let worktree: String?
    let updated: Date?
    let archived: Date?
    let pinned: Bool
    let settled: Bool
    let tags: [String]?
    let lineage: JSON?
    let delegatedFrom: JSON?
    let ordering: [String: JSON]?
    let unread: Bool?
    let attention: Bool?
    let failed: Bool?

    init(_ row: ThreadSummary) {
        id = row.id
        project = row.projectId
        title = preview(row.title, limit: 256)
        branch = row.branch.map { preview($0, limit: 256) }
        worktree = row.worktreePath.map { preview($0, limit: 2048) }
        updated = row.updatedAt
        archived = row.archivedAt
        pinned = row.isPinned
        settled = row.isSettled
        unread = row.isUnread ? true : nil
        attention = row.needsAttention ? true : nil
        failed = row.status == "failed" ? true : nil

        var fields: [String: JSON] = [:]
        for name in ["createdAt", "unsettledAt", "pinnedAt", "latestUserMessageAt",
                     "latestRunRequestedAt", "latestRunStartedAt", "latestRunCompletedAt", "snoozedAt"] {
            let value = row.raw[name]
            if value.workspaceDate != nil { fields[name] = value }
        }
        for (name, date) in [("settledAt", row.settledAt), ("snoozedUntil", row.snoozedUntil),
                             ("lastVisitedAt", row.lastVisitedAt)] {
            if let date {
                fields[name] = row.raw[name].workspaceDate == date ? row.raw[name] : .number(date.timeIntervalSince1970 * 1_000)
            }
        }
        for name in ["pinOrderKey", "activeOrderKey"] {
            if let key = row.raw[name].string, preview(key, limit: 2048) == key { fields[name] = .string(key) }
        }
        if settled { fields["settledOverride"] = "settled" }
        else if row.raw["settledOverride"] == "active" { fields["settledOverride"] = "active" }
        if let count = row.raw["pendingGuestMessageCount"].int, count > 0 {
            fields["pendingGuestMessageCount"] = .number(Double(count))
        }
        // Snoozing a question only lasts until another question arrives. Never cache the request.
        let request = row.raw["pendingRuntimeRequest"]
        if request["kind"] == "user_input" {
            var question: JSON = ["kind": "user_input"]
            if request["createdAt"].workspaceDate != nil { question["createdAt"] = request["createdAt"] }
            fields["pendingRuntimeRequest"] = question
        }
        ordering = fields.isEmpty ? nil : fields

        // Unknown tags (including older cache files) must stay distinct from a known empty list.
        // A redacted tag would silently defeat an exact-match visibility filter.
        let names = (row.raw["tags"].array ?? []).compactMap(\.string)
        tags = names.allSatisfy { preview($0, limit: 256) == $0 } ? names : nil
        let source = row.raw["lineage"]
        var family: JSON = [:]
        if let parent = row.parentThreadId ?? source["parentThreadId"].string { family["parentThreadId"] = .string(parent) }
        if let relation = source["relationshipToParent"].string { family["relationshipToParent"] = .string(relation) }
        if let root = source["rootThreadId"].string { family["rootThreadId"] = .string(root) }
        if source["sideChat"] == true { family["sideChat"] = true }
        if source["workflowStep"] == true { family["workflowStep"] = true }
        lineage = family.object?.isEmpty == true ? nil : family
        let origin = row.raw["delegatedFrom"]
        if origin.object != nil {
            var parent: JSON = [:]
            if let id = origin["environmentId"].string { parent["environmentId"] = .string(id) }
            if let id = origin["threadId"].string { parent["threadId"] = .string(id) }
            if let title = origin["title"].string { parent["title"] = .string(preview(title, limit: 256)) }
            delegatedFrom = parent
        } else {
            delegatedFrom = nil
        }
    }

    var value: ThreadSummary {
        var raw = JSON.object(ordering ?? [:])
        if let tags { raw["tags"] = .array(tags.map(JSON.string)) }
        if let lineage { raw["lineage"] = lineage }
        if let delegatedFrom { raw["delegatedFrom"] = delegatedFrom }
        return ThreadSummary(id: id, projectId: project, title: title, status: failed == true ? "failed" : "idle",
                             branch: branch, worktreePath: worktree,
                             parentThreadId: lineage?["parentThreadId"].string, updatedAt: updated,
                             archivedAt: archived, settledAt: raw["settledAt"].workspaceDate,
                             lastVisitedAt: raw["lastVisitedAt"].workspaceDate, snoozedUntil: raw["snoozedUntil"].workspaceDate,
                             isUnread: unread == true, needsAttention: attention == true,
                             isPinned: pinned, isSettled: settled, raw: raw)
    }
}

// A cold preview can queue a reply, but only the live thread can supply its provider options.
struct OfflineModel: Codable, Equatable, Sendable {
    let choice: ChatSelection
    let fingerprint: Data
    let displayName: String?

    init?(_ detail: ThreadDetail, catalog: ProviderCatalog? = nil) {
        let row = detail.thread
        guard !detail.isCached, !row.needsAttention, detail.pendingRequests.isEmpty, !row.isProviderAgent,
              !["departing", "departed"].contains(row.raw["handoff"]["state"].string ?? ""),
              let raw = row.modelSelection, raw.object != nil,
              var selection = ProviderCatalog().selection(modelSelection: raw, runtimeMode: row.runtimeMode,
                                                          interactionMode: row.interactionMode),
              preview(selection.instanceId, limit: 256) == selection.instanceId,
              preview(selection.model, limit: 256) == selection.model,
              ["approval-required", "auto-accept-edits", "auto", "full-access"].contains(selection.runtimeMode),
              let digest = Self.digest(selection) else { return nil }
        fingerprint = digest
        selection.options.removeAll()
        choice = selection
        let provider = catalog?.forProject(row.projectId).providers.first { $0.id == selection.instanceId }
        let name = provider?.models.first { $0.id == selection.model }?.name
        displayName = name.flatMap { !$0.isEmpty && preview($0, limit: 256) == $0 ? $0 : nil }
    }

    static func digest(_ choice: ChatSelection) -> Data? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        guard let data = try? encoder.encode(choice) else { return nil }
        return Data(SHA256.hash(data: data))
    }
}

private struct SavedThread: Codable {
    struct Header: Decodable { let thread: SavedSummary }

    struct Message: Codable {
        let id: String
        let user: Bool
        let text: String
        let date: Date?
        let senderLabel: String?
        let steer: TimelineItem.Steer?

        var value: TimelineItem {
            // The intent is durable. Only a live snapshot can say if the agent has read it.
            TimelineItem(id: id, kind: user ? .user : .assistant, text: text,
                         status: steer == nil ? "completed" : "cached", createdAt: date,
                         raw: steer.map { ["inputIntent": .string($0.rawValue)] } ?? [:],
                         sender: senderLabel.map(MessageSender.preview))
        }
    }

    let thread: SavedSummary
    let offlineModel: OfflineModel?
    let messages: [Message]

    init(_ detail: ThreadDetail, catalog: ProviderCatalog?) {
        thread = SavedSummary(detail.thread)
        offlineModel = OfflineModel(detail, catalog: catalog)
        var recent: [Message] = []
        var remaining = 192 * 1024
        // Disk previews have no gap controls. Only save the newest continuous window.
        let seam = detail.historyGaps.last
        var atSeam = false
        for item in detail.items.reversed() {
            if atSeam { break }
            if let seam {
                atSeam = item.id == seam.seamItemID
                if !atSeam, seam.ordinal != .max, let ordinal = item.raw["ordinal"].int, ordinal < seam.ordinal { break }
            }
            guard item.kind == .user || item.kind == .assistant else { continue }
            guard recent.count < 80, remaining > 0 else { break }
            guard !item.text.isEmpty, item.raw["type"] != "dynamic_tool" else { continue }
            let text = preview(item.text, limit: min(remaining, 64 * 1024))
            recent.append(Message(id: item.id, user: item.kind == .user, text: text, date: item.createdAt,
                                  senderLabel: item.sender.map { preview($0.header().title, limit: 256) }, steer: item.steer))
            remaining -= text.utf8.count
        }
        messages = recent.reversed()
    }
}

// Never persist asset links, pairing links, or explicit credentials embedded in displayed prose.
private let links = try! NSRegularExpression(pattern: #"(?i)(?:\b[a-z][a-z0-9+.-]*://|/api/assets/)[^\s<>]*"#)
private let credentials = try! NSRegularExpression(
    pattern: #"(?i)-----BEGIN [^\n]*PRIVATE KEY|\b(?:bearer\s+|dpop\s+|(?:password|secret|api[_ -]?key|[a-z_]*token)\s*[\"']?\s*[:=]|eyJ[\w-]+\.[\w-]+\.)"#
)

private func preview(_ source: String, limit: Int) -> String {
    let clipped = source.utf8.count > limit ? String(decoding: source.utf8.prefix(limit), as: UTF8.self) + "…" : source
    let withoutLinks = links.stringByReplacingMatches(in: clipped, range: NSRange(clipped.startIndex..., in: clipped), withTemplate: "[link]")
    if credentials.firstMatch(in: withoutLinks, range: NSRange(withoutLinks.startIndex..., in: withoutLinks)) != nil {
        return String(localized: "Not saved offline")
    }
    return withoutLinks
}
