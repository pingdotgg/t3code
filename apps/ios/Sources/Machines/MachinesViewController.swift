import UIKit

final class MachinesViewController: UITableViewController, UITextFieldDelegate {
    var onMachine: ((String) -> Void)?
    var onThread: ((String, ThreadDestination) -> Void)?
    var onCompose: (() -> Void)?
    var onSettings: (() -> Void)?
    var onPalette: (() -> Void)?

    private enum Row: Hashable {
        case thread(MachineInbox.ID)
        case notice(String)
    }

    private final class Source: UITableViewDiffableDataSource<MachineInbox.Section, Row> {
        override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
            sectionIdentifier(for: section)?.title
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
    private var toolbarActions: [WorkspaceAction]?
    private var display = MachineInbox.Display()
    private var notices: [String: String] = [:]
    private var rendering: Task<Void, Never>?
    private var deferred = false

    private lazy var source = Source(tableView: tableView) { [weak self] table, path, row in
        guard let self else { return nil }
        switch row {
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
            content.image = UIImage(systemName: "network")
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
        title = String(localized: "All machines")
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
        navigationItem.titleMenuProvider = { [weak self] _ in self?.active?.destinations() }
        clearsSelectionOnViewWillAppear = false
        tableView.accessibilityIdentifier = "machines.threads"
        tableView.backgroundColor = .black
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = 60
        tableView.keyboardDismissMode = .interactive
        tableView.register(SidebarCell.self, forCellReuseIdentifier: "thread")
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "machine")
        tableView.dataSource = source
        let header = UIView(frame: CGRect(x: 0, y: 0, width: tableView.bounds.width, height: 60))
        search.translatesAutoresizingMaskIntoConstraints = false
        search.accessibilityIdentifier = "machines.search"
        search.placeholder = String(localized: "Search threads and messages")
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
        let menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
            complete(self?.machineActions() ?? [])
        }])
        let picker = UIBarButtonItem(title: String(localized: "Filter by machine"), image: UIImage(systemName: "network"), menu: menu)
        picker.accessibilityIdentifier = "machines.filter"
        let compose = UIBarButtonItem(systemItem: .compose, primaryAction: UIAction { [weak self] _ in self?.onCompose?() })
        compose.accessibilityIdentifier = "sidebar.compose"
        compose.accessibilityLabel = String(localized: "New thread")
        navigationItem.rightBarButtonItems = [compose, picker]
    }

    private func machineActions() -> [UIAction] {
        machines.compactMap { id in
            guard let feed = feeds[id], let workspace = feed.workspace else { return nil }
            let action = UIAction(title: feed.name, image: UIImage(systemName: workspace.environment.isCloud ? "cloud" : "desktopcomputer")) { [weak self] _ in
                self?.onMachine?(id)
            }
            action.subtitle = workspace.sidebar.statusMessage
            return action
        }
    }

    func updateButtons() {
        guard isViewLoaded, let active else { return }
        navigationItem.rightBarButtonItems?.first?.isEnabled = feeds.values.contains { $0.workspace?.canWrite == true }
        let available = active.availableActions
        let actions = WorkspaceToolbar().visible.filter { $0 != .machines && available.contains($0) }
        guard toolbarActions != actions else { return }
        toolbarActions = actions
        let palette = UIAction(title: String(localized: "Command palette"), image: UIImage(systemName: "command")) { [weak self] _ in
            self?.onPalette?()
        }
        toolbarItems = active.menuActions(actions).map { UIBarButtonItem(primaryAction: $0) }
            + [.flexibleSpace(), UIBarButtonItem(primaryAction: palette)]
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        // The split view can replace the leading item when this list moves to another machine.
        let settings = UIBarButtonItem(image: UIImage(systemName: "gearshape"), primaryAction: UIAction { [weak self] _ in
            self?.onSettings?()
        })
        settings.accessibilityLabel = String(localized: "Settings and environments")
        navigationItem.leftBarButtonItem = settings
        visible = true
        navigationController?.setToolbarHidden(false, animated: animated)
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
        let slices = feeds.values.map(\.inbox)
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

    private func apply(_ fresh: MachineInbox.Display, moved: Bool, changed: [MachineInbox.ID]) {
        let status = feeds.compactMapValues(\.notice)
        guard moved || !changed.isEmpty || notices != status || restoreTop else {
            display = fresh
            return
        }
        var next = NSDiffableDataSourceSnapshot<MachineInbox.Section, Row>()
        var updates = changed.map(Row.thread)
        if !status.isEmpty {
            next.appendSections([.machines])
            for id in machines where status[id] != nil {
                next.appendItems([.notice(id)], toSection: .machines)
                if notices[id] != nil, notices[id] != status[id] { updates.append(.notice(id)) }
            }
        }
        for section in MachineInbox.Section.allCases {
            guard let ids = fresh.sections[section] else { continue }
            next.appendSections([section])
            next.appendItems(ids.map(Row.thread), toSection: section)
        }

        // Anchor a quiet row when a reply moves another machine's conversation to the top.
        let top = -tableView.adjustedContentInset.top
        let offset = tableView.contentOffset.y
        let anchors = tableView.indexPathsForVisibleRows?.compactMap { path -> (row: Row, delta: CGFloat, stable: Bool)? in
            guard let row = source.itemIdentifier(for: path), case .thread(let id) = row,
                  let entry = fresh.entries[id] else { return nil }
            return (row, tableView.rectForRow(at: path).minY - offset, entry.updated == display.entries[id]?.updated)
        } ?? []
        notices = status
        display = fresh
        next.reconfigureItems(updates)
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
        let selected = active.flatMap { workspace -> MachineInbox.ID? in
            guard !workspace.isCollapsed else { return nil }
            return workspace.chat?.threadID.map { MachineInbox.ID(machine: workspace.environment.id, thread: $0) }
        }
        let path = selected.flatMap { source.indexPath(for: .thread($0)) }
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
        case .thread(let id): open(id)
        case .notice(let id):
            selectCurrent()
            feeds[id]?.retry()
        case nil: break
        }
    }

    private func open(_ id: MachineInbox.ID) {
        guard let entry = feeds[id.machine]?.inbox.entries.first(where: { $0.id == id }) else { return }
        search.resignFirstResponder()
        onThread?(id.machine, ThreadDestination(id: id.thread, search: entry.query.map { ($0, entry.messageID) }))
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt path: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard case .thread(let id) = source.itemIdentifier(for: path) else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            self?.threadMenu(id)
        }
    }

    private func threadMenu(_ id: MachineInbox.ID) -> UIMenu? {
        guard let feed = feeds[id.machine], let entry = feed.inbox.entries.first(where: { $0.id == id }),
              let workspace = feed.workspace else { return nil }
        var actions = [UIAction(title: feed.name, image: UIImage(systemName: "desktopcomputer")) { [weak self] _ in
            self?.onMachine?(id.machine)
        }]
        actions.append(UIAction(title: String(localized: "Copy title"), image: UIImage(systemName: "doc.on.doc")) { _ in
            UIPasteboard.general.string = entry.label.title
        })
        if let url = ThreadLinks.hosted(environmentID: id.machine, threadID: id.thread) {
            actions.append(UIAction(title: String(localized: "Copy thread link"), image: UIImage(systemName: "link")) { _ in
                UIPasteboard.general.string = url.absoluteString
            })
        }
        if let thread = editableThread(id, in: workspace) {
            func action(_ title: String, _ symbol: String, _ change: SidebarTriage) -> UIAction {
                UIAction(title: title, image: UIImage(systemName: symbol)) { [weak self, weak workspace] _ in
                    guard let self, let workspace, let current = editableThread(id, in: workspace) else { return }
                    performAction { try await workspace.sidebar.onTriage?(current, change) }
                }
            }
            actions.append(thread.isPinned ? action(String(localized: "Unpin"), "pin.slash", .pin(false))
                                           : action(String(localized: "Pin"), "pin", .pin(true)))
            if thread.isUnread { actions.append(action(String(localized: "Mark read"), "envelope.open", .markRead)) }
            else if thread.canMarkUnread { actions.append(action(String(localized: "Mark unread"), "envelope.badge", .markUnread)) }
        }
        return UIMenu(children: actions)
    }

    private func editableThread(_ id: MachineInbox.ID, in workspace: WorkspaceController) -> ThreadSummary? {
        guard feeds[id.machine]?.workspace === workspace, workspace.connected, workspace.canWrite,
              !workspace.showingCache else { return nil }
        return workspace.snapshot.threads.first { $0.id == id.thread && $0.archivedAt == nil }
    }
}
