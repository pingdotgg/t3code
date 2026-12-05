import UIKit

final class MachinesViewController: UITableViewController, UITextFieldDelegate {
    var onMachine: ((String) -> Void)?
    var onThread: ((String, ThreadDestination) -> Void)?
    var onCompose: (() -> Void)?
    var onSettings: (() -> Void)?

    private enum Row: Hashable {
        case thread(MachineInbox.ID)
        case notice(String)
    }

    private struct BesideSource: Equatable {
        let machine: String
        let thread: String?
    }

    private final class Source: UITableViewDiffableDataSource<MachineInbox.Section, Row> {
        var canEdit: ((MachineInbox.ID) -> Bool)?

        override func tableView(_ tableView: UITableView, canEditRowAt indexPath: IndexPath) -> Bool {
            guard case .thread(let id) = itemIdentifier(for: indexPath) else { return false }
            return canEdit?(id) == true
        }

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
    private var besideSource: BesideSource?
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
        case .thread(let id):
            let cell = table.dequeueReusableCell(withIdentifier: "thread", for: path) as! SidebarCell
            if let entry = display.entries[id] { cell.show(entry.label, inlineTime: true) }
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
        navigationItem.titleMenuProvider = { [weak self] _ in
            guard let self, let active else { return nil }
            let machines = UIMenu(title: String(localized: "Filter by machine"), options: .displayInline, children: machineActions())
            return UIMenu(children: [machines] + active.destinations().children)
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
        let compose = UIBarButtonItem(systemItem: .compose, primaryAction: UIAction { [weak self] _ in self?.onCompose?() })
        compose.accessibilityIdentifier = "sidebar.compose"
        compose.accessibilityLabel = String(localized: "New thread")
        navigationItem.pinnedTrailingGroup = UIBarButtonItemGroup(barButtonItems: [compose], representativeItem: nil)
        #if canImport(UIKit, _version: 9127.0.85)
        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (controller: MachinesViewController, _) in
                controller.toolbarActions = nil
                controller.updateButtons()
            }
        }
        #endif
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
        navigationItem.pinnedTrailingGroup?.barButtonItems.first?.isEnabled = feeds.values.contains { $0.workspace?.canWrite == true }
        let available = active.availableActions
        let actions = WorkspaceToolbar().visible.filter { $0 != .machines && available.contains($0) }
        guard toolbarActions != actions else { return }
        toolbarActions = actions
        let settings = UIAction(title: String(localized: "Settings and environments"), image: UIImage(systemName: "gearshape")) { [weak self] _ in
            self?.onSettings?()
        }
        shortcuts = SidebarToolbar.items(leading: [settings], trailing: active.menuActions(actions), traits: traitCollection)
        updateToolbar()
    }

    private func updateToolbar() {
        toolbarItems = undo.items ?? shortcuts
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        visible = true
        navigationController?.setToolbarHidden(false, animated: animated)
        updateAll()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if searchOnAppear { focusSearch() }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updateBesideButtons()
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
            let old = display.entries[id]
            return (row, tableView.rectForRow(at: path).minY - offset, entry.section == old?.section && entry.updated == old?.updated)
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
        updateBesideButtons()
    }

    private func updateBesideButtons() {
        let next = active.flatMap { workspace -> BesideSource? in
            guard workspace.canShowBesideChat, let chat = workspace.chat else { return nil }
            return BesideSource(machine: workspace.environment.id, thread: chat.threadID)
        }
        guard next != besideSource else { return }
        besideSource = next
        for case let cell as SidebarCell in tableView.visibleCells {
            if let path = tableView.indexPath(for: cell) { updateBesideButton(cell, at: path) }
        }
    }

    override func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt path: IndexPath) {
        if let cell = cell as? SidebarCell { updateBesideButton(cell, at: path) }
    }

    private func updateBesideButton(_ cell: SidebarCell, at path: IndexPath) {
        guard case .thread(let id) = source.itemIdentifier(for: path), let machine = feeds[id.machine]?.workspace,
              active?.canOpenBeside(id.thread, on: machine) == true else {
            cell.setOpenBeside(nil)
            return
        }
        cell.setOpenBeside { [weak self] in
            guard let self, let active, let feed = feeds[id.machine], let machine = feed.workspace,
                  active.sessions?.machine(id.machine) === machine, active.canOpenBeside(id.thread, on: machine),
                  feed.thread(id.thread) != nil, let entry = display.entries[id] else { return false }
            search.resignFirstResponder()
            active.openBeside(.init(id: id.thread, search: entry.search), on: machine)
            return true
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
        guard let entry = display.entries[id], let workspace = feed.workspace else { return nil }
        let machine = UIAction(title: feed.name, image: UIImage(systemName: "desktopcomputer")) { [weak self] _ in
            self?.onMachine?(id.machine)
        }
        var items: [UIMenuElement] = [machine]
        let thread = feed.thread(id.thread)
        if let thread, let beside = active?.besideAction(for: workspace, thread: thread, search: entry.search) {
            items.insert(beside, at: 0)
        }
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
        guard let entry = display.entries[id], entry.section != .saved, let workspace = feeds[id.machine]?.workspace else { return false }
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
