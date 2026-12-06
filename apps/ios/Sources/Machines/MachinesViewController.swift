import UIKit

final class MachinesViewController: UITableViewController, UITextFieldDelegate {
    var onMachine: ((String) -> Void)?
    var onThread: ((String, ThreadDestination) -> Void)?
    var onCompose: (() -> Void)?

    private enum Row: Hashable {
        case thread(MachineInbox.ID)
        case notice(String)
        case heading(MachineInbox.Section)
        case draft(String)
    }

    private final class Source: UITableViewDiffableDataSource<MachineInbox.Section, Row> {
        var canEdit: ((MachineInbox.ID) -> Bool)?

        override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool {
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
    private var machines: [String] = []
    private var feeds: [String: MachineFeed] = [:]
    private let search = UISearchTextField()
    private var query = ""
    private var visible = false
    private var searchOnAppear = false
    private var restoreTop = true
    private var pendingJump: Int?
    private var collapsed: Set<MachineInbox.Section> = [.snoozed, .settled]
    private var displayedCollapsed = Set<MachineInbox.Section>()
    private var toolbarActions: [WorkspaceAction]?
    private var shortcuts: [UIBarButtonItem] = []
    private lazy var undo = SidebarUndo(presenter: self) { [weak self] in self?.updateToolbar() }
    private var display = MachineInbox.Display()
    private var notices: [String: String] = [:]
    private var rendering: Task<Void, Never>?
    private var deferred = false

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
            if heading.canCreate, let workspace = feeds[machine]?.workspace, MachineFeed.canEdit(workspace) {
                create = { [weak self, weak workspace] in
                    self?.search.resignFirstResponder()
                    self?.active?.sessions?.select(machine) { target in
                        guard target === workspace, MachineFeed.canEdit(target), let project = target.project(id),
                              project.raw["archivedAt"] == .null, !project.isScratch(root: target.catalog?.scratchWorkspaceRoot) else { return }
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
            if let entry = display.entries[id] { cell.show(entry.label) }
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
            let retry = feeds[id]?.canRetry == true
            cell.accessoryView = retry ? UIImageView(image: UIImage(systemName: "arrow.clockwise")) : nil
            cell.selectionStyle = retry ? .default : .none
            cell.accessibilityTraits = retry ? .button : .staticText
            cell.accessibilityHint = retry ? String(localized: "Try again") : nil
            return cell
        }
    }

    init() { super.init(style: .plain) }
    required init?(coder: NSCoder) { fatalError() }
    deinit { rendering?.cancel() }

    func configure(active: WorkspaceController, machines: [WorkspaceController]) {
        if self.active !== active { toolbarActions = nil }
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
        feeds = next
        if visible { updateAll() }
    }

    func machineChanged(_ machine: WorkspaceController) {
        guard visible || pendingJump != nil, let feed = feeds[machine.environment.id], feed.workspace === machine else { return }
        feed.update(query: query)
        if active === machine { selectCurrent() }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        navigationItem.leftBarButtonItem = WorkspaceBrand.menu(scope: String(localized: "All machines")) { [weak self] in
            guard let self, let active else { return [] }
            let choices = machineActions()
            let machines = UIMenu(title: String(localized: "Filter by machine"), image: UIImage(named: "t3-monitor"),
                                  options: choices.count <= 2 ? .displayInline : [], children: choices)
            return [machines] + active.destinations().children
        }
        clearsSelectionOnViewWillAppear = false
        tableView.accessibilityIdentifier = "machines.threads"
        tableView.backgroundColor = .black
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 60
        tableView.prepareForFloatingToolbar()
        tableView.keyboardDismissMode = .interactive
        tableView.register(SidebarCell.self, forCellReuseIdentifier: "thread")
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "machine")
        source.canEdit = { [weak self] in self?.canEdit($0) == true }
        tableView.dataSource = source
        let header = UIView(frame: CGRect(x: 0, y: 0, width: tableView.bounds.width, height: 60))
        search.translatesAutoresizingMaskIntoConstraints = false
        search.accessibilityIdentifier = "machines.search"
        search.placeholder = String(localized: "Search")
        search.accessibilityLabel = String(localized: "Search threads and messages")
        search.autocapitalizationType = .none
        search.autocorrectionType = .no
        search.clearButtonMode = .whileEditing
        search.returnKeyType = .search
        search.delegate = self
        search.addTarget(self, action: #selector(searchChanged), for: .editingChanged)
        header.addSubview(search)
        NSLayoutConstraint.activate([
            search.leadingAnchor.constraint(equalTo: header.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            search.trailingAnchor.constraint(equalTo: header.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            search.centerYAnchor.constraint(equalTo: header.centerYAnchor),
            search.heightAnchor.constraint(equalToConstant: 44)
        ])
        tableView.tableHeaderView = header
        navigationItem.rightBarButtonItem = WorkspaceBrand.compose { [weak self] in self?.onCompose?() }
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
        guard isViewLoaded, let active else { return }
        navigationItem.rightBarButtonItem?.isEnabled = feeds.values.contains { $0.workspace?.canWrite == true }
        let available = active.availableActions
        let actions = WorkspaceToolbar().visible.filter { $0 != .machines && available.contains($0) }
        guard toolbarActions != actions else { return }
        toolbarActions = actions
        shortcuts = actions.isEmpty ? [] : SidebarToolbar.items(leading: active.menuActions(actions), trailing: [])
        updateToolbar()
    }

    private func updateToolbar() {
        toolbarItems = undo.items ?? shortcuts
        if visible { navigationController?.setToolbarHidden(toolbarItems?.isEmpty != false, animated: false) }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        updateToolbar()
        updateAll()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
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

    private func updateAll() {
        updateButtons()
        for feed in feeds.values { feed.update(query: query) }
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
        searchOnAppear = !visible || viewIfLoaded?.window == nil
        guard !searchOnAppear else { return }
        tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        searchOnAppear = !search.becomeFirstResponder()
    }

    func jumpToThread(at index: Int) {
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
        let id = ids[index]
        if visible, let path = source.indexPath(for: .thread(id)) {
            tableView.scrollToRow(at: path, at: .none, animated: false)
        }
        open(id)
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        return true
    }

    @objc private func searchChanged() {
        let next = search.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard next != query else { return }
        query = next
        restoreTop = true
        updateAll()
    }

    private func refresh() {
        guard visible || pendingJump != nil else { return }
        guard rendering == nil, !tableView.isDragging && !tableView.isDecelerating else { deferred = true; return }
        deferred = false
        let slices = machines.sorted().compactMap { feeds[$0]?.inbox }
        rendering = Task { [weak self, display] in
            let result = await display.replacing(with: slices)
            guard !Task.isCancelled, let self else { return }
            rendering = nil
            if tableView.isDragging || tableView.isDecelerating { deferred = true; return }
            apply(result.next, moved: result.moved, changed: result.changed)
            if deferred { refresh() }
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
        let status = feeds.compactMapValues(\.notice)
        let hidden = Set(fresh.order.filter(isCollapsed))
        guard moved || !changed.isEmpty || notices != status || displayedCollapsed != hidden || restoreTop else {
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
        let anchors = tableView.indexPathsForVisibleRows?.compactMap { path -> (row: Row, delta: CGFloat, stable: Bool)? in
            guard let row = source.itemIdentifier(for: path), case .thread(let id) = row,
                  let entry = fresh.entries[id] else { return nil }
            let old = display.entries[id]
            return (row, tableView.rectForRow(at: path).minY - offset, entry.section == old?.section && entry.updated == old?.updated)
        } ?? []
        notices = status
        displayedCollapsed = hidden
        display = fresh
        next.reconfigureItems(updates.filter { next.indexOfItem($0) != nil && source.indexPath(for: $0) != nil })
        source.apply(next, animatingDifferences: false)
        selectCurrent()
        if next.numberOfItems == 0 {
            let label = UILabel()
            label.font = .preferredFont(forTextStyle: .body)
            label.adjustsFontForContentSizeCategory = true
            label.textColor = .secondaryLabel
            label.text = query.isEmpty ? String(localized: "No active threads") : String(localized: "No matching threads")
            label.textAlignment = .center
            label.numberOfLines = 0
            tableView.backgroundView = label
        } else { tableView.backgroundView = nil }
        if restoreTop {
            tableView.contentOffset.y = top
            restoreTop = false
        } else if offset > top + 1, let anchor = anchors.first(where: \.stable) ?? anchors.first,
                  let path = source.indexPath(for: anchor.row) {
            tableView.layoutIfNeeded()
            let bottom = tableView.contentSize.height + tableView.adjustedContentInset.bottom - tableView.bounds.height
            let target = max(top, min(bottom, tableView.rectForRow(at: path).minY - anchor.delta))
            if abs(target - tableView.contentOffset.y) > 0.5 { tableView.contentOffset.y = target }
        }
    }

    private func selectCurrent() {
        let selected = active.flatMap { workspace -> Row? in
            guard !workspace.isCollapsed, let chat = workspace.chat else { return nil }
            if let thread = chat.threadID { return .thread(.init(machine: workspace.environment.id, thread: thread)) }
            return .draft(chat.draftID)
        }
        let path = selected.flatMap { source.indexPath(for: $0) }
        if tableView.indexPathForSelectedRow != path {
            tableView.selectRow(at: path, animated: false, scrollPosition: .none)
        }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if deferred && !decelerate { refresh() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if deferred { refresh() }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        switch source.itemIdentifier(for: path) {
        case .heading(let section):
            if case .project(let machine, let id) = section {
                feeds[machine]?.workspace?.sidebar.toggleCollapsed(.project(id))
            } else if !collapsed.insert(section).inserted { collapsed.remove(section) }
            apply(display, moved: true, changed: [])
        case .draft(let id):
            guard let draft = display.drafts[id] else { return }
            search.resignFirstResponder()
            active?.sessions?.select(draft.machine) { workspace in
                guard let project = workspace.project(draft.preview.projectID) else { return }
                workspace.resumeDraft(project, key: draft.preview.key)
            }
        case .thread(let id): open(id)
        case .notice(let id):
            selectCurrent()
            feeds[id]?.retry()
        case nil: break
        }
    }

    private func open(_ id: MachineInbox.ID) {
        guard let feed = feeds[id.machine], let entry = feed.inbox.entries.first(where: { $0.id == id }),
              feed.thread(id.thread) != nil else { return }
        search.resignFirstResponder()
        onThread?(id.machine, ThreadDestination(id: id.thread, search: entry.search))
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt path: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard case .thread(let id) = source.itemIdentifier(for: path), let feed = feeds[id.machine] else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self, weak feed] _ in
            guard let self, let feed, feeds[id.machine] === feed else { return nil }
            return threadMenu(id, feed: feed)
        }
    }

    private func threadMenu(_ id: MachineInbox.ID, feed: MachineFeed) -> UIMenu? {
        guard let entry = display.entries[id], feed.workspace != nil else { return nil }
        let machine = UIAction(title: feed.name, image: UIImage(systemName: "desktopcomputer")) { [weak self] _ in
            self?.onMachine?(id.machine)
        }
        var items: [UIMenuElement] = [machine]
        let thread = feed.thread(id.thread)
        items.append(UIAction(title: String(localized: "Copy title"), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = entry.label.title
        })
        if let url = ThreadLinks.hosted(environmentID: id.machine, threadID: id.thread) {
            items.append(UIAction(title: String(localized: "Copy thread link"), image: UIImage(systemName: "link")) { _ in
                UIPasteboard.general.string = url.absoluteString
            })
        }
        if let thread, canEdit(id) {
            let actions = SidebarTriage.menu([thread], snoozed: entry.label.state == .snoozed, perform: triage(id, feed: feed))
            items.append(UIMenu(options: .displayInline, children: actions))
        }
        return UIMenu(children: items)
    }

    private func canEdit(_ id: MachineInbox.ID) -> Bool {
        guard display.entries[id]?.cached == false, let workspace = feeds[id.machine]?.workspace else { return false }
        return MachineFeed.canEdit(workspace)
    }

    private func triage(_ id: MachineInbox.ID, feed: MachineFeed) -> (SidebarTriage) -> Void {
        { [weak self, weak feed] action in
            guard let self, let feed, feeds[id.machine] === feed, let workspace = feed.workspace,
                  canEdit(id), let thread = feed.thread(id.thread) else { return }
            workspace.sidebar.triage([thread], action, undo: undo, machine: feed.name) { [weak workspace] in
                guard let workspace else { return false }
                return MachineFeed.canEdit(workspace)
            }
        }
    }

    private func swipes(at path: IndexPath, leading: Bool) -> UISwipeActionsConfiguration? {
        guard case .thread(let id) = source.itemIdentifier(for: path), canEdit(id),
              let feed = feeds[id.machine], let thread = feed.thread(id.thread) else { return nil }
        let perform = triage(id, feed: feed)
        return leading ? SidebarTriage.leading(thread, perform: perform) : SidebarTriage.trailing(thread, perform: perform)
    }

    override func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        swipes(at: path, leading: true)
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        swipes(at: path, leading: false)
    }
}
