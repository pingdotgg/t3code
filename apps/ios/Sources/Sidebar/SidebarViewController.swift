import UIKit

final class SidebarViewController: ThreadListViewController {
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
            source.canWrite = canWrite || canDraft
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
    var onTriage: (@MainActor (ThreadSummary, SidebarTriage) async throws -> Void)?
    var onReorder: (@MainActor (_ threadID: String, _ pinned: Bool, _ orderKey: String) async throws -> Void)?
    var onRetry: (() -> Void)?

    private lazy var searchHeader = ThreadSearchHeader(id: "sidebar.search", placeholder: String(localized: "Search threads"))
    private var search: UISearchTextField { searchHeader.field }
    private var searchProjects: Set<String>?
    private weak var owner: WorkspaceController?
    private var shell: ShellSnapshot?
    private var online = false
    private var previewTask: Task<Void, Never>?
    private var preview: ShellSnapshot?
    private weak var picker: MachineCompose?
    private var savedDrafts: [String: SidebarDraft] = [:]
    private(set) var draftError: String?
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
    private var newerShell = false
    private var restoreTop = false
    private var triageTask: Task<Void, Never>?
    private var queued: [QueuedTriage] = []
    private var dismissUndo: [String: () -> Void] = [:]
    private var delivery: Task<Void, Never>?
    private var missedActions: [QueuedTriage.Notice] = []

    func deliveryNotice(on machine: String) -> DeliveryNotice? {
        guard let missed = missedActions.first else { return nil }
        var detail = machine
        if let thread = displayedShell.threads.first(where: { $0.id == missed.threadID }),
           !visibleThreads([thread]).isEmpty, !thread.title.isEmpty {
            detail += " · " + thread.title
        }
        return DeliveryNotice(machineID: environmentID, commandID: missed.commandID, message: missed.message, detail: detail)
    }

