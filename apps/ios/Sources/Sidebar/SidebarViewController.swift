import UIKit

final class SidebarViewController: UITableViewController, UISearchBarDelegate {
    var returnButton: UIBarButtonItem? { didSet { if isViewLoaded { updateButtons() } } }
    var allMachines: UIAction? { didSet { if isViewLoaded { updateButtons() } } }
    var workspace: WorkspaceData?
    var environmentID = "" {
        didSet {
            guard oldValue != environmentID else { return }
            filter = SidebarFilter.load(for: environmentID)
            tagVisibility = SidebarTags.load(for: environmentID)
            if isViewLoaded { updateButtons(); refresh() }
        }
    }
    private(set) var tagVisibility = SidebarTags(environmentID: "", hidden: nil)
    var hasTagSettings: Bool { tagVisibility.hidden != nil }
    var tagSettingsUnavailable = false {
        didSet {
            guard oldValue != tagSettingsUnavailable, isViewLoaded else { return }
            updateButtons()
            refresh()
        }
    }
    private var waitingForTags: Bool { !environmentID.isEmpty && !hasTagSettings && !tagSettingsUnavailable }
    var hiddenTags: Set<String> {
        get { tagVisibility.hidden ?? [] }
        set {
            guard tagVisibility.hidden != newValue else { return }
            tagVisibility.hidden = newValue
            tagVisibility.revealed = false
            tagVisibility.save()
            visibilityChanged()
        }
    }
    var workspaceButtons: [UIBarButtonItem] = [] { didSet { updateToolbar() } }
    var environmentName = "T3 Code" { didSet { updateTitle() } }
    var statusMessage: String? { didSet { if oldValue != statusMessage { refresh() } } }
    private(set) var canWrite = true {
        didSet {
            guard oldValue != canWrite, isViewLoaded else { return }
            source.canWrite = canWrite
            if !canWrite {
                endSelection()
                undo.clear()
            }
            var snapshot = source.snapshot()
            let projects = snapshot.itemIdentifiers.filter {
                if case .group(.project) = $0 { return true }
                return false
            }
            if !projects.isEmpty {
                snapshot.reconfigureItems(projects)
                source.apply(snapshot, animatingDifferences: false)
            }
            updateButtons()
            refresh()
        }
    }
    var onArchiveChange: ((Set<String>) -> Void)?
    var destinations: (() -> UIMenu?)?
    var onSelectThread: ((ThreadSummary) -> Void)?
    var onSelectMessage: ((ThreadSummary, String) -> Void)?
    var onTagVisibilityChange: (() -> Void)?
    var onNewThread: ((Project) -> Void)?
    var onNewScratch: (() -> Void)?
    var onSameCheckout: ((ThreadSummary) -> Void)?
    var onResumeDraft: ((Project, String?) -> Void)?
    var openDraftIDs: () -> Set<String>? = { nil }
    private var receivedCatalog = false
    private var waitingForCatalog: Bool { !environmentID.isEmpty && !receivedCatalog && !tagSettingsUnavailable }
    private var catalogScratchRoot: String?
    var scratchWorkspaceRoot: String? {
        get {
            if receivedCatalog { return catalogScratchRoot }
            guard let id = filter.scratchID else { return nil }
            return shell?.projects.first { $0.id == id }?.workspaceRoot
        }
        set {
            guard !receivedCatalog || catalogScratchRoot != newValue else { return }
            receivedCatalog = true
            catalogScratchRoot = newValue
            rememberScratch()
            if isViewLoaded { updateButtons(); refresh() }
        }
    }

    private func rememberScratch() {
        guard receivedCatalog, let shell, !shell.isCached else { return }
        let id = shell.projects.first { $0.isScratch(root: catalogScratchRoot) }?.id
        guard filter.scratchID != id else { return }
        filter.scratchID = id
        saveFilter()
    }

    var onNewProject: (() -> Void)?
    var onProjectSettings: ((Project) -> Void)?
    var onRename: ((ThreadSummary, String) -> Void)?
    var onTriage: (@MainActor (ThreadSummary, SidebarTriage) async throws -> Void)?
    var onReorder: (@MainActor (_ threadID: String, _ pinned: Bool, _ orderKey: String) async throws -> Void)?
    var onRetry: (() -> Void)?

