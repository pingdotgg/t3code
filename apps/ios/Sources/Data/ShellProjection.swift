import Foundation

final class ShellProjection {
    var synchronizedSocketID: Int?
    private(set) var sequence: Int
    private var searchRevision: Int
    private(set) var projects: [Project]
    private(set) var threads: [String: ThreadSummary] = [:]
    private(set) var olderBefore: JSON?
    let searchBefore: String?
    private var changedAt: [String: Int] = [:]

    var snapshot: ShellSnapshot {
        ShellSnapshot(synchronizedSocketID: synchronizedSocketID, sequence: sequence, searchRevision: searchRevision,
                      projects: projects, threads: Array(threads.values), hasOlderSettled: olderBefore != nil)
    }

    init(snapshot: JSON) throws {
        guard let sequence = snapshot["snapshotSequence"].int,
              let projects = snapshot["projects"].array,
              let active = snapshot["threads"].array else { throw WorkspaceReadError.invalidSnapshot }
        self.sequence = sequence
        searchRevision = sequence
        self.projects = projects.compactMap(Project.init(wire:))
        let older = snapshot["olderSettled"]
        searchBefore = older["before"].string
        if let searchBefore, (older["counts"].array ?? []).contains(where: { ($0["count"].int ?? 0) > 0 }) {
            olderBefore = ["settledAt": .string(searchBefore)]
        }
        for row in active + (snapshot["archivedThreads"].array ?? []) {
            if let thread = ThreadSummary(wire: row) { threads[thread.id] = thread }
        }
    }

    @discardableResult
    func apply(_ item: JSON) -> Bool {
        // Enrichment snapshots contain old shell rows. Only the repository identities are new.
        if item["resolvedRepositoryIdentityRoots"] != .null {
            let roots = Set((item["resolvedRepositoryIdentityRoots"].array ?? []).compactMap(\.string))
            let rows = item["snapshot"]["projects"].array ?? []
            for row in rows {
                guard let i = projects.firstIndex(where: { $0.id == row["id"].string }),
                      projects[i].workspaceRoot == row["workspaceRoot"].string,
                      roots.contains(projects[i].workspaceRoot) else { continue }
                projects[i].raw["repositoryIdentity"] = row["repositoryIdentity"]
            }
            return true
        }
        guard let next = item["sequence"].int, next > sequence else { return false }
        sequence = next
        switch item["kind"].string {
        case "project.updated":
            guard let project = Project(wire: item["project"]) else { return false }
            if let i = projects.firstIndex(where: { $0.id == project.id }) { projects[i] = project }
            else { projects.append(project) }
        case "project.removed":
            projects.removeAll { $0.id == item["projectId"].string }
        case "thread.updated":
            guard let thread = ThreadSummary(wire: item["thread"]), (changedAt[thread.id] ?? -1) < next else { return false }
            changedAt[thread.id] = next
            threads[thread.id] = thread
        case "thread.removed":
            guard let id = item["threadId"].string, (changedAt[id] ?? -1) < next else { return false }
            changedAt[id] = next
            threads[id] = nil
            // A result outside the shell window can outlive a deletion on another client.
            searchRevision = next
        default:
            return false
        }
        return true
    }

    // HTTP/RPC reads and the stream can cross in flight. A page only owns the IDs it contains.
    func addPage(_ result: JSON, archive: Bool) throws {
        guard let rows = result["threads"].array, let readAt = result["snapshotSequence"].int else {
            throw WorkspaceReadError.invalidPage
        }
        if archive {
            let received = Set(rows.compactMap { $0["id"].string })
            for thread in threads.values where thread.archivedAt != nil && !received.contains(thread.id) {
                if (changedAt[thread.id] ?? -1) <= readAt {
                    threads[thread.id] = nil
                    changedAt[thread.id] = readAt
                }
            }
        } else if rows.count == Self.pageSize, let last = rows.last,
                  let date = last["settledAt"].workspaceDate {
            let format = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
            olderBefore = ["settledAt": .string(format.format(date)), "threadId": last["id"]]
        } else {
            olderBefore = nil
        }
        for row in rows {
            guard let thread = ThreadSummary(wire: row), (changedAt[thread.id] ?? -1) <= readAt else { continue }
            changedAt[thread.id] = readAt
            threads[thread.id] = thread
        }
    }

    // A page can include a newer version of this row than the stream has delivered.
    func versionedThread(_ id: String) -> (thread: ThreadSummary, sequence: Int)? {
        guard let thread = threads[id] else { return nil }
        return (thread, max(sequence, changedAt[id] ?? 0))
    }

    static let pageSize = 50

    func matches(_ result: JSON) -> [ThreadSummary] {
        let readAt = result["snapshotSequence"].int ?? 0
        let extra = (result["threads"].array ?? []).compactMap(ThreadSummary.init(wire:)).filter {
            (changedAt[$0.id] ?? -1) <= readAt
        }
        var byID: [String: ThreadSummary] = [:]
        for row in extra { byID[row.id] = row }
        var seen = Set<String>()
        var matches: [ThreadSummary] = []
        for match in result["matches"].array ?? [] {
            guard let id = match["threadId"].string, var row = threads[id] ?? byID[id],
                  seen.insert(id).inserted else { continue }
            row.searchMessageID = match["messageId"].string
            row.searchSnippet = match["snippet"].string
            row.searchByUser = match["source"] == "user"
            row.preview = row.searchSnippet
            matches.append(row)
        }
        for row in extra where seen.insert(row.id).inserted { matches.append(threads[row.id] ?? row) }
        return matches
    }
}
