import UIKit

final class MachinesViewController: ThreadListViewController {
    var onMachine: ((String) -> Void)?
    var onThread: ((String, ThreadDestination) -> Void)?
    var onCompose: (() -> Void)?

    private enum Row: Hashable {
        case thread(MachineInbox.ID)
        case notice(String)
        case heading(MachineInbox.Section)
        case draft(String)
        case older(loading: Bool)
    }

    private final class Source: UITableViewDiffableDataSource<MachineInbox.Section, Row> {
        var canEdit: ((MachineInbox.ID) -> Bool)?

        override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool {
            if case .draft = itemIdentifier(for: indexPath) { return true }
            guard case .thread(let id) = itemIdentifier(for: indexPath) else { return false }
            return canEdit?(id) == true
        }

        override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
            guard let group = sectionIdentifier(for: section) else { return nil }
            if case .project = group { return nil }
            if group == .settled || group == .snoozed { return nil }
            return group.title
        }
    }

    private weak var active: WorkspaceController?
    private lazy var pressure = HostPressureNotice(presenter: self, machines: { [weak self] in
        guard let self else { return [] }
        return machines.compactMap { self.feeds[$0]?.workspace }
    }, changed: { [weak self] in self?.updateToolbar() }, open: { [weak self] id, thread in
        self?.onThread?(id, thread)
    })
    private var machines: [String] = []
    private var feeds: [String: MachineFeed] = [:]
    private lazy var searchHeader = ThreadSearchHeader(id: "machines.search", placeholder: String(localized: "Search"))
    private var search: UISearchTextField { searchHeader.field }
    private let defaults: UserDefaults
    private var query = ""
    private var archived = false
    private var loadingOlder = false
    private var scope = SidebarFilter.Scope.all
    private var project: MachineInbox.ProjectSelection? {
        didSet {
            toolbarActions = nil
            defaults.set(project.flatMap { try? JSONEncoder().encode($0) }, forKey: "inbox.project")
        }
    }
    private var projectIDs: [String: String] = [:]
    private lazy var composeButton = WorkspaceBrand.compose { [weak self] in self?.onCompose?() }
    private let filterButton = UIBarButtonItem()
    private var displayedScope: String?
    private var filtered: Bool { project != nil || scope != .all || archived }
    private var listedMachines: [String] { project == nil ? machines : machines.filter { projectIDs[$0] != nil } }
    private var visible = false
    private var searchOnAppear = false
    private var restoreTop = true
    private var pendingJump: Int?
    private var collapsed: Set<MachineInbox.Section> = [.snoozed, .settled]
    private var displayedCollapsed = Set<MachineInbox.Section>()
    private static let sharedTools: [WorkspaceAction] = [.pulls, .issues, .triage, .workflows, .schedules, .usage]
    private var toolbarActions: [WorkspaceAction]?
    private var shortcuts: [UIBarButtonItem] = []
    private lazy var undo = SidebarUndo(presenter: self) { [weak self] in self?.updateToolbar() }
    private var display = MachineInbox.Display()
    private var notices: [String: String] = [:]
    private var rendering: Task<Void, Never>?

    private lazy var source = Source(tableView: tableView) { [weak self] table, path, row in
        guard let self else { return nil }
        switch row {
        case .heading(let section):
            let cell = table.dequeueReusableCell(withIdentifier: "thread", for: path) as! SidebarCell
            let count = (display.sections[section]?.count ?? 0) + (display.draftIDs[section]?.count ?? 0)
            guard case .project(let machine, let id) = section, let heading = display.projects[section] else {
                cell.heading(section.title, count: count, collapsed: isCollapsed(section), project: false, create: nil)
                return cell
            }
            var create: (() -> Void)?
            if heading.canCreate, let workspace = feeds[machine]?.workspace, workspace.sidebar.canDraft {
                create = { [weak self, weak workspace] in
                    guard let self, !selecting else { return }
                    search.resignFirstResponder()
                    active?.sessions?.select(machine) { target in
                        guard target === workspace, target.sidebar.canDraft, let project = target.project(id),
                              project.raw["archivedAt"] == .null, !project.isScratch(root: target.sidebar.scratchWorkspaceRoot) else { return }
                        target.startFreshDraft(project)
                    }
                }
            }
            let name = heading.offline ? heading.machine + " · " + String(localized: "Offline") : heading.machine
            cell.heading(heading.title, machine: name, count: count, collapsed: isCollapsed(section), project: true, create: create)
            return cell
        case .draft(let id):
            let cell = table.dequeueReusableCell(withIdentifier: "thread", for: path) as! SidebarCell
            if let draft = display.drafts[id] { cell.show(draft.label) }
            return cell
        case .thread(let id):
            let cell = table.dequeueReusableCell(withIdentifier: "thread", for: path) as! SidebarCell
            if let entry = display.entries[id] {
                cell.show(entry.label, id: id)
                pressure.mark(cell)
            }
            return cell
        case .older(let loading):
            let cell = table.dequeueReusableCell(withIdentifier: "thread", for: path) as! SidebarCell
            cell.action(loading ? String(localized: "Loading older threads…") : String(localized: "Load older threads"),
                        symbol: "arrow.down.circle", color: .tintColor)
            if loading { cell.accessibilityTraits.insert(.notEnabled) }
            return cell
        case .notice(let id):
            let cell = table.dequeueReusableCell(withIdentifier: "machine", for: path)
            var content = UIListContentConfiguration.subtitleCell()
            content.text = feeds[id]?.name
            content.secondaryText = notices[id]
            content.secondaryTextProperties.numberOfLines = 2
            content.secondaryTextProperties.color = .secondaryLabel
            content.image = UIImage(named: "t3-monitor")
            content.imageProperties.tintColor = .secondaryLabel
            cell.contentConfiguration = content
            let actionable = feeds[id]?.canRetry == true
            cell.accessoryView = actionable ? UIImageView(image: UIImage(systemName: "arrow.clockwise")) : nil
            cell.selectionStyle = actionable ? .default : .none
            cell.accessibilityTraits = actionable ? .button : .staticText
            cell.accessibilityHint = actionable ? String(localized: "Try again") : nil
            return cell
        }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        scope = defaults.string(forKey: "inbox.scope").flatMap(SidebarFilter.Scope.init(rawValue:)) ?? .all
        project = defaults.data(forKey: "inbox.project").flatMap { try? JSONDecoder().decode(MachineInbox.ProjectSelection.self, from: $0) }
        super.init(style: .plain)
        if scope == .snoozed { collapsed.remove(.snoozed) }
        if scope == .settled { collapsed.remove(.settled) }
    }
    required init?(coder: NSCoder) { fatalError() }
    deinit { rendering?.cancel() }

    func configure(active: WorkspaceController, machines: [WorkspaceController]) {
        if self.active !== active {
            // Shared shortcuts look up the current machine when tapped. Others capture their owner.
            if toolbarActions?.contains(where: { !Self.sharedTools.contains($0) }) == true { toolbarActions = nil }
            pendingReveal = nil
        }
        self.active = active
        pendingJump = nil
        let environments = machines.map(\.environment)
        self.machines = environments.map(\.id)
        var next: [String: MachineFeed] = [:]
        for machine in machines {
            let id = machine.environment.id
            let name = MachineInbox.name(machine.environment, among: environments)
            if let feed = feeds[id], feed.workspace === machine, feed.name == name {
                next[id] = feed
            } else {
                next[id] = MachineFeed(workspace: machine, name: name) { [weak self] in self?.refresh() }
            }
        }
        if selecting, feeds.contains(where: { next[$0.key]?.workspace !== $0.value.workspace }) { endSelection() }
        feeds = next
        updatePressure()
        if let project, feeds[project.machine] == nil { self.project = nil }
        if visible { updateAll() }
    }

    func machineChanged(_ machine: WorkspaceController) {
        guard visible || pendingJump != nil, let feed = feeds[machine.environment.id], feed.workspace === machine else { return }
        updateDeliveryNotice()
        if let project, project.match != nil, selectedProjects() != projectIDs { updateAll(); return }
        guard project == nil || projectIDs[machine.environment.id] != nil else { return }
        if project?.machine == machine.environment.id, machine.shellReady {
            updateFilterTitle()
            if project == nil { filtersChanged(); return }
        }
        feed.update(filter(for: machine.environment.id))
        if active === machine {
            selectCurrent()
            revealSelectionIfReady()
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        updateFilterTitle()
        clearsSelectionOnViewWillAppear = false
        tableView.accessibilityIdentifier = "machines.threads"
        tableView.backgroundColor = .black
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 60
        tableView.prepareForFloatingToolbar()
        tableView.keyboardDismissMode = .interactive
        tableView.register(SidebarCell.self, forCellReuseIdentifier: "thread")
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "machine")
        source.canEdit = { [weak self] id in self?.canSelect(id) == true }
        tableView.dataSource = source
        // The shared inbox reappears on the new machine before the chat opens.
        // Dictation can try to restore the previous search field in that gap.
        searchHeader.canFocus = { [weak self] in
            self?.visible == true && self?.active?.inboxDestination == nil
        }
        searchHeader.onChange = { [weak self] text, typing in self?.searchChanged(text, typing: typing) }
        tableView.tableHeaderView = searchHeader
        filterButton.accessibilityLabel = String(localized: "Filter")
        filterButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
            complete(self?.filters() ?? [])
        }])
        navigationItem.rightBarButtonItems = [composeButton, filterButton]
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (page: MachinesViewController, _) in
            page.displayedScope = nil
            page.updateFilterTitle()
        }
    }

    private func updateFilterTitle() {
        var selected: String?
        if let project, let machine = feeds[project.machine]?.workspace {
            if let row = machine.sidebar.displayedShell.projects.first(where: { $0.id == project.id && $0.raw["archivedAt"] == .null }) {
                selected = row.sidebarGroup(project.match).name
            } else if machine.shellReady { self.project = nil }
            else { selected = feeds[project.machine]?.name }
        }
        let status = archived ? String(localized: "Archived") : scope == .all ? nil : scope.title
        let title = [selected, status].compactMap { $0 }.joined(separator: " · ")
        guard !selecting, displayedScope != title else { return }
        displayedScope = title
        filterButton.image = UIImage(systemName: filtered ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
        filterButton.accessibilityValue = filtered ? title : scope.title
        navigationItem.leftBarButtonItem = WorkspaceBrand.menu(scope: title.isEmpty ? String(localized: "All machines") : title) { [weak self] in
            guard let self, let active else { return [] }
            let choices = machineActions()
            let machines = UIMenu(title: String(localized: "Filter by machine"), image: UIImage(named: "t3-monitor"),
                                  options: choices.count <= 2 ? .displayInline : [], children: choices)
            return [machines] + active.destinations(workspaceTools: tools(Self.sharedTools)).children
        }
    }

    private func filters() -> [UIMenuElement] {
        let scopes = SidebarFilter.Scope.allCases.map { item in
            UIAction(title: item.title, state: !archived && scope == item ? .on : .off) { [weak self] _ in
                self?.archived = false
                self?.scope = item
                self?.filtersChanged()
            }
        }
        var projects: [UIMenuElement] = [UIAction(title: String(localized: "All projects"),
                                                 state: project == nil ? .on : .off) { [weak self] _ in
            self?.project = nil
            self?.filtersChanged()
        }]
        for id in machines {
            guard let feed = feeds[id], let workspace = feed.workspace,
                  workspace.environment.permissions.contains("orchestration:read") else { continue }
            let rows = workspace.sidebar.displayedShell.projects.filter { $0.raw["archivedAt"] == .null }
            guard !rows.isEmpty else { continue }
            let selected = project?.machine == id ? project?.id : nil
            projects.append(SidebarProjects.filterAction(machine: feed.name, projects: rows, selectedID: selected) { [weak self] nav in
                self?.active?.placeSheet(nav)
                self?.present(nav, animated: true)
            } pick: { [weak self, weak feed] row in
                guard let self, let feed, feeds[id] === feed else { return }
                project = row.map { .init(machine: id, id: $0.id) }
                filtersChanged()
            })
        }
        var result: [UIMenuElement] = []
        if display.entries.keys.contains(where: { source.indexPath(for: .thread($0)) != nil && canSelect($0) }) {
            result.append(selectThreadsAction(in: source))
        }
        result.append(UIMenu(title: String(localized: "Filter by project"), image: UIImage(systemName: "folder"), children: projects))
        if let project, let row = feeds[project.machine]?.workspace?.project(project.id),
           case .repository = row.sidebarGroup(.repository).group {
            let choices: [(SidebarFilter.ProjectMatch?, String)] = [
                (nil, String(localized: "This project only")), (.repository, String(localized: "Same repository")),
                (.repositoryPath, String(localized: "Same repository path"))
            ]
            result.append(UIMenu(title: String(localized: "Include projects"), image: UIImage(systemName: "square.stack.3d.up"),
                                 options: .singleSelection, children: choices.map { match, title in
                UIAction(title: title, state: project.match == match ? .on : .off) { [weak self] _ in
                    self?.project?.match = match
                    self?.filtersChanged()
                }
            }))
        }
        result.append(UIMenu(options: [.displayInline, .singleSelection], children: scopes))
        result.append(UIAction(title: String(localized: "Archived threads"), image: UIImage(systemName: "archivebox"),
                               state: archived ? .on : .off) { [weak self] _ in
            self?.archived.toggle()
            self?.filtersChanged()
        })
        if filtered {
            result.append(UIAction(title: String(localized: "Show all threads"), image: UIImage(systemName: "xmark.circle")) { [weak self] _ in
                self?.clearFilters()
            })
        }
        return result
    }

    private func clearFilters() {
        archived = false
        project = nil
        scope = .all
        search.text = nil
        query = ""
        filtersChanged()
    }

    private func filtersChanged() {
        pendingReveal = nil
        endSelection()
        defaults.set(scope.rawValue, forKey: "inbox.scope")
        if scope == .snoozed { collapsed.remove(.snoozed) }
        if scope == .settled { collapsed.remove(.settled) }
        restoreTop = true
        updateAll()
    }

    private func machineActions() -> [UIAction] {
        machines.compactMap { id in
            guard let feed = feeds[id], let workspace = feed.workspace else { return nil }
            let icon = workspace.environment.isCloud ? UIImage(systemName: "cloud") : UIImage(named: "t3-monitor")
            let action = UIAction(title: feed.name, image: icon) { [weak self] _ in
                self?.onMachine?(id)
            }
            action.subtitle = workspace.sidebar.statusMessage
            return action
        }
    }

    func updateButtons() {
        guard isViewLoaded, active != nil else { return }
        composeButton.isEnabled = feeds.values.contains { $0.workspace?.canWrite == true }
        let available = Set(listedMachines.flatMap { feeds[$0]?.workspace?.availableActions ?? [] })
        let actions = WorkspaceToolbar().visible.filter { $0 != .machines && available.contains($0) }
        guard toolbarActions != actions else { return }
        toolbarActions = actions
        shortcuts = SidebarToolbar.items(tools(actions))
        updateToolbar()
    }

    private func tools(_ actions: [WorkspaceAction]) -> [UIMenuElement] {
        guard let active else { return [] }
        let hosts = listedMachines
        return actions.compactMap { action in
            if Self.sharedTools.contains(action) {
                guard hosts.contains(where: { feeds[$0]?.workspace?.availableActions.contains(action) == true }) else { return nil }
                let label = action.label
                let icon = UIImage.workspaceIcon(label.symbol)
                if action == .usage {
                    return UIAction(title: label.title, image: icon) { [weak self] _ in
                        guard let self else { return }
                        self.active?.showUsage(across: listedMachines.compactMap { self.feeds[$0]?.workspace })
                    }
                }
                if action == .workflows {
                    return UIAction(title: label.title, image: icon) { [weak self] _ in
                        guard let self, let owner = self.active else { return }
                        let machines = listedMachines.compactMap { self.feeds[$0]?.workspace }.filter {
                            $0.environment.permissions.contains("orchestration:read")
                        }
                        if !machines.isEmpty { owner.showInspector(owner.workflows(across: machines)) }
                    }
                }
                if action == .pulls || action == .issues {
                    return UIAction(title: label.title, image: icon) { [weak self] _ in
                        self?.showReviews(issues: action == .issues)
                    }
                }
                if let project, project.match == nil {
                    return UIAction(title: label.title, image: icon) { [weak self] _ in
                        guard self?.project == project else { return }
                        self?.run(action, on: project.machine)
                    }
                }
                return UIMenu(title: label.title, image: icon, children: [UIDeferredMenuElement.uncached { [weak self] done in
                    guard let self else { done([]); return }
                    done(listedMachines.compactMap { id in
                        guard let feed = self.feeds[id], feed.workspace?.availableActions.contains(action) == true else { return nil }
                        return UIAction(title: feed.name, image: UIImage(named: "t3-monitor")) { [weak self, weak feed] _ in
                            guard let self, let feed, feeds[id] === feed, listedMachines.contains(id) else { return }
                            run(action, on: id)
                        }
                    })
                }])
            }
            return active.menuActions([action]).first
        }
    }

    private func showReviews(issues: Bool) {
        guard let active else { return }
        let sources = machines.compactMap { id -> ReviewSource? in
            guard let feed = feeds[id], let machine = feed.workspace,
                  machine.environment.permissions.contains("orchestration:read") else { return nil }
            return ReviewSource(rpc: machine.rpc, environment: machine.environment, projectIDs: nil,
                                name: feed.name)
        }
        guard !sources.isEmpty else { return }
        let reviews = ReviewViewController(sources: sources, project: project, showIssues: issues,
                                           paired: active.sessions.map { Set($0.saved.map(\.id)) })
        reviews.projects = { [weak self] id in
            self?.feeds[id]?.workspace?.sidebar.displayedShell.projects.filter { $0.raw["archivedAt"] == .null } ?? []
        }
        active.showInspector(reviews)
    }

    private func run(_ action: WorkspaceAction, on id: String) {
        guard let target = feeds[id]?.workspace else { return }
        active?.sessions?.select(id) { [weak target] machine in
            guard target === machine, machine.availableActions.contains(action) else { return }
            machine.run(action)
        }
    }

    func updatePressure() {
        guard isViewLoaded else { return }
        pressure.update()
    }

    private func updateToolbar() {
        let items = selecting ? selectionItems : undo.items ?? deliveryItems ?? pressure.toolbar(shortcuts)
        if toolbarItems != items { toolbarItems = items }
        if visible { navigationController?.setToolbarHidden(toolbarItems?.isEmpty != false, animated: false) }
    }

    private func updateDeliveryNotice() {
        let notice = machines.lazy.compactMap { [self] id -> DeliveryNotice? in
            guard let feed = feeds[id] else { return nil }
            return feed.workspace?.sidebar.deliveryNotice(on: feed.name)
        }.first
        if setDeliveryNotice(notice, dismiss: { [weak self] in self?.feeds[$0.machineID]?.workspace?.sidebar.dismissDeliveryNotice($0) }) {
            updateToolbar()
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        updatePressure()
        updateToolbar()
        if transitionCoordinator?.isInteractive == true { visible = false; return }
        updateAll()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !visible { visible = true; updateAll() }
        if searchOnAppear { focusSearch() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        pendingJump = nil
        navigationController?.setToolbarHidden(true, animated: animated)
        pause()
    }

    private func pause() {
        rendering?.cancel()
        rendering = nil
        for feed in feeds.values { feed.pause() }
    }

    private func selectedProjects() -> [String: String] {
        guard let project else { return [:] }
        guard project.match != nil else { return [project.machine: project.id] }
        return project.projects(in: feeds.compactMapValues { feed in
            guard let workspace = feed.workspace, workspace.environment.permissions.contains("orchestration:read") else { return nil }
            return workspace.sidebar.displayedShell.projects
        })
    }

    private func filter(for id: String) -> SidebarFilter {
        SidebarFilter(query: query, archived: archived, projectID: projectIDs[id], projectMatch: project?.match,
                      grouping: .project, scope: scope)
    }

    private func updateAll(typing: Bool = false) {
        updateDeliveryNotice()
        updateFilterTitle()
        projectIDs = selectedProjects()
        updateButtons()
        for (id, feed) in feeds {
            if project != nil && projectIDs[id] == nil { feed.pause() }
            else { feed.update(filter(for: id), typing: typing) }
        }
        // A feed can request a refresh before its neighbors receive the new search.
        rendering?.cancel()
        rendering = nil
        refresh()
        selectCurrent()
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(title: String(localized: "Search threads"), action: #selector(focusSearch),
                      input: "f", modifierFlags: .command)]
    }

    @objc func focusSearch() {
        pendingReveal = nil
        searchOnAppear = !visible || viewIfLoaded?.window == nil
        guard !searchOnAppear else { return }
        endSelection()
        tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        searchOnAppear = !search.becomeFirstResponder()
    }

    func jumpToThread(at index: Int) {
        pendingReveal = nil
        guard index >= 0 else { return }
        if visible { jump(index) }
        else {
            loadViewIfNeeded()
            pendingJump = index
            updateAll()
        }
    }

    private func jump(_ index: Int) {
        let ids = source.snapshot().itemIdentifiers.compactMap { row -> MachineInbox.ID? in
            guard case .thread(let id) = row else { return nil }
            return id
        }
        guard ids.indices.contains(index) else { return }
        endSelection()
        let id = ids[index]
        if visible, let path = source.indexPath(for: .thread(id)) {
            tableView.scrollToRow(at: path, at: .none, animated: false)
        }
        open(id)
    }

    private func searchChanged(_ next: String, typing: Bool) {
        guard next != query else { return }
        pendingReveal = nil
        query = next
        restoreTop = true
        updateAll(typing: typing)
    }

    override func refresh() {
        guard visible || pendingJump != nil else { return }
        // Keep the old list until each included machine has applied the new filter.
        guard !listedMachines.contains(where: { feeds[$0]?.changingFilter == true }) else { return }
        guard rendering == nil, !interactingWithRows else { deferredRefresh = true; return }
        deferredRefresh = false
        let slices = listedMachines.sorted().compactMap { feeds[$0]?.inbox }
        rendering = Task { [weak self, display] in
            let result = await display.replacing(with: slices)
            guard !Task.isCancelled, let self else { return }
            rendering = nil
            if interactingWithRows { deferredRefresh = true; return }
            apply(result.next, moved: result.moved, changed: result.changed)
            if deferredRefresh { refresh() }
            else if let index = pendingJump, !feeds.values.contains(where: \.isRendering) {
                pendingJump = nil
                if !visible { pause() }
                jump(index)
            }
        }
    }

    private func isCollapsed(_ section: MachineInbox.Section) -> Bool {
        if case .project(let machine, let id) = section {
            return feeds[machine]?.workspace?.sidebar.isCollapsed(.project(id)) == true
        }
        return collapsed.contains(section)
    }

    private func apply(_ fresh: MachineInbox.Display, moved: Bool, changed: [MachineInbox.ID]) {
        defer { revealSelectionIfReady() }
        var status: [String: String] = [:]
        for id in listedMachines { status[id] = feeds[id]?.notice }
        let loading = fresh.olderMachines.contains { feeds[$0]?.loadingOlder == true }
        let hidden = Set(fresh.order.filter(isCollapsed))
        guard moved || !changed.isEmpty || notices != status || displayedCollapsed != hidden || restoreTop || loading != loadingOlder else {
            display = fresh
            return
        }
        var next = NSDiffableDataSourceSnapshot<MachineInbox.Section, Row>()
        var updates = changed.map(Row.thread)
        for section in fresh.order {
            guard let ids = fresh.sections[section] else { continue }
            next.appendSections([section])
            if fresh.projects[section] != nil || section == .settled || section == .snoozed {
                next.appendItems([.heading(section)], toSection: section)
                if display.projects[section] != fresh.projects[section] ||
                    display.sections[section]?.count != ids.count || display.draftIDs[section]?.count != fresh.draftIDs[section]?.count ||
                    displayedCollapsed.contains(section) != hidden.contains(section) {
                    updates.append(.heading(section))
                }
                if hidden.contains(section) { continue }
            }
            for id in fresh.draftIDs[section] ?? [] {
                next.appendItems([.draft(id)], toSection: section)
                if display.drafts[id] != fresh.drafts[id] { updates.append(.draft(id)) }
            }
            next.appendItems(ids.map(Row.thread), toSection: section)
            if section == .settled, !fresh.olderMachines.isEmpty {
                next.appendItems([.older(loading: loading)], toSection: section)
            }
        }
        if !status.isEmpty {
            next.appendSections([.machines])
            for id in machines where status[id] != nil {
                next.appendItems([.notice(id)], toSection: .machines)
                if notices[id] != nil, notices[id] != status[id] { updates.append(.notice(id)) }
            }
        }

        // Anchor a quiet row when a reply moves another machine's conversation to the top.
        let top = -tableView.adjustedContentInset.top
        let offset = tableView.contentOffset.y
        let viewport = tableView.bounds.inset(by: tableView.adjustedContentInset)
        let selected = revealedSelection != nil && revealedSelection == active?.recentChatID && !selecting &&
            !interactingWithRows && allowsSelectionReveal && active?.displayMode == .oneBesideSecondary
            ? tableView.indexPathForSelectedRow : nil
        let anchors = tableView.indexPathsForVisibleRows?.compactMap { path -> (row: Row, delta: CGFloat, stable: Bool, current: Bool)? in
            guard let row = source.itemIdentifier(for: path), case .thread(let id) = row,
                  let entry = fresh.entries[id] else { return nil }
            let old = display.entries[id]
            let frame = tableView.rectForRow(at: path)
            let current = path == selected && id.machine == active?.environment.id && id.thread == active?.chat?.threadID &&
                frame.minY >= viewport.minY && frame.maxY <= viewport.maxY
            return (row, frame.minY - offset, entry.section == old?.section && entry.updated == old?.updated, current)
        } ?? []
        let selection = selecting ? selectedRows(in: source) : []
        notices = status
        loadingOlder = loading
        displayedCollapsed = hidden
        display = fresh
        if restoreTop {
            // A diff can re-anchor an old result after the offset was reset.
            tableView.contentOffset.y = top
            source.applySnapshotUsingReloadData(next)
        } else {
            next.reconfigureItems(updates.filter { next.indexOfItem($0) != nil && source.indexPath(for: $0) != nil })
            source.apply(next, animatingDifferences: false)
        }
        restoreSelection(selection, in: source)
        if next.numberOfItems == 0 && filtered {
            var config = UIContentUnavailableConfiguration.empty()
            config.text = archived && query.isEmpty ? String(localized: "No archived threads") : String(localized: "No matching threads")
            config.button.title = String(localized: "Show all threads")
            config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.clearFilters() }
            tableView.backgroundView = UIContentUnavailableView(configuration: config)
        } else if next.numberOfItems == 0 {
            let label = UILabel()
            label.font = .preferredFont(forTextStyle: .body)
            label.adjustsFontForContentSizeCategory = true
            label.textColor = .secondaryLabel
            label.text = query.isEmpty ? String(localized: "No active threads") : String(localized: "No matching threads")
            label.textAlignment = .center
            label.numberOfLines = 0
            tableView.backgroundView = label
        } else { tableView.backgroundView = nil }
        // Keep the visible conversation at the same height when a neighboring machine fills in.
        let selectedAnchor = anchors.first { $0.current && $0.stable }
        if !restoreTop, offset > top + 1 || selectedAnchor != nil,
           let anchor = selectedAnchor ?? anchors.first(where: \.stable) ?? anchors.first,
           let path = source.indexPath(for: anchor.row) {
            tableView.layoutIfNeeded()
            let bottom = tableView.contentSize.height + tableView.adjustedContentInset.bottom - tableView.bounds.height
            let target = max(top, min(bottom, tableView.rectForRow(at: path).minY - anchor.delta))
            if abs(target - tableView.contentOffset.y) > 0.5 { tableView.contentOffset.y = target }
        }
        restoreTop = false
    }

    override var allowsSelectionReveal: Bool { visible && !filtered && query.isEmpty && !search.isFirstResponder }

    override var loadingRows: Bool {
        rendering != nil || feeds.values.contains { $0.isRendering || $0.workspace?.waitingForInitialShell == true }
    }

    override func selectCurrent() {
        guard !selecting else { return }
        let selected = active.flatMap { workspace -> Row? in
            guard !workspace.isCollapsed, let chat = workspace.chat else { return nil }
            if let thread = chat.threadID {
                let machine = workspace.environment.id
                if pendingReveal != nil {
                    // The displayed snapshot can outlive a permission, tag or shell change.
                    guard let feed = feeds[machine], feed.workspace === workspace,
                          workspace.environment.permissions.contains("orchestration:read"), feed.thread(thread) != nil else { return nil }
                }
                return .thread(.init(machine: machine, thread: thread))
            }
            return .draft(chat.draftID)
        }
        let path = selected.flatMap { source.indexPath(for: $0) }
        if tableView.indexPathForSelectedRow != path {
            tableView.selectRow(at: path, animated: false, scrollPosition: .none)
        }
    }

    override func tableView(_ tableView: UITableView, didHighlightRowAt indexPath: IndexPath) {
        super.tableView(tableView, didHighlightRowAt: indexPath)
        guard case .thread(let id) = source.itemIdentifier(for: indexPath) else { return }
        preparePreview(id.thread, on: feeds[id.machine]?.workspace)
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        if selecting { updateSelectionButtons(); return }
        switch source.itemIdentifier(for: path) {
        case .heading(let section):
            if case .project(let machine, let id) = section {
                feeds[machine]?.workspace?.sidebar.toggleCollapsed(.project(id))
            } else if !collapsed.insert(section).inserted { collapsed.remove(section) }
            apply(display, moved: true, changed: [])
        case .draft(let id):
            guard let draft = display.drafts[id] else { return }
            searchHeader.remember()
            search.resignFirstResponder()
            active?.sessions?.select(draft.machine) { workspace in
                workspace.openDraft(id)
            }
        case .thread(let id): open(id)
        case .older(let loading):
            tableView.deselectRow(at: path, animated: false)
            if !loading {
                for id in display.olderMachines where listedMachines.contains(id) { feeds[id]?.loadPage() }
            }
        case .notice(let id):
            selectCurrent()
            feeds[id]?.actOnNotice()
        case nil: break
        }
    }

    private func open(_ id: MachineInbox.ID) {
        guard let feed = feeds[id.machine], let entry = display.entries[id],
              feed.thread(id.thread) != nil else { return }
        searchHeader.remember()
        search.resignFirstResponder()
        onThread?(id.machine, ThreadDestination(id: id.thread, search: entry.search))
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt path: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        if !selecting, case .heading(.project(let machine, let id)) = source.itemIdentifier(for: path) {
            return feeds[machine]?.workspace?.sidebar.projectMenu(id)
        }
        if !selecting, case .notice(let id) = source.itemIdentifier(for: path), let routes = feeds[id]?.workspace?.recoveryRoutes {
            return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in UIMenu(children: [routes]) }
        }
        guard !selecting, case .thread(let id) = source.itemIdentifier(for: path), let feed = feeds[id.machine] else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self, weak feed] _ in
            guard let self, let feed, feeds[id.machine] === feed else { return nil }
            return threadMenu(id, feed: feed)
        }
    }

    private func threadMenu(_ id: MachineInbox.ID, feed: MachineFeed) -> UIMenu? {
        guard display.entries[id] != nil, let workspace = feed.workspace, let thread = feed.thread(id.thread) else { return nil }
        let machine = UIAction(title: feed.name, image: UIImage(systemName: "desktopcomputer")) { [weak self] _ in
            self?.onMachine?(id.machine)
        }
        var items: [UIMenuElement] = [machine]
        if canSelect(id) { items.insert(selectThreadsAction(in: source, startingAt: .thread(id)), at: 0) }
        items += workspace.threadActions(thread, from: self) { [weak self, weak feed] in
            guard let self, let feed, feeds[id.machine] === feed else { return nil }
            return feed.thread(id.thread)
        }
        if let cancel = workspace.sidebar.queuedAction(for: id.thread) { items.append(cancel) }
        else if canEdit(id) || workspace.sidebar.canTriageOffline(thread) {
            let actions = SidebarTriage.menu([thread], catalog: workspace.catalog, from: self,
                                            offline: !canEdit(id), perform: triage(id, feed: feed))
            items.append(UIMenu(options: .displayInline, children: actions))
        }
        return UIMenu(children: items)
    }

    private func canEdit(_ id: MachineInbox.ID) -> Bool {
        guard display.entries[id]?.cached == false, let workspace = feeds[id.machine]?.workspace else { return false }
        return MachineFeed.canEdit(workspace)
    }

    private func canSelect(_ id: MachineInbox.ID) -> Bool {
        guard let workspace = feeds[id.machine]?.workspace, !workspace.sidebar.hasQueuedTriage(id.thread) else { return false }
        return canEdit(id) || (!archived && workspace.sidebar.canQueueTriage)
    }

    override func canSelectThread(at path: IndexPath) -> Bool {
        guard case .thread(let id) = source.itemIdentifier(for: path) else { return false }
        return canSelect(id)
    }

    override func selectionModeChanged() {
        if !selecting {
            displayedScope = nil
            updateFilterTitle()
            navigationItem.rightBarButtonItems = [composeButton, filterButton]
        }
        updateToolbar()
    }

    private struct Selection {
        let feed: MachineFeed
        let threads: [ThreadSummary]
        let offline: Bool
    }

    private func selection(_ rows: [Row]) -> [Selection] {
        var ids: [String: Set<String>] = [:]
        for row in rows {
            guard case .thread(let id) = row, canSelect(id) else { return [] }
            ids[id.machine, default: []].insert(id.thread)
        }
        var groups: [Selection] = []
        for machine in listedMachines {
            guard let keys = ids.removeValue(forKey: machine) else { continue }
            guard let feed = feeds[machine], let workspace = feed.workspace,
                  workspace.sessions?.machine(machine) === workspace else { return [] }
            let threads = feed.threads(keys)
            guard threads.count == keys.count else { return [] }
            groups.append(Selection(feed: feed, threads: threads, offline: !workspace.sidebar.canWrite))
        }
        return ids.isEmpty ? groups : []
    }

    override func selectionActions() -> [UIMenuElement] {
        guard selecting else { return [] }
        let rows = selectedRows(in: source)
        let groups = selection(rows)
        let offline = groups.contains(where: \.offline)
        // Only offer actions that all selected machines can perform.
        return SidebarTriage.menu(groups.flatMap(\.threads), catalog: groups.first?.feed.workspace?.catalog,
                                  from: self, offline: offline) { [weak self] action in
            guard let self, selecting else { return }
            let current = selection(rows)
            guard Set(rows) == Set(selectedRows(in: source)), current.count == groups.count,
                  zip(current, groups).allSatisfy({ latest, original in
                      latest.feed === original.feed && latest.offline == original.offline &&
                          action.stillApplies(to: latest.threads, from: original.threads)
                  }) else {
                undo.report([String(localized: "The machine status changed. Check the thread before trying again.")])
                return
            }
            endSelection()
            let request = undo.begin(action, machine: current.count == 1 ? current.first?.feed.name : nil)
            for group in current {
                guard let workspace = group.feed.workspace else { continue }
                workspace.sidebar.triage(group.threads, action, undo: undo, group: request) { [weak workspace] in
                    guard let workspace else { return false }
                    return MachineFeed.canEdit(workspace)
                }
            }
        }
    }

    private func triage(_ id: MachineInbox.ID, feed: MachineFeed) -> (SidebarTriage) -> Void {
        { [weak self, weak feed] action in
            guard let self, let feed, feeds[id.machine] === feed, let workspace = feed.workspace,
                  let thread = feed.thread(id.thread), canEdit(id) || workspace.sidebar.canTriageOffline(thread) else { return }
            workspace.sidebar.triage([thread], action, undo: undo, machine: feed.name) { [weak workspace] in
                guard let workspace else { return false }
                return MachineFeed.canEdit(workspace)
            }
        }
    }

    private func swipes(at path: IndexPath, leading: Bool) -> UISwipeActionsConfiguration? {
        guard !selecting, case .thread(let id) = source.itemIdentifier(for: path), let feed = feeds[id.machine],
              let workspace = feed.workspace, let thread = feed.thread(id.thread),
              !workspace.sidebar.hasQueuedTriage(thread.id) else { return nil }
        let live = canEdit(id)
        guard live || (!leading && workspace.sidebar.canTriageOffline(thread)) else { return nil }
        let perform = triage(id, feed: feed)
        return leading ? SidebarTriage.leading(thread, perform: perform) :
            SidebarTriage.trailing(thread, catalog: workspace.catalog, from: self, offline: !live, perform: perform)
    }

    override func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        swipes(at: path, leading: true)
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        if !selecting, case .draft(let id) = source.itemIdentifier(for: path),
           let draft = display.drafts[id], let workspace = feeds[draft.machine]?.workspace {
            return SavedDraft.discardSwipe(id, on: workspace, from: self)
        }
        return swipes(at: path, leading: false)
    }
}