    private let search = UISearchBar()
    private weak var owner: WorkspaceController?
    private var shell: ShellSnapshot?
    private var online = false
    private var previewTask: Task<Void, Never>?
    private var preview: ShellSnapshot?
    private var savedDrafts: [String: SidebarDraft] = [:]
    private var selectedDraft: SidebarDraft?
    private var selectedID: String?
    private var filter = SidebarFilter()
    private var matches: [ThreadSummary] = []
    private var searchStatus: String?
    private var pageError: String?
    private var renderTask: Task<Void, Never>?
    private var jumpTask: Task<Void, Never>?
    private var searchTask: Task<Void, Never>?
    private var pageTask: Task<Void, Never>?
    private var wake: Timer?
    private var list = SidebarList()
    private var visible = false
    private var deferredRefresh = false
    private var newerShell = false
    private var restoreTop = false
    private var searchOnAppear = false
    private var selecting = false
    private var triageTask: Task<Void, Never>?
    private lazy var undo = SidebarUndo(presenter: self) { [weak self] in self?.updateToolbar() }
    private lazy var selectionButton = UIBarButtonItem(menu: UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] complete in
            guard let self else { complete([]); return }
            complete(triageMenu(selectedThreads))
        }
    ]))
    private lazy var source = SidebarSource(tableView: tableView) { [weak self] table, path, row in
        guard let self else { return nil }
        let cell = table.dequeueReusableCell(withIdentifier: "row", for: path) as! SidebarCell
        switch row {
        case .thread(let id):
            if let label = list.labels[id] { cell.show(label) }
        case .draft(let id):
            if let label = list.draftLabels[id] { cell.show(label) }
        case .group(let group):
            let count = list.counts[group] ?? 0
            let name = list.name(for: group)
            let project: Bool
            var create: (() -> Void)?
            switch group {
            case .project(let id):
                project = true
                if canWrite, list.composeProjects.contains(id) {
                    create = { [weak self] in
                        guard let self, canWrite, !selecting, !filter.archived,
                              let current = activeProjects.first(where: { $0.id == id }),
                              !current.isScratch(root: scratchWorkspaceRoot) else { return }
                        search.resignFirstResponder()
                        onNewThread?(current)
                    }
                }
            case .repository: project = true
            default: project = false
            }
            cell.heading(name, count: count, collapsed: list.collapsed.contains(group), project: project, create: create)
        case .connection(let message):
            cell.action(message, symbol: "wifi.exclamationmark", color: .systemOrange)
            cell.accessibilityHint = String(localized: "Retry connection")
        case .searchStatus(let message):
            cell.action(message, symbol: "magnifyingglass", color: .secondaryLabel)
        case .hideAgain:
            cell.action(String(localized: "Hide tagged threads again"), symbol: "eye.slash", color: .tintColor)
        case .older(let loading):
            cell.action(loading ? String(localized: "Loading older threads…") : String(localized: "Load older threads"),
                        symbol: "arrow.down.circle", color: .tintColor)
        }
        return cell
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        clearsSelectionOnViewWillAppear = false
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        tableView.accessibilityIdentifier = "sidebar.threads"
        tableView.backgroundColor = .black
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 60
        tableView.prepareForFloatingToolbar()
        tableView.allowsMultipleSelectionDuringEditing = true
        tableView.keyboardDismissMode = .interactive
        tableView.register(SidebarCell.self, forCellReuseIdentifier: "row")
        tableView.dataSource = source
        source.canWrite = canWrite
        search.delegate = self
        search.searchBarStyle = .minimal
        search.placeholder = String(localized: "Search threads")
        search.searchTextField.accessibilityIdentifier = "sidebar.search"
        search.sizeToFit()
        tableView.tableHeaderView = search
        updateButtons()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (controller: SidebarViewController, _) in
            let selection = controller.selectedRows
            controller.tableView.reloadData()
            controller.restoreSelection(selection)
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        updateToolbar(animated: animated)
        refresh()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if searchOnAppear { focusSearch() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        navigationController?.setToolbarHidden(true, animated: animated)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        renderTask?.cancel()
        renderTask = nil
    }

    deinit {
        previewTask?.cancel()
        renderTask?.cancel()
        jumpTask?.cancel()
        searchTask?.cancel()
        pageTask?.cancel()
        wake?.invalidate()
    }

    func attach(_ workspace: WorkspaceController) {
        owner = workspace
        canWrite = false
        guard workspace.canWrite, workspace.environment.permissions.contains("orchestration:read") else { return }
        for id in ComposerDrafts.keys(startingWith: environmentID + "/") {
            savedDrafts[id] = ProjectDraft.read(id, environmentID: environmentID)?.preview
        }
        NotificationCenter.default.addObserver(self, selector: #selector(draftsChanged), name: ComposerDrafts.didPersist, object: nil)
    }

    func stop() {
        NotificationCenter.default.removeObserver(self, name: ComposerDrafts.didPersist, object: nil)
        owner = nil
        online = false
        canWrite = false
        previewTask?.cancel()
        searchTask?.cancel()
        pageTask?.cancel()
        jumpTask?.cancel()
    }

    // Index only project draft previews. A stream never enumerates defaults, and a flush
    // only needs to revisit the drafts that changed since the previous flush.
    @objc private func draftsChanged(_ notification: Notification) {
        guard let changes = notification.object as? [String: ComposerDraft] else { return }
        var changed = false
        for (id, value) in changes {
            let next = ProjectDraft.read(id, environmentID: environmentID, value: value)?.preview
            guard savedDrafts[id] != next else { continue }
            savedDrafts[id] = next
            changed = true
        }
        guard changed else { return }
        refresh()
        if let owner { owner.sessions?.changed(owner) }
    }

    var drafts: [SidebarDraft] {
        guard let owner, owner.canWrite, owner.environment.permissions.contains("orchestration:read") else { return [] }
        var rows = savedDrafts
        if let selectedDraft, rows[selectedDraft.id] == nil { rows[selectedDraft.id] = selectedDraft }
        return rows.values.sorted { $0.id < $1.id }
    }

    var displayedShell: ShellSnapshot {
        guard let shell else { return ShellSnapshot() }
        if online || shell.isCached { return shell }
        return preview ?? ShellSnapshot(projects: shell.projects, isCached: true)
    }

    func setOnline(_ connected: Bool) {
        guard online != connected else { return }
        online = connected
        previewTask?.cancel()
        previewTask = nil
        preview = nil
        pageTask?.cancel()
        pageTask = nil
        pageError = nil
        updateAvailability()
        searchRemote()
        if online && filter.archived { loadPage() }
    }

    private func updateAvailability() {
        let live = online && shell?.isCached == false
        canWrite = live && owner?.canWrite == true
        guard !online, let shell, !shell.isCached, previewTask == nil else { return }
        // Read the bounded preview window once per disconnect. Keep newer project names
        // and visibility metadata, including parents that have no saved messages.
        previewTask = Task { [weak self, environmentID] in
            let saved = await WorkspaceCache.shared.shell(.init(environmentID))
            guard !Task.isCancelled, let self, let latest = self.shell else { return }
            var next = latest
            next.isCached = true
            next.hasOlderSettled = false
            next.cachedThreadIDs = saved?.cachedThreadIDs ?? []
            let listed = Set(latest.threads.map(\.id))
            let projects = Set(latest.projects.map(\.id))
            next.threads += (saved?.threads ?? []).filter { !listed.contains($0.id) && projects.contains($0.projectId) }
            preview = next
            refresh()
            if let owner { owner.sessions?.changed(owner) }
        }
    }

    func isCollapsed(_ group: SidebarList.Group) -> Bool { filter.collapsed.contains(group) }

    func toggleCollapsed(_ group: SidebarList.Group) {
        if !filter.collapsed.insert(group).inserted { filter.collapsed.remove(group) }
        saveFilter()
        refresh()
    }

    func display(_ snapshot: ShellSnapshot) {
        let wasCached = shell?.isCached
        let projectsChanged = wasCached != snapshot.isCached || shell?.projects != snapshot.projects
        shell = snapshot
        if projectsChanged { rememberScratch() }
        updateAvailability()
        if online, wasCached != false, !snapshot.isCached, !filter.query.isEmpty { searchRemote() }
        if !snapshot.isCached, let id = filter.projectID {
            if snapshot.projects.contains(where: { $0.id == id }) { updateTitle() }
            else {
                filter.projectID = nil
                saveFilter()
                updateButtons()
            }
        }
        // A busy server can publish faster than a large list sorts. Finish one pass, then use the latest shell.
        if renderTask != nil { newerShell = true }
        else { refresh() }
    }

    func visibleThreads(_ threads: [ThreadSummary]) -> [ThreadSummary] {
        guard hasTagSettings || environmentID.isEmpty else { return [] }
        guard tagVisibility.isFiltering else { return threads }
        let snapshot = displayedShell
        let hidden = tagVisibility.hiddenIDs(in: snapshot.threads + threads, isCached: snapshot.isCached)
        return threads.filter { !hidden.contains($0.id) }
    }

    private func toggleHiddenThreads() {
        tagVisibility.revealed.toggle()
        restoreTop = true
        visibilityChanged()
    }

    private func visibilityChanged() {
        jumpTask?.cancel()
        if isViewLoaded { updateButtons(); refresh() }
        onTagVisibilityChange?()
    }

    func select(threadID: String?, draft: ChatController? = nil) {
        selectedID = threadID
        let previous = selectedDraft
        selectedDraft = draft.map { SidebarDraft(id: $0.draftID, projectID: $0.project.id, key: $0.newDraftKey) }
        if selectedDraft != previous {
            if let draft {
                let group = draft.project.sidebarGroup(filter.grouping.projectMatch).group
                let expand: [SidebarList.Group] = [.project(draft.project.id), filter.grouping.groupsProjects ? group : .active]
                if expand.contains(where: filter.collapsed.contains) {
                    filter.collapsed.subtract(expand)
                    saveFilter()
                }
            }
            refresh()
        }
        selectCurrent()
    }

    private func selectCurrent() {
        guard isViewLoaded, !selecting else { return }
        let row = selectedDraft.map { SidebarList.Row.draft($0.id) } ?? selectedID.map(SidebarList.Row.thread)
        let path = row.flatMap { source.indexPath(for: $0) }
        if tableView.indexPathForSelectedRow != path {
            tableView.selectRow(at: path, animated: false, scrollPosition: .none)
        }
    }

    private var displayedScope: String?

    private func updateTitle() {
        guard !selecting else { return }
        let scope = filter.archived ? String(localized: "Archived") :
            shell?.projects.first(where: { $0.id == filter.projectID })?.sidebarGroup(filter.projectMatch).name ??
            (filter.scope == .all ? environmentName : filter.scope.title)
        if displayedScope == scope, navigationItem.leftBarButtonItems?.first(where: { $0.customView == nil }) === returnButton { return }
        displayedScope = scope
        let brand = WorkspaceBrand.menu(scope: scope) { [weak self] in
            guard let self else { return [] }
            var items = destinations?()?.children ?? []
            if let allMachines { items.insert(allMachines, at: 0) }
            return items
        }
        navigationItem.leftBarButtonItems = [returnButton, brand].compactMap { $0 }
    }

    private func updateButtons() {
        updateTitle()
        if selecting { updateSelectionButtons(); return }
        let filtered = filter.archived || filter.projectID != nil || filter.scope != .all || tagVisibility.isFiltering
        let options = UIBarButtonItem(
            image: filtered ? UIImage(systemName: "line.3.horizontal.decrease.circle.fill") : UIImage(named: "t3-list-filter"),
            menu: UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
                complete(self?.filterMenu() ?? [])
            }])
        )
        options.accessibilityLabel = String(localized: "Filter and organize threads")
        guard canWrite else {
            navigationItem.rightBarButtonItems = [options]
            return
        }
        let compose = WorkspaceBrand.compose { [weak self] in self?.newThread() }
        compose.isEnabled = !waitingForCatalog
        navigationItem.rightBarButtonItems = [compose, options]
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(title: String(localized: "Search threads"), action: #selector(focusSearch),
                      input: "f", modifierFlags: .command)]
    }

    @objc func focusSearch() {
        searchOnAppear = !visible || viewIfLoaded?.window == nil
        guard !searchOnAppear else { return }
        endSelection()
        tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        searchOnAppear = !search.searchTextField.becomeFirstResponder()
    }

    func jumpToThread(at index: Int) {
        jumpTask?.cancel()
        guard !waitingForTags else { return }
        if !visible, shell != nil {
            jumpTask = Task { [weak self, filter, matches, tagVisibility, shell = displayedShell, scratchWorkspaceRoot] in
                let latest = await SidebarList.build(shell: shell, filter: filter, matches: matches, now: Date(), tags: tagVisibility,
                                                     scratchRoot: scratchWorkspaceRoot)
                if !Task.isCancelled, let thread = latest.thread(at: index) { self?.open(thread, in: latest) }
            }
        } else if let thread = list.thread(at: index) {
            endSelection()
            search.resignFirstResponder()
            select(threadID: thread.id)
            if let path = source.indexPath(for: .thread(thread.id)) {
                tableView.scrollToRow(at: path, at: .none, animated: false)
            }
            open(thread, in: list)
        }
    }

    private func open(_ thread: ThreadSummary, in results: SidebarList) {
        let snapshot = displayedShell
        guard !snapshot.isCached || snapshot.cachedThreadIDs.contains(thread.id), !visibleThreads([thread]).isEmpty else { return }
        if let query = results.messageQueries[thread.id], let onSelectMessage { onSelectMessage(thread, query) }
        else { onSelectThread?(thread) }
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        filter.query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        restoreTop = true
        searchRemote()
    }

    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { searchBar.resignFirstResponder() }

    private func searchRemote(afterArchive ids: Set<String>? = nil) {
        searchTask?.cancel()
        if let ids { matches.removeAll { ids.contains($0.id) } }
        else { matches = [] }
        searchStatus = nil
        defer { refresh() }
        let query = filter.query
        guard online, shell?.isCached == false, query.count >= 2, !filter.archived, let workspace else { return }
        searchStatus = String(localized: "Searching messages…")
        searchTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .milliseconds(180))
                let result = try await workspace.search(query)
                guard !Task.isCancelled else { return }
                self?.matches = result
                self?.searchStatus = nil
            } catch {
                guard !Task.isCancelled else { return }
                self?.searchStatus = String(localized: "Message search failed. Tap to retry.")
            }
            self?.refresh()
        }
    }

    private func loadPage() {
        guard online, shell?.isCached == false, pageTask == nil, let workspace else { return }
        let archived = filter.archived
        pageError = nil
        pageTask = Task { [weak self] in
            do {
                if archived { try await workspace.loadArchive() }
                else { try await workspace.loadOlderSettled() }
            } catch {
                guard !Task.isCancelled else { return }
                self?.pageError = String(localized: "Could not load threads. Tap to retry.")
            }
            guard !Task.isCancelled else { return }
            self?.pageTask = nil
            self?.refresh()
        }
        refresh()
    }

    private func refresh() {
        guard visible else { return }
        renderTask?.cancel()
        renderTask = nil
        newerShell = false
        if tableView.isDragging || tableView.isDecelerating {
            deferredRefresh = true
            return
        }
        deferredRefresh = false
        let snapshot = displayedShell
        renderTask = Task { [weak self, filter, matches = waitingForTags ? [] : matches, list, tagVisibility, drafts, scratchWorkspaceRoot] in
            let result = await SidebarList.build(shell: snapshot, filter: filter, matches: matches, now: Date(), tags: tagVisibility,
                                                 drafts: drafts, scratchRoot: scratchWorkspaceRoot)
            let changed = await result.changedRows(from: list)
            guard !Task.isCancelled, let self else { return }
            renderTask = nil
            if tableView.isDragging || tableView.isDecelerating {
                deferredRefresh = true
            } else {
                apply(result, changed: changed)
                if newerShell { refresh() }
            }
        }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate && deferredRefresh { refresh() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if deferredRefresh { refresh() }
    }

    private func apply(_ result: SidebarList, changed: [SidebarList.Row]) {
        if list.nextWake != result.nextWake {
            wake?.invalidate()
            wake = result.nextWake.map { date in
                Timer.scheduledTimer(withTimeInterval: max(0.01, date.timeIntervalSinceNow), repeats: false) { [weak self] _ in
                    Task { @MainActor in self?.refresh() }
                }
            }
        }
        var next = result
        if pageTask != nil && next.rows.last == .older(loading: false) {
            next.rows[next.rows.count - 1] = .older(loading: true)
        }
        if let message = pageError ?? searchStatus { next.rows.append(.searchStatus(message)) }
        if tagVisibility.revealed { next.rows.insert(.hideAgain, at: 0) }
        if let statusMessage {
            let message = displayedShell.isCached ? String(localized: "Offline") + " · " + statusMessage : statusMessage
            next.rows.insert(.connection(message), at: 0)
        }
        let old = list
        list = next
        updateEmptyState()
        guard old.rows != next.rows || !changed.isEmpty || restoreTop else { return }

        // Anchor a quiet row. Following a row that just received a message can jump back to the top.
        let offset = tableView.contentOffset.y
        let candidates = tableView.indexPathsForVisibleRows?.compactMap { path -> (row: SidebarList.Row, delta: CGFloat, stable: Bool)? in
            guard let row = source.itemIdentifier(for: path), case .thread(let id) = row,
                  next.threads[id] != nil else { return nil }
            return (row, tableView.rectForRow(at: path).minY - offset,
                    old.threads[id]?.updatedAt == next.threads[id]?.updatedAt)
        } ?? []
        let anchor = candidates.first(where: \.stable) ?? candidates.first

        let selection = selecting ? selectedRows : []
        var snapshot = NSDiffableDataSourceSnapshot<Int, SidebarList.Row>()
        snapshot.appendSections([0])
        snapshot.appendItems(next.rows)
        snapshot.reconfigureItems(changed.filter { source.indexPath(for: $0) != nil })
        source.apply(snapshot, animatingDifferences: false)
        restoreSelection(selection)
        let top = -tableView.adjustedContentInset.top
        if restoreTop {
            tableView.contentOffset.y = top
            restoreTop = false
        } else if offset > top + 1, let anchor, let path = source.indexPath(for: anchor.row) {
            tableView.layoutIfNeeded()
            let bottom = tableView.contentSize.height + tableView.adjustedContentInset.bottom - tableView.bounds.height
            tableView.contentOffset.y = max(top, min(bottom, tableView.rectForRow(at: path).minY - anchor.delta))
        }
    }

    private func updateEmptyState() {
        guard list.rows.allSatisfy({ row in
            switch row {
            case .connection, .hideAgain: true
            default: false
            }
        }) else {
            if tableView.backgroundView != nil { tableView.backgroundView = nil }
            return
        }
        var empty = UIContentUnavailableConfiguration.empty()
        if shell == nil || pageTask != nil || waitingForTags || (canWrite && waitingForCatalog) {
            empty.text = String(localized: "Loading threads…")
        } else if list.hasHiddenRows {
            empty.image = UIImage(systemName: "eye.slash")
            empty.text = String(localized: "No matching threads")
            empty.button.title = String(localized: "Show hidden threads")
            empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.toggleHiddenThreads() }
        } else if !filter.query.isEmpty {
            empty = .search()
        } else if filter.archived {
            empty.image = UIImage(systemName: "archivebox")
            empty.text = String(localized: "No archived threads")
        } else {
            let needsProject = scratchWorkspaceRoot == nil && activeProjects.isEmpty
            if filter.scope != .all || filter.projectID != nil {
                empty.text = String(localized: "No matching threads")
                empty.button.title = String(localized: "Show all threads")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.clearFilters() }
                tableView.backgroundView = UIContentUnavailableView(configuration: empty)
                return
            }
            empty.image = UIImage(systemName: needsProject ? "folder" : "bubble.left.and.bubble.right")
            empty.text = needsProject ? String(localized: "No projects yet") : String(localized: "No threads yet")
            if canWrite {
                empty.button.title = needsProject ? String(localized: "Add project") : String(localized: "New thread")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.newThread() }
            }
        }
        tableView.backgroundView = UIContentUnavailableView(configuration: empty)
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard let row = source.itemIdentifier(for: indexPath) else { return }
        if selecting { updateSelectionButtons(); return }
        search.resignFirstResponder()
        switch row {
        case .thread(let id):
            if let thread = list.threads[id] {
                open(thread, in: list)
            }
            return
        case .draft(let id):
            if let draft = list.drafts[id], let project = activeProjects.first(where: { $0.id == draft.projectID }) {
                onResumeDraft?(project, draft.key)
            }
            return
        case .group(let group): toggleCollapsed(group)
        case .older: loadPage()
        case .connection: onRetry?()
        case .hideAgain: toggleHiddenThreads()
        case .searchStatus:
            if pageError != nil { loadPage() } else { searchRemote() }
        }
        tableView.deselectRow(at: indexPath, animated: false)
        selectCurrent()
    }

    private func saveFilter() {
        if !environmentID.isEmpty { filter.save(for: environmentID) }
    }

    private func clearFilters() {
        filter.scope = .all
        filter.projectID = nil
        saveFilter()
        restoreTop = true
        updateButtons()
        refresh()
    }

    private func filterMenu() -> [UIMenuElement] {
        var items: [UIMenuElement] = []
        if canWrite, !list.threads.isEmpty {
            items.append(UIAction(title: String(localized: "Select threads"), image: UIImage(systemName: "checkmark.circle")) { [weak self] _ in
                self?.beginSelection()
            })
        }
        if canWrite, onReorder != nil, !list.arrangeable.isEmpty {
            items.append(UIAction(title: String(localized: "Arrange threads"), image: UIImage(systemName: "arrow.up.arrow.down")) { [weak self] _ in
                self?.arrangeThreads()
            })
        }
        let project = shell?.projects.first { $0.id == filter.projectID }
        var options: [UIMenuElement] = [
            UIAction(title: String(localized: "Filter by project"), subtitle: project?.title,
                     image: UIImage(systemName: "folder")) { [weak self] _ in self?.chooseProject(.filter) }
        ]
        options += filter.menus(project: project) { [weak self] edit in
            guard let self else { return }
            let old = filter
            edit(&filter)
            saveFilter()
            if old.scope != filter.scope || old.order != filter.order || old.grouping != filter.grouping ||
                old.projectMatch != filter.projectMatch || old.workingSection != filter.workingSection {
                restoreTop = true
            }
            if old.scope != filter.scope || old.projectMatch != filter.projectMatch { updateButtons() }
            refresh()
        }
        if !hiddenTags.isEmpty {
            options.append(UIAction(title: String(localized: "Show hidden threads"),
                                    image: UIImage(systemName: "eye"), state: tagVisibility.revealed ? .on : .off) { [weak self] _ in
                self?.toggleHiddenThreads()
            })
        }
        if filter.projectID != nil || (!filter.archived && filter.scope != .all) {
            options.append(UIAction(title: String(localized: "Clear filters"), image: UIImage(systemName: "xmark.circle")) { [weak self] _ in
                self?.clearFilters()
            })
        }
        items.append(UIMenu(options: .displayInline, children: options))
        items.append(UIAction(title: String(localized: "Archived threads"), image: UIImage(systemName: "archivebox"),
                              state: filter.archived ? .on : .off) { [weak self] _ in
            guard let self else { return }
            filter.archived.toggle()
            pageTask?.cancel()
            pageTask = nil
            pageError = nil
            restoreTop = true
            if filter.archived { loadPage() }
            updateButtons()
            searchRemote()
        })
        if canWrite {
            if onProjectSettings != nil, shell?.projects.isEmpty == false {
                items.append(UIAction(title: String(localized: "Project settings"), image: UIImage(systemName: "folder.badge.gearshape")) { [weak self] _ in
                    self?.chooseProject(.settings)
                })
            }
            items.append(UIAction(title: String(localized: "Add project"), image: UIImage(systemName: "folder.badge.plus")) { [weak self] _ in
                guard let self, canWrite else { return }
                onNewProject?()
            })
        }
        return items
    }

    private var activeProjects: [Project] {
        shell?.projects.filter { $0.raw["archivedAt"] == .null } ?? []
    }

    private func arrangeThreads() {
        guard let shell, let onReorder else { return }
        Task { [weak self, list] in
            let original = await list.orders(in: shell)
            guard let self, canWrite, !original.isEmpty else { return }
            let editor = SidebarArrangement(labels: list.labels, orders: original) { [weak self] sections in
                guard let self, canWrite, let latest = self.shell else { throw OrderChanged() }
                let current = await SidebarList.build(shell: latest, filter: filter, matches: [], now: Date(), tags: tagVisibility)
                guard await current.orders(in: latest) == original else { throw OrderChanged() }
                for (section, before) in zip(sections, original) {
                    for change in section.changes(from: before) {
                        guard canWrite else { throw OrderChanged() }
                        try await onReorder(change.id, section.pinned, change.key)
                    }
                }
            }
            let presenter: UIViewController = splitViewController ?? self
            guard presenter.presentedViewController == nil else { return }
            let nav = UINavigationController(rootViewController: editor)
            nav.modalPresentationStyle = .formSheet
            (presenter as? WorkspaceController)?.placeSheet(nav)
            presenter.present(nav, animated: true)
        }
    }

    private struct OrderChanged: LocalizedError {
        var errorDescription: String? { String(localized: "The thread list changed. Reopen Arrange threads and try again.") }
    }

    func newThread() {
        guard canWrite, shell != nil, !waitingForCatalog else { return }
        let projects = activeProjects
        let drafts = ProjectDraft.saved(environmentID: environmentID, projects: projects, scratchRoot: scratchWorkspaceRoot)
        if scratchWorkspaceRoot != nil || !drafts.isEmpty {
            chooseProject(.compose, drafts: drafts)
        } else if let project = projects.first(where: { $0.id == filter.projectID }) ?? (projects.count == 1 ? projects.first : nil) {
            onNewThread?(project)
        } else if projects.isEmpty {
            onNewProject?()
        } else {
            chooseProject(.compose)
        }
    }

    private func chooseProject(_ mode: SidebarProjects.Mode, drafts: [ProjectDraft] = []) {
        let offersScratch = mode == .compose && scratchWorkspaceRoot != nil
        var projects = mode == .compose ? activeProjects : shell?.projects ?? []
        if offersScratch { projects.removeAll { $0.isScratch(root: scratchWorkspaceRoot) } }
        let picker = SidebarProjects(projects: projects, mode: mode, selectedID: filter.projectID,
                                     offersScratch: offersScratch, drafts: drafts)
        picker.openDraftIDs = { [weak self, environmentID] in
            guard let self, self.environmentID == environmentID, canWrite else { return nil }
            return openDraftIDs()
        }
        picker.onScratch = { [weak self] in
            guard let self, canWrite else { return }
            onNewScratch?()
        }
        picker.onResumeDraft = { [weak self] project, key in
            guard let self, canWrite else { return }
            onResumeDraft?(project, key)
        }
        picker.onPick = { [weak self] project in
            guard let self, canWrite || mode == .filter else { return }
            if let project, mode != .filter, shell?.projects.contains(where: { $0.id == project.id }) != true { return }
            if mode == .settings {
                if let project { onProjectSettings?(project) }
            } else if mode == .filter {
                filter.projectID = project?.id
                saveFilter()
                restoreTop = true
                updateButtons()
                refresh()
            } else if let project { onNewThread?(project) }
            else { onNewProject?() }
        }
        let nav = UINavigationController(rootViewController: picker)
        nav.sheetPresentationController?.detents = [.medium(), .large()]
        if !drafts.isEmpty { nav.sheetPresentationController?.selectedDetentIdentifier = .large }
        nav.sheetPresentationController?.prefersGrabberVisible = true
        let presenter: UIViewController = splitViewController ?? self
        (presenter as? WorkspaceController)?.placeSheet(nav)
        presenter.present(nav, animated: true)
    }
}

