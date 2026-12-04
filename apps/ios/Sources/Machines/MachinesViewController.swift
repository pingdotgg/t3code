import UIKit

final class MachinesViewController: UITableViewController, UITextFieldDelegate {
    private enum Row: Hashable {
        case thread(MachineInbox.ID)
        case notice(String)
    }

    private final class Source: UITableViewDiffableDataSource<MachineInbox.Section, Row> {
        override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
            sectionIdentifier(for: section)?.title
        }
    }

    private let active: SavedEnvironment
    private let data: WorkspaceData
    private let rpc: RPCClient
    private let open: (String, String, String?, String?) -> Void
    private let search = UISearchTextField()
    private var query = ""
    private var selected: String?
    private var machines: [SavedEnvironment] = []
    private var feeds: [String: MachineFeed] = [:]
    private var labels: [MachineInbox.ID: SidebarList.Label] = [:]
    private var notices: [String: String] = [:]
    private var loading: Task<Void, Never>?
    private var rendering: Task<Void, Never>?
    private var deferred = false
    private var loadError: String?

    private lazy var source = Source(tableView: tableView) { [weak self] table, path, row in
        guard let self else { return nil }
        switch row {
        case .thread(let id):
            let cell = table.dequeueReusableCell(withIdentifier: "thread", for: path) as! SidebarCell
            if let label = labels[id] { cell.show(label) }
            return cell
        case .notice(let id):
            let cell = table.dequeueReusableCell(withIdentifier: "machine", for: path)
            var content = UIListContentConfiguration.subtitleCell()
            content.text = machines.first { $0.id == id }.map { self.name($0) } ?? String(localized: "All machines")
            content.secondaryText = notices[id]
            content.secondaryTextProperties.numberOfLines = 2
            content.secondaryTextProperties.color = .secondaryLabel
            content.image = UIImage(systemName: "network")
            content.imageProperties.tintColor = .secondaryLabel
            cell.contentConfiguration = content
            let retry = feeds[id] != nil || id.isEmpty
            cell.accessoryView = retry ? UIImageView(image: UIImage(systemName: "arrow.clockwise")) : nil
            cell.selectionStyle = retry ? .default : .none
            cell.accessibilityTraits = retry ? .button : .staticText
            cell.accessibilityHint = retry ? String(localized: "Try again") : nil
            return cell
        }
    }

    init(active: SavedEnvironment, data: WorkspaceData, rpc: RPCClient, open: @escaping (String, String, String?, String?) -> Void) {
        self.active = active
        self.data = data
        self.rpc = rpc
        self.open = open
        super.init(style: .plain)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit { loading?.cancel(); rendering?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "All machines")
        tableView.backgroundColor = .black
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
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.finish()
        })
        NotificationCenter.default.addObserver(self, selector: #selector(preferencesChanged),
                                               name: UserDefaults.didChangeNotification, object: nil)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if machines.isEmpty && loading == nil { load() }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if navigationController?.presentingViewController == nil || view.window == nil { stop() }
    }

    private func stop() {
        loading?.cancel()
        loading = nil
        rendering?.cancel()
        rendering = nil
        for feed in feeds.values { feed.stop() }
        feeds.removeAll()
        machines.removeAll()
    }

    private func finish(_ entry: MachineInbox.Entry? = nil) {
        stop()
        navigationController?.presentingViewController?.dismiss(animated: true) { [open] in
            if let entry { open(entry.id.machine, entry.id.thread, entry.query, entry.messageID) }
        }
    }

    @objc private func preferencesChanged() { feeds[active.id]?.reloadActiveTags() }

    private func load() {
        stop()
        loadError = nil
        showEmpty(String(localized: "Loading threads…"))
        loading = Task { [weak self] in
            let saved: [SavedEnvironment]
            do { saved = try await EnvironmentAuth.shared.saved() }
            catch {
                guard !Task.isCancelled else { return }
                self?.loadError = error.localizedDescription
                saved = []
            }
            guard !Task.isCancelled, let self else { return }
            loading = nil
            machines = [active] + saved.filter { $0.id != self.active.id }
            if !machines.contains(where: { $0.id == self.selected }) { selected = nil }
            for machine in machines { start(machine) }
            updateMenu()
            refresh()
        }
    }

    private func name(_ machine: SavedEnvironment) -> String {
        MachineInbox.name(machine, among: machines)
    }

    private func start(_ machine: SavedEnvironment) {
        guard machine.permissions.contains("orchestration:read") else { return }
        let shared = machine.id == active.id ? (data, rpc) : nil
        let feed = MachineFeed(machine: machine, name: name(machine), active: shared) { [weak self] in self?.refresh() }
        feeds[machine.id]?.stop()
        feeds[machine.id] = feed
        feed.filter(selected == nil || selected == machine.id ? query : "")
        feed.start()
    }

    private func updateMenu() {
        let all = String(localized: "All machines")
        title = machines.first { $0.id == selected }.map { self.name($0) } ?? all
        let options = [(nil as String?, all)] + machines.map { (Optional($0.id), name($0)) }
        let menu = UIMenu(children: options.map { id, name in
            UIAction(title: name, state: id == selected ? .on : .off) { [weak self] _ in
                guard let self else { return }
                selected = id
                updateMenu()
                applyFilter()
            }
        })
        let button = UIBarButtonItem(image: UIImage(systemName: "line.3.horizontal.decrease.circle"), menu: menu)
        button.accessibilityLabel = String(localized: "Filter by machine")
        navigationItem.rightBarButtonItem = button
    }

    override var keyCommands: [UIKeyCommand]? {
        [UIKeyCommand(title: String(localized: "Search threads"), action: #selector(focusSearch),
                      input: "f", modifierFlags: .command)]
    }

    @objc private func focusSearch() {
        tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        search.becomeFirstResponder()
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        textField.resignFirstResponder()
        return true
    }

    @objc private func searchChanged() {
        let next = search.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard next != query else { return }
        query = next
        applyFilter()
    }

    private func showEmpty(_ text: String) {
        let label = UILabel()
        label.font = .preferredFont(forTextStyle: .body)
        label.adjustsFontForContentSizeCategory = true
        label.textColor = .secondaryLabel
        label.text = text
        label.textAlignment = .center
        label.numberOfLines = 0
        tableView.backgroundView = label
    }

    private func applyFilter() {
        for (id, feed) in feeds { feed.filter(selected == nil || selected == id ? query : "") }
        refresh()
    }

    private func refresh() {
        rendering?.cancel()
        guard !tableView.isDragging && !tableView.isDecelerating else { deferred = true; return }
        deferred = false
        let visible = machines.filter { selected == nil || selected == $0.id }
        let slices = visible.compactMap { feeds[$0.id]?.inbox }
        rendering = Task { [weak self] in
            let grouped = await MachineInbox.grouped(slices)
            guard !Task.isCancelled, let self else { return }
            if tableView.isDragging || tableView.isDecelerating { deferred = true; return }
            var next = NSDiffableDataSourceSnapshot<MachineInbox.Section, Row>()
            var fresh: [MachineInbox.ID: SidebarList.Label] = [:]
            var status: [String: String] = [:]
            var changed: [Row] = []
            for section in MachineInbox.Section.allCases {
                guard let entries = grouped[section], !entries.isEmpty else { continue }
                next.appendSections([section])
                next.appendItems(entries.map { .thread($0.id) }, toSection: section)
                for entry in entries {
                    if let old = labels[entry.id], old != entry.label { changed.append(.thread(entry.id)) }
                    fresh[entry.id] = entry.label
                }
            }
            if let loadError { status[""] = loadError }
            for machine in visible {
                if let feed = feeds[machine.id] { status[machine.id] = feed.notice }
                else { status[machine.id] = String(localized: "No permission to read threads") }
            }
            if !status.isEmpty {
                next.appendSections([.machines])
                for id in ([""] + visible.map(\.id)) where status[id] != nil {
                    next.appendItems([.notice(id)], toSection: .machines)
                    if notices[id] != nil { changed.append(.notice(id)) }
                }
            }
            labels = fresh
            notices = status
            next.reconfigureItems(changed)
            source.apply(next, animatingDifferences: false, completion: nil)
            if next.numberOfItems == 0 {
                showEmpty(query.isEmpty ? String(localized: "No active threads") : String(localized: "No matching threads"))
            } else { tableView.backgroundView = nil }
        }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if deferred && !decelerate { refresh() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        if deferred { refresh() }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch source.itemIdentifier(for: indexPath) {
        case .thread(let id):
            guard let entry = feeds[id.machine]?.inbox.entries.first(where: { $0.id == id }) else { return }
            finish(entry)
        case .notice(let id):
            if id.isEmpty { load(); return }
            guard let machine = machines.first(where: { $0.id == id }), feeds[id] != nil else { return }
            if id == active.id { Task { [rpc] in await rpc.wake() } }
            start(machine)
            refresh()
        case nil: break
        }
    }
}
