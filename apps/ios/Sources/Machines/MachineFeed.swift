import Foundation

// The scene owns each connection and its shell. The sidebar only owns its search and presentation.
@MainActor final class MachineFeed {
    private(set) weak var workspace: WorkspaceController?
    let name: String
    let suffix: String?
    private let changed: () -> Void
    private var search: Task<Void, Never>?
    private var page: Task<Void, Never>?
    private var pageFailed = false
    private var render: Task<Void, Never>?
    private var wake: Task<Void, Never>?
    private var renderAgain = false
    private var resumeSearch = false
    private var paused = true
    private var searchFailure: String?
    private var searchProjects: Set<String>?
    private var searchRevision: Int?
    private var filter = SidebarFilter(grouping: .project)
    private var query: String { filter.query }
    private var online = false
    private var tags: SidebarTags
    private var matches: [ThreadSummary] = []
    // An unbuilt list must not briefly replace the inbox with an empty machine.
    private(set) var inbox: MachineInbox?
    var isRendering: Bool { render != nil }
    var loadingOlder: Bool { page != nil && !filter.archived }
    var changingFilter: Bool { inbox == nil && isRendering }

    init(workspace: WorkspaceController, identity: (name: String, suffix: String?), changed: @escaping () -> Void) {
        self.workspace = workspace
        self.name = identity.name
        self.suffix = identity.suffix
        self.changed = changed
        tags = workspace.sidebar.tagVisibility
        workspace.sidebar.onArchiveChange = { [weak self] ids in
            guard let self, query.utf16.count >= 2 else { return }
            if paused { resumeSearch = true; return }
            searchMessages(afterArchive: ids)
            refresh()
        }
    }

    deinit {
        page?.cancel()
        search?.cancel()
        render?.cancel()
        wake?.cancel()
    }

    static func canEdit(_ workspace: WorkspaceController) -> Bool {
        workspace.sessions?.machine(workspace.environment.id) === workspace &&
            workspace.connected && workspace.sidebar.canWrite && !workspace.showingCache
    }

    func thread(_ id: String) -> ThreadSummary? {
        guard let workspace, let inbox, inbox.entries.contains(where: { $0.id.thread == id }),
              let thread = workspace.sidebar.displayedShell.threads.first(where: { $0.id == id })
                ?? matches.first(where: { $0.id == id }), (thread.archivedAt != nil) == filter.archived else { return nil }
        return workspace.sidebar.visibleThreads([thread]).first
    }

    // Select all can include thousands of matches. Scan each source once, with the live shell winning.
    func threads(_ ids: Set<String>) -> [ThreadSummary] {
        guard let workspace, let inbox, ids.isSubset(of: inbox.entries.lazy.map(\.id.thread)) else { return [] }
        let shell = workspace.sidebar.displayedShell
        let projects = filter.projectIDs(in: shell.projects)
        var pending = ids
        var rows = shell.threads.filter { pending.remove($0.id) != nil }
        if !pending.isEmpty, !shell.isCached { rows += matches.filter { pending.remove($0.id) != nil } }
        let now = Date()
        guard pending.isEmpty, rows.allSatisfy({
            ($0.archivedAt != nil) == filter.archived && projects?.contains($0.projectId) != false &&
                filter.includes($0, state: $0.sidebarState(at: now))
        }) else { return [] }
        return workspace.sidebar.visibleThreads(rows)
    }

    var notice: String? {
        guard let workspace else { return nil }
        guard workspace.environment.permissions.contains("orchestration:read") else {
            return String(localized: "No permission to read threads")
        }
        if let status = workspace.sidebar.statusMessage { return status }
        if !online { return String(localized: "Loading threads…") }
        if pageFailed { return String(localized: "Could not load threads. Tap to retry.") }
        if filter.archived && page != nil { return String(localized: "Loading threads…") }
        if let searchFailure { return searchFailure }
        return search == nil ? nil : String(localized: "Searching messages…")
    }

    var canRetry: Bool {
        guard let workspace, workspace.environment.permissions.contains("orchestration:read") else { return false }
        return workspace.sidebar.statusMessage != nil || searchFailure != nil || pageFailed
    }

    func actOnNotice() {
        guard canRetry else { return }
        if pageFailed && online { loadPage() }
        else if searchFailure != nil { searchMessages() }
        else { workspace?.retry() }
    }