private final class SidebarSource: UITableViewDiffableDataSource<Int, SidebarList.Row> {
    var canWrite = true

    override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool {
        guard canWrite, case .thread = itemIdentifier(for: indexPath) else { return false }
        return true
    }
}

extension SidebarViewController {
    private func thread(at path: IndexPath) -> ThreadSummary? {
        guard case .thread(let id) = source.itemIdentifier(for: path) else { return nil }
        return list.threads[id]
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard !selecting, let thread = thread(at: indexPath) else { return nil }
        return UIContextMenuConfiguration(identifier: thread.id as NSString, previewProvider: nil) { [weak self] _ in
            self?.menu(for: thread)
        }
    }

    private func menu(for thread: ThreadSummary) -> UIMenu {
        var items: [UIMenuElement] = []
        let project = shell?.projects.first { $0.id == thread.projectId }
        if canWrite, let project, project.raw["archivedAt"] == .null {
            items.append(UIAction(title: String(localized: "New thread in project"), image: UIImage(systemName: "square.and.pencil")) { [weak self] _ in
                guard let self, canWrite, let current = activeProjects.first(where: { $0.id == project.id }) else { return }
                onNewThread?(current)
            })
            if !project.isScratch(root: scratchWorkspaceRoot) {
                items.append(UIAction(title: String(localized: "New thread in same checkout"), image: UIImage(systemName: "plus.square.on.square")) { [weak self] _ in
                    guard let self, canWrite else { return }
                    onSameCheckout?(thread)
                })
            }
        }
        items.append(UIAction(title: String(localized: "Copy title"), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = thread.title
        })
        guard canWrite else { return UIMenu(children: items) }
        items.append(UIAction(title: String(localized: "Rename"), image: UIImage(systemName: "pencil")) { [weak self] _ in
            self?.rename(thread)
        })
        items += triageMenu([thread])
        return UIMenu(children: items)
    }

