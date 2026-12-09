import Foundation

// The scene owns each connection and its shell. The sidebar only owns its search and presentation.
@MainActor final class MachineFeed {
    private(set) weak var workspace: WorkspaceController?
    let name: String
    private let changed: () -> Void
    private var search: Task<Void, Never>?
    private var render: Task<Void, Never>?
    private var wake: Task<Void, Never>?
    private var renderAgain = false
    private var resumeSearch = false
    private var paused = true
    private var searchFailure: String?
    private var query = ""
    private var scope = SidebarFilter.Scope.all
    private var projectID: String?
    private var online = false
    private var tags: SidebarTags
    private var matches: [ThreadSummary] = []
    private(set) var inbox = MachineInbox()
    var isRendering: Bool { render != nil }
    private(set) var changingFilter = false

    init(workspace: WorkspaceController, name: String, changed: @escaping () -> Void) {
        self.workspace = workspace
        self.name = name
        self.changed = changed
        tags = workspace.sidebar.tagVisibility
        workspace.sidebar.onArchiveChange = { [weak self] ids in
            guard let self, query.count >= 2 else { return }
            if paused { resumeSearch = true; return }
            searchMessages(afterArchive: ids)
            refresh()
        }
    }

    deinit {
        search?.cancel()
        render?.cancel()
        wake?.cancel()
    }

    static func canEdit(_ workspace: WorkspaceController) -> Bool {
        workspace.sessions?.machine(workspace.environment.id) === workspace &&
            workspace.connected && workspace.sidebar.canWrite && !workspace.showingCache
    }

    func thread(_ id: String) -> ThreadSummary? {
        guard let workspace, inbox.entries.contains(where: { $0.id.thread == id }),
              let thread = workspace.sidebar.displayedShell.threads.first(where: { $0.id == id })
                ?? matches.first(where: { $0.id == id }), thread.archivedAt == nil else { return nil }
        return workspace.sidebar.visibleThreads([thread]).first
    }

    var notice: String? {
        guard let workspace else { return nil }
        guard workspace.environment.permissions.contains("orchestration:read") else {
            return String(localized: "No permission to read threads")
        }
        if let status = workspace.sidebar.statusMessage { return status }
        if !online { return String(localized: "Loading threads…") }
        if let searchFailure { return searchFailure }
        return search == nil ? nil : String(localized: "Searching messages…")
    }

    var canRetry: Bool {
        guard let workspace, workspace.environment.permissions.contains("orchestration:read") else { return false }
        return workspace.sidebar.statusMessage != nil || searchFailure != nil
    }

    func retry() {
        guard canRetry else { return }
        if searchFailure != nil { searchMessages() }
        else { workspace?.retry() }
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

    func update(query: String, scope: SidebarFilter.Scope, projectID: String?) {
        guard let workspace, workspace.environment.permissions.contains("orchestration:read") else { return }
        paused = false
        let tags = workspace.sidebar.tagVisibility
        let online = workspace.connected && workspace.receivedShell && !workspace.sidebar.displayedShell.isCached && tags.hidden != nil
        let visibilityChanged = tags.hidden != self.tags.hidden || tags.revealed != self.tags.revealed
        if self.scope != scope || self.projectID != projectID {
            self.scope = scope
            self.projectID = projectID
            changingFilter = true
            render?.cancel()
            render = nil
            inbox = MachineInbox()
        }
        if self.query != query || self.online != online || visibilityChanged || resumeSearch {
            resumeSearch = false
            if visibilityChanged || self.query != query { inbox = MachineInbox() }
            self.query = query
            self.online = online
            self.tags = tags
            render?.cancel()
            render = nil
            searchMessages()
        }
        refresh()
    }

    private func searchMessages(afterArchive ids: Set<String>? = nil) {
        search?.cancel()
        search = nil
        if let ids { matches.removeAll { ids.contains($0.id) } }
        else { matches = [] }
        searchFailure = nil
        defer { changed() }
        guard online, query.count >= 2, let data = workspace?.data else { return }
        search = Task { [weak self, query] in
            do {
                try await Task.sleep(for: .milliseconds(180))
                let result = try await data.search(query)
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
        guard let workspace else { return }
        // Finish a running sort even on busy servers. Coalesce intervening changes into one more pass.
        guard render == nil else { renderAgain = true; return }
        renderAgain = false
        wake?.cancel()
        let machine = workspace.environment
        let shell = workspace.sidebar.displayedShell
        let drafts = workspace.sidebar.drafts
        let scratchRoot = workspace.sidebar.scratchWorkspaceRoot
        render = Task { [weak self, name, tags, query, matches, scope, projectID] in
            let next = await MachineInbox.build(machine: machine, shell: shell, tags: tags, query: query, matches: matches,
                                                name: name, drafts: drafts, scratchRoot: scratchRoot,
                                                scope: scope, projectID: projectID)
            guard !Task.isCancelled, let self else { return }
            render = nil
            changingFilter = false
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