    func loadPage() {
        guard online, !paused, page == nil, filter.archived || inbox?.olderMachine != nil,
              let data = workspace?.data else { return }
        pageFailed = false
        page = Task { [weak self, archived = filter.archived] in
            do {
                if archived { try await data.loadArchive() }
                else { try await data.loadOlderSettled() }
            } catch {
                if !Task.isCancelled { self?.pageFailed = true }
            }
            guard !Task.isCancelled, let self else { return }
            page = nil
            if !paused { changed() }
        }
        changed()
    }

    func pause() {
        paused = true
        render?.cancel()
        render = nil
        wake?.cancel()
        if search != nil { resumeSearch = true }
        search?.cancel()
        search = nil
    }

    func update(_ filter: SidebarFilter, typing: Bool = false) {
        guard let workspace, workspace.environment.permissions.contains("orchestration:read") else { return }
        paused = false
        let tags = workspace.sidebar.tagVisibility
        let shell = workspace.sidebar.displayedShell
        let online = workspace.connected && workspace.receivedShell && !shell.isCached && tags.hidden != nil
        let visibilityChanged = tags.hidden != self.tags.hidden || tags.revealed != self.tags.revealed
        let archiveChanged = self.filter.archived != filter.archived
        let connectionChanged = self.online != online
        let queryChanged = query != filter.query
        let projects = filter.query.isEmpty ? nil : filter.projectIDs(in: shell.projects)
        let projectsChanged = projects != searchProjects
        let revisionChanged = !filter.query.isEmpty && searchRevision != shell.searchRevision
        if archiveChanged || connectionChanged {
            page?.cancel()
            page = nil
            pageFailed = false
        }
        if self.filter != filter || projectsChanged {
            self.filter = filter
            render?.cancel()
            render = nil
            inbox = nil
        }
        if queryChanged || projectsChanged || revisionChanged || archiveChanged || connectionChanged || visibilityChanged || resumeSearch {
            resumeSearch = false
            searchRevision = shell.searchRevision
            searchProjects = projects
            if visibilityChanged { inbox = nil }
            self.online = online
            self.tags = tags
            render?.cancel()
            render = nil
            searchMessages(typing: typing)
            if filter.archived && (archiveChanged || connectionChanged) { loadPage() }
        }
        refresh()
    }

    private func searchMessages(afterArchive ids: Set<String>? = nil, typing: Bool = false) {
        search?.cancel()
        search = nil
        if let ids { matches.removeAll { ids.contains($0.id) } }
        else { matches = [] }
        searchFailure = nil
        defer { changed() }
        guard online, !filter.archived, query.utf16.count >= 2, let data = workspace?.data else { return }
        search = Task { [weak self, query, searchProjects, name] in
            do {
                if typing { try await Task.sleep(for: .milliseconds(180)) }
                try Task.checkCancellation()
                let result = try await data.search(query, projectIDs: searchProjects, environmentLabel: name)
                guard !Task.isCancelled else { return }
                self?.matches = result
            } catch {
                guard !Task.isCancelled else { return }
                self?.searchFailure = String(localized: "Message search failed. Tap to retry.")
            }
            self?.search = nil
            self?.refresh()
        }
    }

    private func refresh() {
        guard let workspace, !workspace.sidebar.loadingPreviews else { return }
        // Finish a running sort even on busy servers. Coalesce intervening changes into one more pass.
        guard render == nil else { renderAgain = true; return }
        renderAgain = false
        wake?.cancel()
        let machine = workspace.environment
        let shell = workspace.sidebar.displayedShell
        let drafts = workspace.sidebar.drafts
        let scratchRoot = workspace.sidebar.scratchWorkspaceRoot
        render = Task { [weak self, name, tags, filter, matches] in
            let next = await MachineInbox.build(machine: machine, shell: shell, tags: tags, matches: matches,
                                                name: name, drafts: drafts, scratchRoot: scratchRoot, filter: filter)
            guard !Task.isCancelled, let self else { return }
            render = nil
            inbox = next
            if let date = next.nextWake {
                wake = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(max(0.01, date.timeIntervalSinceNow))) } catch { return }
                    self?.refresh()
                }
            }
            changed()
            if renderAgain { refresh() }
        }
    }
}