    private func triageMenu(_ threads: [ThreadSummary]) -> [UIMenuElement] {
        SidebarTriage.menu(threads, snoozed: threads.contains { list.labels[$0.id]?.state == .snoozed }) { [weak self] in
            self?.triage(threads, $0)
        }
    }

    private func rename(_ thread: ThreadSummary) {
        let alert = UIAlertController(title: String(localized: "Rename thread"), message: nil, preferredStyle: .alert)
        alert.addTextField { $0.text = thread.title; $0.clearButtonMode = .whileEditing }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let save = UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self, weak alert] _ in
            guard self?.canWrite == true,
                  let title = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !title.isEmpty, title != thread.title else { return }
            self?.onRename?(thread, title)
        }
        alert.addAction(save)
        alert.preferredAction = save
        present(alert, animated: true)
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard canWrite, !selecting, let thread = thread(at: indexPath) else { return nil }
        return SidebarTriage.trailing(thread) { [weak self] in self?.triage([thread], $0) }
    }

    override func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard canWrite, !selecting, let thread = thread(at: indexPath) else { return nil }
        let rename = UIContextualAction(style: .normal, title: String(localized: "Rename")) { [weak self] _, _, done in
            done(true)
            self?.rename(thread)
        }
        rename.image = UIImage(systemName: "pencil")
        rename.backgroundColor = .systemBlue
        guard thread.archivedAt == nil else { return UISwipeActionsConfiguration(actions: [rename]) }
        let snoozed = list.labels[thread.id]?.state == .snoozed
        guard snoozed || thread.canSnooze else { return UISwipeActionsConfiguration(actions: [rename]) }
        let title = snoozed ? String(localized: "Unsnooze") : String(localized: "Snooze")
        let snooze = UIContextualAction(style: .normal, title: title) { [weak self] _, view, done in
            guard let self else { done(false); return }
            if snoozed {
                done(true)
                triage([thread], .snooze(nil))
                return
            }
            let sheet = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
            for option in SidebarTriage.snoozeOptions {
                sheet.addAction(UIAlertAction(title: option.title, style: .default) { [weak self] _ in
                    self?.triage([thread], .snooze(option.date))
                })
            }
            sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            sheet.popoverPresentationController?.sourceView = tableView
            sheet.popoverPresentationController?.sourceRect = view.convert(view.bounds, to: tableView)
            done(true)
            present(sheet, animated: true)
        }
        snooze.image = UIImage(systemName: snoozed ? "sun.max" : "moon.zzz")
        snooze.backgroundColor = .systemPurple
        return UISwipeActionsConfiguration(actions: [snooze, rename])
    }
}