    private var sendingTriage: String?
    private lazy var undo = SidebarUndo(presenter: self) { [weak self] in self?.updateToolbar() }
    private lazy var pressure = HostPressureNotice(presenter: self, machines: { [weak self] in
        [self?.owner].compactMap { $0 }
    }, changed: { [weak self] in
        guard let self else { return }
        if isViewLoaded { updateToolbar() }
        owner?.chat?.updatePressure()
    }, open: { [weak self] id, thread in
        guard let owner = self?.owner, owner.environment.id == id else { return }
        owner.openThread(thread, fromList: true)
    })
    private lazy var source = SidebarSource(tableView: tableView) { [weak self] table, path, row in
        guard let self else { return nil }
        let cell = table.dequeueReusableCell(withIdentifier: "row", for: path) as! SidebarCell
        switch row {
        case .thread(let id):
            if let label = list.labels[id] {
                cell.show(label, id: .init(machine: environmentID, thread: id))
                pressure.mark(cell)
            }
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
                if canDraft, list.composeProjects.contains(id) {
                    create = { [weak self] in
                        guard let self, canDraft, !selecting, !filter.archived,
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
            cell.action(message, symbol: "wifi.exclamationmark", color: .warningInk)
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
        tableView.backgroundColor = .appBackground
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 60
        tableView.prepareForFloatingToolbar()
        tableView.keyboardDismissMode = .interactive
        tableView.register(SidebarCell.self, forCellReuseIdentifier: "row")
        tableView.dataSource = source
        source.canWrite = canWrite || canDraft
        searchHeader.canFocus = { [weak self] in self?.visible == true }
        searchHeader.onChange = { [weak self] text, typing in
            guard let self, filter.query != text else { return }
            pendingReveal = nil
            filter.query = text
            restoreTop = true
            searchRemote(typing: typing)
        }
        tableView.tableHeaderView = searchHeader
        updateButtons()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (controller: SidebarViewController, _) in
            controller.displayedScope = nil
            controller.updateTitle()
            let selection = controller.selectedRows(in: controller.source)
            controller.tableView.reloadData()
            controller.restoreSelection(selection, in: controller.source)
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        updatePressure()
        updateToolbar(animated: animated)
        if keepRowsDuringBack { visible = false; return }
        refresh()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !visible { visible = true; refresh() }
        if searchOnAppear { focusSearch() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        renderTask?.cancel()
        renderTask = nil
        navigationController?.setToolbarHidden(true, animated: animated)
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
        guard canDraft else { return }
        let state = QueuedTriage.load(environmentID)
        queued = state.pending
        missedActions = state.notices
        loadDrafts()
        NotificationCenter.default.addObserver(self, selector: #selector(draftsChanged), name: ComposerDrafts.didPersist, object: nil)
    }

    func loadDrafts() {
        guard canDraft else { return }
        draftError = nil
        do {
            let keys = try ComposerDrafts.keys(startingWith: environmentID + "/")
            savedDrafts.removeAll(keepingCapacity: true)
            for id in keys {
                guard let draft = ComposerDrafts.readIfValid(id) else {
                    draftError = String(localized: "Couldn’t load the draft.")
                    continue
                }
                savedDrafts[id] = SavedDraft.read(id, environmentID: environmentID, value: draft)?.preview
            }
        } catch { draftError = String(localized: "Couldn’t load the draft.") }
    }

    func stop() {
        NotificationCenter.default.removeObserver(self, name: ComposerDrafts.didPersist, object: nil)
        delivery?.cancel()
        owner = nil
        online = false
        canWrite = false
        previewTask?.cancel()
        searchTask?.cancel()
        pageTask?.cancel()
        jumpTask?.cancel()
    }

    // Index only draft previews. A stream never enumerates defaults, and a flush
    // only needs to revisit the drafts that changed since the previous flush.
    @objc private func draftsChanged(_ notification: Notification) {
        guard let changes = notification.object as? [String: ComposerDraft] else { return }
        var changed = false
        for (id, value) in changes {
            let next = SavedDraft.read(id, environmentID: environmentID, value: value)?.preview
            guard savedDrafts[id] != next else { continue }
            savedDrafts[id] = next
            changed = true
        }
        guard changed else { return }
        owner?.updateConnectionActivity()
        refresh()
        if let owner { owner.sessions?.changed(owner) }
    }

    var hasPendingDelivery: Bool {
        !queued.isEmpty || savedDrafts.values.contains(where: \.queued)
    }

    var canDraft: Bool {
        guard let owner else { return false }
        return owner.canWrite && owner.environment.permissions.contains("orchestration:read")
    }

    func hasReplyDraft(_ id: String) -> Bool {
        canDraft && savedDrafts[environmentID + "/thread/" + id] != nil
    }

    func canOpenCachedThread(_ id: String, in snapshot: ShellSnapshot) -> Bool {
        if snapshot.cachedThreadIDs.contains(id) { return true }
        guard canDraft, let draft = savedDrafts[environmentID + "/thread/" + id],
              case .reply = SidebarDraft.routes([draft], shell: snapshot, tags: tagVisibility).first?.route else { return false }
        return true
    }

    var drafts: [SidebarDraft] {
        guard canDraft else { return [] }
        var rows = savedDrafts
        if let selectedDraft, rows[selectedDraft.id] == nil, case .project(let id, _) = selectedDraft.target,
           activeProjects.contains(where: { $0.id == id }) {
            rows[selectedDraft.id] = selectedDraft
        }
        return rows.values.sorted { $0.id < $1.id }
    }

    var displayedShell: ShellSnapshot {
        guard let shell else { return ShellSnapshot() }
        var visible = shell
        if !online && !shell.isCached {
            visible = preview ?? ShellSnapshot(projects: shell.projects, threads: shell.threads, isCached: true)
        }
        for item in queued { visible.queuedTriage[item.threadID] = item.intent.title }
        return visible
    }

    // An empty set of preview IDs during the disk read would remove every row,
    // including the one being swiped. Keep both inboxes on the previous snapshot.
    var loadingPreviews: Bool { !online && shell?.isCached == false && preview == nil }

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
            if let owner {
                owner.refreshThreadHistory()
                owner.sessions?.changed(owner)
            }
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
        let revisionChanged = shell?.searchRevision != snapshot.searchRevision
        let projectsChanged = wasCached != snapshot.isCached || shell?.projects != snapshot.projects
        shell = snapshot
        if projectsChanged { rememberScratch() }
        updateAvailability()
        if !snapshot.isCached, let id = filter.projectID {
            if snapshot.projects.contains(where: { $0.id == id }) { updateTitle() }
            else {
                filter.projectID = nil
                saveFilter()
                updateButtons()
            }
        }
        if online, !snapshot.isCached, !filter.query.isEmpty,
           wasCached != false || revisionChanged || (projectsChanged && filter.projectIDs(in: snapshot.projects) != searchProjects) {
            searchRemote()
            return
        }
        // A busy server can publish faster than a large list sorts. Finish one pass, then use the latest shell.
        if renderTask != nil { newerShell = true }
        else { refresh() }
    }

    func visibleThreads(_ threads: [ThreadSummary]) -> [ThreadSummary] {
        guard hasTagSettings || environmentID.isEmpty else { return [] }
        guard tagVisibility.isFiltering else { return threads }
        let snapshot = displayedShell
        if threads.count > 1 {
            let hidden = tagVisibility.hiddenIDs(in: snapshot.threads + threads, isCached: snapshot.isCached)
            return threads.filter { !hidden.contains($0.id) }
        }
        let hidden = tagVisibility.hiddenIDs(checking: threads.lazy.map(\.id), isCached: snapshot.isCached) { id in
            snapshot.threads.first { $0.id == id } ?? threads.first { $0.id == id }
        }
        return threads.filter { !hidden.contains($0.id) }
    }

    private func toggleHiddenThreads() {
        pendingReveal = nil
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
        selectedDraft = draft.map { SidebarDraft(id: $0.draftID, target: .project($0.project.id, key: $0.newDraftKey)) }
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

    override func canSelectThread(at path: IndexPath) -> Bool {
        guard let row = thread(at: path), !hasQueuedTriage(row.id) else { return false }
        return canWrite || canTriageOffline(row)
    }

    override func selectionActions() -> [UIMenuElement] {
        guard selecting else { return [] }
        let ids = selectedRows(in: source)
        let threads = ids.compactMap { row -> ThreadSummary? in
            guard case .thread(let id) = row else { return nil }
            return list.threads[id]
        }
        return SidebarTriage.menu(threads, catalog: owner?.catalog, from: self, offline: !canWrite) { [weak self] action in
            guard let self, selecting else { return }
            let rows = ids.compactMap { self.source.indexPath(for: $0) }.filter { self.canSelectThread(at: $0) }.compactMap { self.thread(at: $0) }
            guard Set(ids) == Set(selectedRows(in: source)), action.stillApplies(to: visibleThreads(rows), from: threads) else {
                undo.report([String(localized: "The machine status changed. Check the thread before trying again.")])
                return
            }
            triage(rows, action)
        }
    }

    override func selectionModeChanged() {
        displayedScope = nil
        if !selecting { updateButtons() }
        updateToolbar()
    }

    override var allowsSelectionReveal: Bool {
        visible && !filter.archived && filter.projectID == nil && filter.scope == .all && filter.query.isEmpty && !search.isFirstResponder
    }

    override var loadingRows: Bool { renderTask != nil || newerShell || owner?.waitingForInitialShell == true }

    override func selectCurrent() {
        guard isViewLoaded, !selecting else { return }
        let row = selectedDraft.map { SidebarList.Row.draft($0.id) } ?? selectedID.map(SidebarList.Row.thread)
        let path = row.flatMap { source.indexPath(for: $0) }
        if tableView.indexPathForSelectedRow != path {
            tableView.selectRow(at: path, animated: false, scrollPosition: .none)
        }
    }

    private var displayedScope: String?

    private func updateTitle() {
        guard isViewLoaded, !selecting else { return }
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
        options.title = String(localized: "Filter and organize threads")
        options.accessibilityLabel = options.title
        guard canDraft else {
            navigationItem.rightBarButtonItems = [options, searchButton]
            return
        }
        let compose = WorkspaceBrand.compose { [weak self] in self?.newThread() }
        navigationItem.rightBarButtonItems = [compose, options, searchButton]
    }

    func jumpToThread(at index: Int) {
        pendingReveal = nil
        jumpTask?.cancel()
        guard !waitingForTags else { return }
        if !visible, shell != nil {
            let previous = restoreTop ? [] : list.rows
            jumpTask = Task { [weak self, filter, matches, tagVisibility, shell = displayedShell, scratchWorkspaceRoot, drafts, environmentName] in
                let latest = await SidebarList.build(shell: shell, filter: filter, matches: matches, now: Date(), tags: tagVisibility,
                                                     drafts: drafts, scratchRoot: scratchWorkspaceRoot, environmentLabel: environmentName,
                                                     previousRows: previous)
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
        guard !snapshot.isCached || canOpenCachedThread(thread.id, in: snapshot), !visibleThreads([thread]).isEmpty else { return }
        if !filter.query.isEmpty { searchHeader.remember() }
        if let query = results.messageQueries[thread.id], let onSelectMessage { onSelectMessage(thread, query) }
        else { onSelectThread?(thread) }
    }

    private func searchRemote(afterArchive ids: Set<String>? = nil, typing: Bool = false) {
        searchTask?.cancel()
        if let ids { matches.removeAll { ids.contains($0.id) } }
        else { matches = [] }
        searchStatus = nil
        defer { refresh() }
        let query = filter.query
        searchProjects = query.isEmpty ? nil : filter.projectIDs(in: shell?.projects ?? [])
        guard online, shell?.isCached == false, query.utf16.count >= 2, !filter.archived, let workspace else { return }
        searchStatus = String(localized: "Searching messages…")
        searchTask = Task { [weak self, searchProjects, environmentName] in
            do {
                if typing { try await Task.sleep(for: .milliseconds(180)) }
                try Task.checkCancellation()
                let result = try await workspace.search(query, projectIDs: searchProjects, environmentLabel: environmentName)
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

    override func refresh() {
        if let picker, let owner { picker.configure(machines: [owner]) }
        guard visible else { return }
        renderTask?.cancel()
        renderTask = nil
        newerShell = false
        if setDeliveryNotice(deliveryNotice(on: environmentName), dismiss: { [weak self] in self?.dismissDeliveryNotice($0) }) {
            updateToolbar(animated: false)
        }
        guard !loadingPreviews else { return }
        if interactingWithRows {
            deferredRefresh = true
            return
        }
        deferredRefresh = false
        let snapshot = displayedShell
        var filter = self.filter
        filter.rowLayout = ThreadRowLayout.current
        let previous = restoreTop ? [] : list.rows
        renderTask = Task { [weak self, filter, matches = waitingForTags ? [] : matches, list, tagVisibility, drafts, scratchWorkspaceRoot, environmentName] in
            let result = await SidebarList.build(shell: snapshot, filter: filter, matches: matches, now: Date(), tags: tagVisibility,
                                                 drafts: drafts, scratchRoot: scratchWorkspaceRoot, environmentLabel: environmentName,
                                                 previousRows: previous)
            let changed = await result.changedRows(from: list)
            guard !Task.isCancelled, let self else { return }
            renderTask = nil
            if interactingWithRows {
                deferredRefresh = true
            } else {
                apply(result, changed: changed, offline: snapshot.isCached)
                if newerShell { refresh() }
            }
        }
    }

    private func apply(_ result: SidebarList, changed: [SidebarList.Row], offline: Bool) {
        defer { revealSelectionIfReady() }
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
        let thread = positionForUpdate(reset: restoreTop, offline: { _ in offline }) { path in
            guard case .thread(let id) = source.itemIdentifier(for: path), let thread = old.threads[id] else { return nil }
            return (.init(machine: environmentID, thread: id), thread.updatedAt)
        } placement: { row in
            guard row.id.machine == environmentID else { return .removed }
            guard let thread = next.threads[row.id.thread] else { return .removed }
            return thread.updatedAt == row.updated ? .unchanged : .moved
        }

        let selection = selecting ? selectedRows(in: source) : []
        var snapshot = NSDiffableDataSourceSnapshot<Int, SidebarList.Row>()
        snapshot.appendSections([0])
        snapshot.appendItems(next.rows)
        let anchor = thread.map { (row: SidebarList.Row.thread($0.id.thread), delta: $0.delta) }
            ?? (restoreTop ? nil : firstSurvivingRow(in: source, next: snapshot))
        let top = -tableView.adjustedContentInset.top
        resetLayoutAnchor()
        if restoreTop || (old.showsEmptyState && anchor == nil) {
            tableView.contentOffset.y = top
            source.applySnapshotUsingReloadData(snapshot)
        } else {
            snapshot.reconfigureItems(changed.filter { source.indexPath(for: $0) != nil })
            source.apply(snapshot, animatingDifferences: false)
        }
        restoreSelection(selection, in: source)
        if let anchor, let path = source.indexPath(for: anchor.row) {
            restorePosition(path, delta: anchor.delta)
        }
        restoreTop = false
    }

    private func updateEmptyState() {
        guard list.showsEmptyState else {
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
            if canDraft && (!needsProject || canWrite) {
                empty.button.title = needsProject ? String(localized: "Add project") : String(localized: "New thread")
                empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.newThread() }
            }
        }
        tableView.backgroundView = UIContentUnavailableView(configuration: empty)
    }

    override func tableView(_ tableView: UITableView, didHighlightRowAt indexPath: IndexPath) {
        super.tableView(tableView, didHighlightRowAt: indexPath)
        guard case .thread(let id) = source.itemIdentifier(for: indexPath) else { return }
        preparePreview(id, on: owner)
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
            searchHeader.remember()
            owner?.openDraft(id)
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
        pendingReveal = nil
        filter.scope = .all
        filter.projectID = nil
        saveFilter()
        restoreTop = true
        updateButtons()
        searchRemote()
    }

    private func filterMenu() -> [UIMenuElement] {
        var items: [UIMenuElement] = []
        if (canWrite || canQueueTriage && !filter.archived), !list.threads.isEmpty {
            items.append(selectThreadsAction(in: source))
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
        options += filter.menus(project: project, rows: threadRowsAction(filter: filter)) { [weak self] edit in
            guard let self else { return }
            pendingReveal = nil
            let old = filter
            edit(&filter)
            saveFilter()
            if old.scope != filter.scope || old.order != filter.order || old.grouping != filter.grouping ||
                old.projectMatch != filter.projectMatch || old.workingSection != filter.workingSection {
                restoreTop = true
            }
            if old.scope != filter.scope || old.projectMatch != filter.projectMatch { updateButtons() }
            if old.projectMatch != filter.projectMatch { searchRemote() } else { refresh() }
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
        guard canDraft, let owner else { return }
        let projects = activeProjects
        if canWrite, !waitingForCatalog, scratchWorkspaceRoot == nil, drafts.isEmpty {
            if let project = projects.first(where: { $0.id == filter.projectID }) ?? (projects.count == 1 ? projects.first : nil) {
                onNewThread?(project)
                return
            }
            if projects.isEmpty {
                onNewProject?()
                return
            }
        }
        let page = MachineCompose(machines: [owner]) { [weak owner] _, action in
            if let owner { action(owner) }
        }
        picker = page
        let nav = UINavigationController(rootViewController: page)
        owner.placeSheet(nav)
        owner.present(nav, animated: true)
    }

    private func chooseProject(_ mode: SidebarProjects.Mode) {
        let picker = SidebarProjects(projects: shell?.projects ?? [], mode: mode, selectedID: filter.projectID)
        picker.onPick = { [weak self] project in
            guard let self, canWrite || mode == .filter else { return }
            if mode == .settings {
                if let project, shell?.projects.contains(where: { $0.id == project.id }) == true { onProjectSettings?(project) }
            } else if mode == .filter {
                filter.projectID = project?.id
                saveFilter()
                restoreTop = true
                updateButtons()
                searchRemote()
            }
        }
        let nav = UINavigationController(rootViewController: picker)
        nav.sheetPresentationController?.detents = [.medium(), .large()]
        nav.sheetPresentationController?.prefersGrabberVisible = true
        let presenter: UIViewController = splitViewController ?? self
        (presenter as? WorkspaceController)?.placeSheet(nav)
        presenter.present(nav, animated: true)
    }
}

private final class SidebarSource: UITableViewDiffableDataSource<Int, SidebarList.Row> {
    var canWrite = true

    override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool {
        if case .draft = itemIdentifier(for: indexPath) { return true }
        guard canWrite, case .thread = itemIdentifier(for: indexPath) else { return false }
        return true
    }
}

extension SidebarViewController {
    func projectMenu(_ id: String) -> UIContextMenuConfiguration? {
        guard let owner, canWrite, let project = owner.project(id), !project.isScratch(root: scratchWorkspaceRoot) else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self, weak owner] _ in
            guard let self, let owner, canWrite else { return nil }
            let settings = UIAction(title: String(localized: "Project settings"), image: UIImage(systemName: "folder.badge.gearshape")) { [weak self, weak owner] _ in
                guard let self, let owner, canWrite else { return }
                if let sessions = owner.sessions, sessions.active !== owner {
                    sessions.select(owner.environment.id) { target in
                        if target === owner { self.onProjectSettings?(project) }
                    }
                } else { onProjectSettings?(project) }
            }
            return UIMenu(children: [settings])
        }
    }

    private func thread(at path: IndexPath) -> ThreadSummary? {
        guard case .thread(let id) = source.itemIdentifier(for: path) else { return nil }
        return list.threads[id]
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        if !selecting, case .group(.project(let id)) = source.itemIdentifier(for: indexPath) {
            return projectMenu(id)
        }
        if !selecting, case .connection = source.itemIdentifier(for: indexPath), let routes = owner?.recoveryRoutes {
            return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in UIMenu(children: [routes]) }
        }
        guard !selecting, let thread = thread(at: indexPath) else { return nil }
        return UIContextMenuConfiguration(identifier: thread.id as NSString, previewProvider: nil) { [weak self] _ in
            self?.menu(for: thread)
        }
    }

    private func menu(for thread: ThreadSummary) -> UIMenu? {
        guard let owner else { return nil }
        var items = owner.threadActions(thread, from: self) { [weak self] in
            guard let self, let row = displayedShell.threads.first(where: { $0.id == thread.id })
                    ?? matches.first(where: { $0.id == thread.id }) else { return nil }
            return visibleThreads([row]).first
        }
        if let cancel = queuedAction(for: thread.id) { items.append(cancel) }
        else if canWrite || canTriageOffline(thread) {
            items.insert(selectThreadsAction(in: source, startingAt: .thread(thread.id)), at: 0)
            items += triageMenu([thread])
        }
        return UIMenu(children: items)
    }

    private func triageMenu(_ threads: [ThreadSummary]) -> [UIMenuElement] {
        SidebarTriage.menu(threads, catalog: owner?.catalog, from: self, offline: !canWrite) { [weak self] in
            self?.triage(threads, $0)
        }
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        if !selecting, case .draft(let id) = source.itemIdentifier(for: indexPath), let owner {
            return SavedDraft.discardSwipe(id, on: owner, from: self)
        }
        guard !selecting, let thread = thread(at: indexPath), canWrite || canTriageOffline(thread),
              !hasQueuedTriage(thread.id) else { return nil }
        return SidebarTriage.trailing(thread, catalog: owner?.catalog, from: self, offline: !canWrite) { [weak self] in self?.triage([thread], $0) }
    }

    override func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt indexPath: IndexPath) -> UISwipeActionsConfiguration? {
        guard canWrite, !selecting, let thread = thread(at: indexPath) else { return nil }
        let rename = UIContextualAction(style: .normal, title: String(localized: "Rename")) { [weak self] _, _, done in
            done(true)
            if let self { owner?.renameThread(thread, from: self) }
        }
        rename.image = UIImage(systemName: "pencil")
        rename.backgroundColor = .systemBlue
        return UISwipeActionsConfiguration(actions: [rename])
    }
}

extension SidebarViewController {
    private func triage(_ threads: [ThreadSummary], _ action: SidebarTriage) {
        endSelection()
        triage(threads, action, undo: undo)
    }

    @discardableResult
    func triage(_ threads: [ThreadSummary], _ action: SidebarTriage, undo: SidebarUndo, machine: String? = nil,
                group: SidebarUndo.Request? = nil,
                allowed: @escaping () -> Bool = { true }) -> Task<Void, Never>? {
        let request = group ?? undo.begin(action, machine: machine)
        if !canWrite {
            queue(request, for: threads, undo: undo)
            return nil
        }
        let changes = threads.map { SidebarUndo.Change(thread: $0, actions: [action]) }
        return applyChanges(changes, undoable: request, undo: undo, allowed: allowed)
    }

    func hasQueuedTriage(_ id: String) -> Bool { queued.contains { $0.threadID == id } }

    func queuedAction(for threadID: String) -> UIAction? {
        guard let item = queued.first(where: { $0.threadID == threadID }) else { return nil }
        return UIAction(title: String(localized: "Cancel") + " · " + item.intent.title,
                        image: UIImage(systemName: "xmark.circle"),
                        attributes: sendingTriage == item.commandID ? .disabled : []) { [weak self] _ in
            self?.removeQueued(item)
        }
    }

    var canQueueTriage: Bool {
        !canWrite && canDraft && !online && owner?.catalog?.supportsGuardedTriage != false
    }

    func canTriageOffline(_ thread: ThreadSummary) -> Bool {
        canQueueTriage && thread.archivedAt == nil
    }

    private func queue(_ request: SidebarUndo.Request, for threads: [ThreadSummary], undo: SidebarUndo) {
        guard canQueueTriage else { return }
        var known = Set(queued.map(\.threadID))
        let items = threads.compactMap { thread in
            known.insert(thread.id).inserted ? QueuedTriage(request.action, thread: thread) : nil
        }
        guard !items.isEmpty else { return }
        queued += items
        var pending = Set(items.map(\.commandID))
        let dismiss = undo.append(request) { [weak self] in
            guard let self, canDraft, !pending.isEmpty else { return nil }
            queued.removeAll { pending.contains($0.commandID) }
            for id in pending { dismissUndo[id] = nil }
            queueChanged()
            return nil
        }
        for item in items {
            dismissUndo[item.commandID] = {
                pending.remove(item.commandID)
                if pending.isEmpty { dismiss() }
            }
        }
        queueChanged()
    }

    private func removeQueued(_ item: QueuedTriage, missed reason: QueuedTriage.Notice.Reason? = nil) {
        guard item.commandID != sendingTriage, let i = queued.firstIndex(of: item) else { return }
        queued.remove(at: i)
        if let reason { missedActions.append(.init(item, reason: reason)) }
        dismissUndo.removeValue(forKey: item.commandID)?()
        queueChanged()
    }

    private func queueChanged() {
        QueuedTriage.save(queued, notices: missedActions, for: environmentID)
        owner?.updateConnectionActivity()
        refresh()
        if let owner { owner.sessions?.changed(owner) }
    }

    func dismissDeliveryNotice(_ notice: DeliveryNotice) {
        guard owner != nil, notice.machineID == environmentID, missedActions.first?.commandID == notice.commandID else { return }
        missedActions.removeFirst()
        queueChanged()
    }

    func deliverTriage() {
        guard !queued.isEmpty, delivery == nil, canWrite, let owner, owner.canOperate, owner.catalogReady, hasTagSettings,
              let socket = owner.socketID else { return }
        delivery = Task { [weak self, weak owner] in
            guard let self, let owner else { return }
            defer {
                sendingTriage = nil
                delivery = nil
                if owner.socketID != socket { deliverTriage() }
            }
            while !Task.isCancelled, let item = queued.first, owner.canOperate, owner.socketID == socket {
                do {
                    guard owner.catalog?.supportsGuardedTriage == true else {
                        removeQueued(item, missed: .incompatible)
                        continue
                    }
                    let latest = try await owner.data.versionedThread(item.threadID)
                    guard !Task.isCancelled, owner.canOperate, owner.socketID == socket else { return }
                    guard queued.first == item else { continue }
                    guard let command = item.command(for: latest.thread, sequence: latest.sequence),
                          !visibleThreads([latest.thread]).isEmpty else {
                        removeQueued(item, missed: .changed)
                        continue
                    }
                    dismissUndo.removeValue(forKey: item.commandID)?()
                    sendingTriage = item.commandID
                    try await owner.rpc.dispatchTriage(command, on: socket)
                } catch {
                    guard await owner.rpc.connectedSocketID == socket, !Task.isCancelled else { return }
                    guard queued.first == item else { continue }
                    let changed = (error as? RPCError)?.detail["_tag"] == "OrchestratorCommandPreviouslyRejectedError"
                    sendingTriage = nil
                    removeQueued(item, missed: changed ? .changed : .failed)
                    continue
                }
                guard !Task.isCancelled, self.owner === owner else { return }
                sendingTriage = nil
                removeQueued(item)
            }
        }
    }

    func removeSearchResults(_ ids: Set<String>) {
        // A retained message hit can put an archived or deleted thread back into the list.
        if filter.query.utf16.count >= 2 { searchRemote(afterArchive: ids) }
        onArchiveChange?(ids)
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
                if !archives.isEmpty { self?.removeSearchResults(archives) }
            }
            @MainActor func apply(_ batch: [SidebarUndo.Change], recording request: SidebarUndo.Request?) async {
                for change in batch {
                    if request?.undone == true { return }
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
            }
            await apply(changes, recording: request)
            if self?.canWrite == true, allowed(), let request, !restored.isEmpty {
                if request.undone {
                    // Undo arrived on a faster machine. Reverse the completed rows before later gestures.
                    await apply(restored, recording: nil)
                } else {
                    undo.append(request) { [weak self, weak undo, restored] in
                        guard let undo else { return nil }
                        return self?.applyChanges(restored, undoable: nil, undo: undo, allowed: allowed)
                    }
                }
            }
            undo.report(failures)
        }
        return triageTask
    }

    func updatePressure() {
        pressure.update()
    }

    var warning: HostPressure.Kind? { pressure.warning }

    func showPressure(from chat: ChatController) {
        guard let owner, owner.chat === chat, warning != nil else { return }
        pressure.show(machine: owner.environment.id, from: chat)
    }

    private func updateToolbar(animated: Bool = true) {
        toolbarItems = selecting ? selectionItems : undo.items ?? deliveryItems ?? pressure.toolbar(workspaceButtons)
        guard visible, navigationController?.topViewController === self else { return }
        navigationController?.setToolbarHidden(toolbarItems?.isEmpty != false, animated: animated)
    }
}