extension SidebarViewController {
    private var selectedRows: [SidebarList.Row] {
        (tableView.indexPathsForSelectedRows ?? []).compactMap { source.itemIdentifier(for: $0) }
    }

    private var selectedThreads: [ThreadSummary] {
        selectedRows.compactMap {
            guard case .thread(let id) = $0 else { return nil }
            return list.threads[id]
        }
    }

    private func restoreSelection(_ rows: [SidebarList.Row]) {
        guard selecting else { selectCurrent(); return }
        let paths = Set(rows.compactMap { source.indexPath(for: $0) })
        let current = Set(tableView.indexPathsForSelectedRows ?? [])
        for path in current.subtracting(paths) { tableView.deselectRow(at: path, animated: false) }
        for path in paths.subtracting(current) { tableView.selectRow(at: path, animated: false, scrollPosition: .none) }
        updateSelectionButtons()
    }

    override func tableView(_ tableView: UITableView, shouldBeginMultipleSelectionInteractionAt indexPath: IndexPath) -> Bool {
        canWrite && thread(at: indexPath) != nil
    }

    override func tableView(_ tableView: UITableView, didBeginMultipleSelectionInteractionAt indexPath: IndexPath) {
        beginSelection(initial: indexPath)
    }

    override func tableView(_ tableView: UITableView, willSelectRowAt indexPath: IndexPath) -> IndexPath? {
        selecting && thread(at: indexPath) == nil ? nil : indexPath
    }

    override func tableView(_ tableView: UITableView, didDeselectRowAt indexPath: IndexPath) {
        if selecting { updateSelectionButtons() }
    }

    private func beginSelection(initial: IndexPath? = nil) {
        guard canWrite, !selecting else { return }
        selecting = true
        displayedScope = nil
        updateToolbar()
        search.resignFirstResponder()
        search.isUserInteractionEnabled = false
        for path in tableView.indexPathsForSelectedRows ?? [] where path != initial {
            tableView.deselectRow(at: path, animated: false)
        }
        if !tableView.isEditing { tableView.setEditing(true, animated: true) }
        if let initial { tableView.selectRow(at: initial, animated: false, scrollPosition: .none) }
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.endSelection()
        })
        navigationItem.rightBarButtonItems = [selectionButton]
        updateSelectionButtons()
    }

    private func updateSelectionButtons() {
        let count = tableView.indexPathsForSelectedRows?.count ?? 0
        selectionButton.title = String(localized: "Actions (\(count))")
        selectionButton.isEnabled = count > 0
    }

    private func endSelection() {
        guard selecting else { return }
        selecting = false
        search.isUserInteractionEnabled = true
        for path in tableView.indexPathsForSelectedRows ?? [] { tableView.deselectRow(at: path, animated: false) }
        tableView.setEditing(false, animated: true)
        updateButtons()
        updateToolbar()
        selectCurrent()
    }

    private func triage(_ threads: [ThreadSummary], _ action: SidebarTriage) {
        endSelection()
        triage(threads, action, undo: undo)
    }

    @discardableResult
    func triage(_ threads: [ThreadSummary], _ action: SidebarTriage, undo: SidebarUndo, machine: String? = nil,
                allowed: @escaping () -> Bool = { true }) -> Task<Void, Never>? {
        let changes = threads.map { SidebarUndo.Change(thread: $0, actions: [action]) }
        return applyChanges(changes, undoable: undo.begin(action, machine: machine), undo: undo, allowed: allowed)
    }

    private func applyChanges(_ changes: [SidebarUndo.Change], undoable request: SidebarUndo.Request?,
                              undo: SidebarUndo, allowed: @escaping () -> Bool) -> Task<Void, Never>? {
        guard canWrite, allowed(), let onTriage else { return nil }
        // Rapid swipes and successive undo taps must reach the server in gesture order.
        triageTask = Task { [weak self, undo, previous = triageTask] in
            await previous?.value
            var restored: [SidebarUndo.Change] = []
            var failures: [String] = []
            var archives: Set<String> = []
            defer {
                if !archives.isEmpty, let self {
                    // The active shell drops archived rows. A retained message hit could put one back.
                    if filter.query.count >= 2 { searchRemote(afterArchive: archives) }
                    onArchiveChange?(archives)
                }
            }
            for change in changes {
                let inverse = request?.action.inverse(for: change.thread, now: Date()) ?? []
                if request != nil, inverse.isEmpty { continue }
                do {
                    for step in change.actions {
                        guard self?.canWrite == true, allowed() else { return }
                        if case .snooze(let until?) = step, until <= Date() { continue }
                        try await onTriage(change.thread, step)
                        if case .archive = step { archives.insert(change.thread.id) }
                    }
                    if !inverse.isEmpty { restored.append(.init(thread: change.thread, actions: inverse)) }
                } catch {
                    failures.append(error.localizedDescription)
                }
            }
            if self?.canWrite == true, allowed(), let request, !restored.isEmpty {
                undo.append(request) { [weak self, weak undo, restored] in
                    guard let undo else { return nil }
                    return self?.applyChanges(restored, undoable: nil, undo: undo, allowed: allowed)
                }
            }
            undo.report(failures)
        }
        return triageTask
    }

    private func updateToolbar(animated: Bool = true) {
        toolbarItems = selecting ? nil : undo.items ?? workspaceButtons
        guard visible, navigationController?.topViewController === self else { return }
        navigationController?.setToolbarHidden(toolbarItems?.isEmpty != false, animated: animated)
    }
}
