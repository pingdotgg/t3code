import UIKit

final class AccountsViewController: UITableViewController, UISearchResultsUpdating {
    weak var widgets: WorkspaceWidgets?
    var onSaved: ((SavedEnvironment) -> Void)?
    var onCloudReset: (([SavedEnvironment]) -> Void)?
    var isEnabled: ((String) -> Bool)?
    var onSetEnabled: ((String, Bool) -> Void)?
    var status: ((String) -> String?)?
    var activeMachine: ((String) -> WorkspaceController?)?

    private weak var original: WorkspaceController?
    // Settings can stay open while the user disables or reauthorizes this machine.
    private var workspace: WorkspaceController? {
        guard let original, let sessions = original.sessions else { return original }
        return sessions.machine(original.environment.id)
    }
    private let onConnected: (SavedEnvironment) -> Void
    let onRemoved: () -> Void
    let onChangedAccount: () -> Void
    private(set) var saved: [SavedEnvironment] = []
    private var hasCloudRoutes = false
    private var deregistered = Set<String>()
    private var hasShares = false
    private enum Page {
        case machine(SavedEnvironment), connect, link, routing
        case appearance, threadRows, input, device, readAloud, shared
        case server, defaults, workflows, schedules
    }

    private struct Row {
        let page: Page
        let title: String
        let symbol: String
        let detail: String?
    }

    private var sections: [(title: String?, rows: [Row])] = []

    init(workspace: WorkspaceController?, onConnected: @escaping (SavedEnvironment) -> Void,
         onRemoved: @escaping () -> Void, onChangedAccount: @escaping () -> Void) {
        original = workspace
        self.onConnected = onConnected
        self.onRemoved = onRemoved
        self.onChangedAccount = onChangedAccount
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        if original != nil {
            title = String(localized: "Settings")
            let search = UISearchController(searchResultsController: nil)
            search.searchBar.placeholder = String(localized: "Search settings")
            search.searchBar.autocapitalizationType = .none
            search.searchBar.autocorrectionType = .no
            search.obscuresBackgroundDuringPresentation = false
            search.searchResultsUpdater = self
            navigationItem.searchController = search
            navigationItem.preferredSearchBarPlacement = .stacked
            navigationItem.hidesSearchBarWhenScrolling = false
            definesPresentationContext = true
            tableView.keyboardDismissMode = .onDrag
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        } else {
            let heading = UILabel()
            heading.attributedText = WorkspaceBrand.title(size: 38)
            heading.textAlignment = .center
            let header = UIStackView(arrangedSubviews: [heading])
            header.isAccessibilityElement = true
            header.accessibilityLabel = "T3 Code"
            header.accessibilityTraits = .header
            header.isLayoutMarginsRelativeArrangement = true
            header.directionalLayoutMargins = .init(top: 44, leading: 0, bottom: 22, trailing: 0)
            header.frame.size.height = header.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize).height
            tableView.tableHeaderView = header
            navigationItem.backButtonTitle = String(localized: "Back")
            updateWelcomeButton()
        }
        reloadRows()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        refreshSharedItems()
        performAction { [self] in try await reloadSaved() }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        if let search = navigationItem.searchController?.searchBar, let placeholder = search.placeholder {
            search.searchTextField.textColor = .label
            search.searchTextField.backgroundColor = .secondarySystemBackground
            search.searchTextField.attributedPlaceholder = NSAttributedString(
                string: placeholder, attributes: [.foregroundColor: UIColor.label.withAlphaComponent(0.72)])
        }
    }

    func reloadSaved() async throws {
        (saved, hasCloudRoutes, deregistered) = try await EnvironmentAuth.shared.savedConnections()
        refreshConnections()
    }

    func refreshConnections() {
        guard isViewLoaded else { return }
        updateWelcomeButton()
        reloadRows()
        (navigationController?.topViewController as? ConnectViewController)?.refreshConnections()
        (navigationController?.topViewController as? RoutesViewController)?.refreshConnection()
    }

    private func updateWelcomeButton() {
        guard original == nil else { return }
        if !saved.contains(where: { enabled($0.id) }) {
            navigationItem.rightBarButtonItem = nil
        } else if navigationItem.rightBarButtonItem == nil {
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
                self?.finishConnecting()
            })
        }
    }

    func enabled(_ id: String) -> Bool { isEnabled?(id) ?? true }

    private func localCopy(_ machine: SavedEnvironment) -> Bool {
        machine.isCloud && deregistered.contains(machine.id) && !enabled(machine.id)
            && !ConnectClient.shared.listedMachines.contains { $0.environmentId == machine.id }
    }

    func machineName(_ machine: SavedEnvironment) -> String {
        MachineInbox.name(machine, among: saved)
    }

    func connectionLabel(_ machine: SavedEnvironment) -> String {
        let id = machine.id
        let state = enabled(id) ? status?(id) ?? String(localized: "Connecting…") : String(localized: "Off")
        let active = activeMachine?(id)?.environment ?? machine
        let address = machine.isCloud ? String(localized: "Saved address") + " " + machine.address : active.address
        return state + " · " + address
    }

    func setEnabled(_ id: String, _ enabled: Bool) {
        onSetEnabled?(id, enabled)
        refreshConnections()
    }

    func didSave(_ environment: SavedEnvironment, keepingConnection: Bool = false) {
        if environment.isCloud { hasCloudRoutes = true }
        deregistered.remove(environment.id)
        saved.removeAll { $0.id == environment.id }
        saved.insert(environment, at: 0)
        if !keepingConnection { onSaved?(environment) }
        refreshConnections()
    }

    func didDeregister(_ id: String) async throws {
        let wasEnabled = enabled(id)
        let previous = saved.first { $0.id == id }
        let active = activeMachine?(id)?.environment
        if active?.isCloud == true || previous?.isCloud == true { setEnabled(id, false) }
        try await reloadSaved()
        if wasEnabled, let direct = saved.first(where: { $0.id == id && !$0.isCloud }),
           previous?.isCloud == true || active?.isCloud == true {
            didSave(direct)
        }
    }

    func didResetCloud(_ direct: [SavedEnvironment]) {
        ReadAloud.stopAll()
        hasCloudRoutes = false
        deregistered.removeAll()
        saved = direct
        onCloudReset?(direct)
        refreshConnections()
    }

    func finishConnecting() {
        let current = workspace?.environment.id
        let target = saved.first { $0.id == current && enabled($0.id) } ?? saved.first { enabled($0.id) }
        if let target { onConnected(target) }
        else { navigationController?.popToViewController(self, animated: true) }
    }

    func refreshSharedItems() {
        guard original == nil, SharedItemsController.available else { return }
        if let page = presentedViewController?.children.first as? SharedItemsController { page.reload() }
        Task { [weak self] in
            let pending = (try? await SharedItemsController.pending().isEmpty) == false
            guard let self, hasShares != pending else { return }
            hasShares = pending
            reloadRows()
        }
    }

    func updateSearchResults(for searchController: UISearchController) { reloadRows() }

    override var keyCommands: [UIKeyCommand]? {
        guard navigationItem.searchController != nil else { return nil }
        return [UIKeyCommand(title: String(localized: "Search settings"), action: #selector(findSetting),
                             input: "f", modifierFlags: .command)]
    }

    @objc private func findSetting() {
        guard let search = navigationItem.searchController else { return }
        search.isActive = true
        search.searchBar.becomeFirstResponder()
    }

    private func reloadRows() {
        let query = navigationItem.searchController?.searchBar.text ?? ""
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
        var result: [(title: String?, rows: [Row])] = []
        var rows: [Row] = []

        func add(_ page: Page, _ title: String, _ icon: String, detail: String? = nil,
                 terms: @autoclosure () -> [String] = []) {
            if !words.isEmpty {
                let fields = [title, detail ?? ""]
                let missing = words.filter { term in !fields.contains { $0.localizedStandardContains(term) } }
                if !missing.isEmpty {
                    for label in terms() where missing.allSatisfy(label.localizedStandardContains) {
                        rows.append(Row(page: page, title: title, symbol: icon, detail: label))
                    }
                    return
                }
            }
            rows.append(Row(page: page, title: title, symbol: icon, detail: detail))
        }

        func finishSection(_ title: String? = nil) {
            guard !rows.isEmpty else { return }
            result.append((title, rows))
            rows = []
        }

        for machine in saved {
            let name = machineName(machine)
            if localCopy(machine) {
                let removed = String(localized: "Removed from T3 Connect")
                add(.machine(machine), name, "internaldrive", detail: removed + " · " + String(localized: "Review local work"))
                continue
            }
            add(.machine(machine), name == machine.address ? machine.name : name,
                machine.isCloud ? "cloud" : "desktopcomputer", detail: connectionLabel(machine))
        }
        finishSection(String(localized: "Environments"))

        add(.connect, hasCloudRoutes ? String(localized: "Manage T3 Connect") : String(localized: "Sign in with T3 Connect"),
            "cloud", terms: ConnectClient.shared.session == nil
                ? [String(localized: "Sign in with email")]
                : [String(localized: "Sign Out"), String(localized: "Deregister server…")])
        add(.link, String(localized: "Pair with a link"), "link", terms: [String(localized: "Pairing code")])
        if !saved.isEmpty {
            add(.routing, String(localized: "Pull request routing"), "arrow.triangle.swap")
        }
        finishSection()

        add(.appearance, String(localized: "Appearance"), "textformat.size", terms: [
            String(localized: "Light theme"), String(localized: "Dark theme"), String(localized: "Text size"),
            String(localized: "Code size"), String(localized: "Terminal text size"), String(localized: "Tool calls in chat"),
            String(localized: "Wrap code lines"),
            String(localized: "Code") + " · " + String(localized: "Follow text size"),
            String(localized: "Terminal") + " · " + String(localized: "Follow text size"),
            String(localized: "Reset text sizes"), String(localized: "Zen"),
        ] + AppAppearance.Palette.allCases.map(\.title))
        if !words.isEmpty {
            add(.threadRows, String(localized: "Thread rows"), "list.bullet.rectangle", detail: String(localized: "Appearance"),
                terms: [String(localized: "Thread list"), String(localized: "Customize list")] + ThreadRowLayout.Item.allCases.map(\.name))
        }
        add(.input, String(localized: "Chat input"), "keyboard", terms: [
            ComposerFollowUp.steer.title, ComposerFollowUp.queue.title, String(localized: "Return on a hardware keyboard"),
            String(localized: "Send message"), String(localized: "Insert new line"),
            String(localized: "Streaming haptics"), String(localized: "Vibrate while replies stream in."),
        ])
        add(.device, String(localized: "This device"), "iphone", detail: DeviceReport.app, terms: [
            String(localized: "Language"), String(localized: "Offline previews"), String(localized: "Clear previews"),
            String(localized: "Connection"), String(localized: "Diagnostics"), String(localized: "Open source licenses"),
            String(localized: "Legal"), String(localized: "About"),
        ] + (widgets == nil ? [] : [String(localized: "Widgets and Live Activities")] + WorkspaceWidgets.Surface.allCases.map(\.title)))
        add(.readAloud, String(localized: "Read aloud"), "speaker.wave.2", terms: [
            String(localized: "Voice"), String(localized: "Speed"), String(localized: "Skip code blocks"),
            String(localized: "Play in background"),
        ])
        if hasShares { add(.shared, String(localized: "Shared items"), "tray") }
        finishSection()

        if let workspace {
            let permissions = workspace.environment.permissions
            let readsConfig = permissions.contains("orchestration:read")
            add(.server, String(localized: "Server settings"), "server.rack", terms:
                (permissions.contains("access:read") ? [String(localized: "Devices and access")] : []) +
                (permissions.contains("diagnostics:read") ? [String(localized: "Token usage and cost")] : []) +
                (readsConfig ? [String(localized: "Providers and limits"), String(localized: "Threads"),
                                String(localized: "Default model"), String(localized: "Fallback model"),
                                String(localized: "Default permissions"), String(localized: "Merge method"),
                                String(localized: "Worktrees and Git"), String(localized: "Source control providers"),
                                String(localized: "Server controls"), String(localized: "Check for updates")] : []))
            if readsConfig {
                if !words.isEmpty, let sessions = workspace.sessions, sessions.machines.count > 1 {
                    add(.defaults, String(localized: "Compare machine defaults"), "slider.horizontal.3",
                        terms: ProjectThreadDefaults.Field.allCases.map(\.title))
                }
                add(.workflows, String(localized: "Workflows"), "arrow.triangle.branch")
                add(.schedules, String(localized: "Scheduled tasks"), "calendar.badge.clock")
            }
            finishSection(machineName(workspace.environment))
        }
        sections = result
        contentUnavailableConfiguration = result.isEmpty ? UIContentUnavailableConfiguration.search() : nil
        tableView.reloadData()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        sections[section].rows.count
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections[section].title
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let row = sections[path.section].rows[path.row]
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        var content = cell.defaultContentConfiguration()
        content.text = row.title
        content.secondaryText = row.detail
        content.textProperties.numberOfLines = 0
        content.secondaryTextProperties.numberOfLines = 0
        content.image = UIImage(systemName: row.symbol)
        content.imageProperties.tintColor = .label
        content.imageProperties.preferredSymbolConfiguration = .init(pointSize: 18)
        cell.accessoryType = .disclosureIndicator
        switch row.page {
        case .machine(let env):
            if localCopy(env) { break }
            cell.accessoryView = machineControls(name: machineName(env), isOn: enabled(env.id)) { [weak self] in
                self?.setEnabled(env.id, $0)
            }
            if env.id == workspace?.environment.id { cell.accessibilityTraits.insert(.selected) }
        case .connect, .link, .routing:
            if case .connect = row.page { content.textProperties.font = .preferredFont(forTextStyle: .headline) }
            content.directionalLayoutMargins.top = 16
            content.directionalLayoutMargins.bottom = 16
        default: break
        }
        cell.setAccountContent(content)
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        let next: UIViewController
        let row = sections[path.section].rows[path.row]
        switch row.page {
        case .machine(let env):
            if localCopy(env) { reviewLocalWork(on: env) }
            else { onConnected(env) }
            return
        case .connect: openConnection(cloud: true); return
        case .link: openConnection(cloud: false); return
        case .routing: next = ReviewRoutingSettings(style: .insetGrouped)
        case .appearance: next = ReadingSettingsViewController(additionalSections: ToolVisibility.settings)
        case .threadRows: next = ThreadRowsViewController()
        case .input: next = ChatInputSettingsViewController()
        case .device: next = LocalSettingsViewController(workspace: workspace, saved: saved, widgets: widgets)
        case .readAloud: next = ReadAloudSettingsViewController(workspace: workspace)
        case .shared:
            let page = SharedItemsController(workspace: nil, start: nil)
            page.onCountChange = { [weak self] count in
                self?.hasShares = count > 0
                self?.reloadRows()
            }
            presentWorkspaceSheet(page)
            return
        case .server:
            guard let workspace else { return }
            next = ServerSettingsViewController(rpc: workspace.rpc, environment: workspace.environment, workspace: workspace)
        case .defaults:
            guard let workspace, let sessions = workspace.sessions, sessions.machines.count > 1,
                  workspace.environment.permissions.contains("orchestration:read") else { return }
            next = MachineDefaultsPage(sessions: sessions, selected: workspace.environment.id)
        case .workflows:
            guard let workspace else { return }
            next = workspace.workflows()
        case .schedules:
            guard let workspace else { return }
            next = workspace.schedules()
        }
        if navigationItem.searchController?.searchBar.text?.isEmpty == false {
            (next as? SettingsList)?.initialSearchMatch = row.detail
        }
        navigationController?.pushViewController(next, animated: true)
    }

    func openConnection(cloud: Bool) {
        let next: UIViewController
        if cloud {
            next = ConnectViewController(accounts: self)
        } else {
            next = PairViewController(onConnected: onConnected)
        }
        navigationController?.pushViewController(next, animated: true)
    }

    fileprivate func addRoute(to machine: SavedEnvironment) {
        let page = PairViewController(addingRouteTo: machine) { [self] route in
            routeSelected(route)
        }
        navigationController?.pushViewController(page, animated: true)
    }

    fileprivate func routeSelected(_ route: SavedEnvironment, keepingConnection: Bool = false) {
        didSave(route, keepingConnection: keepingConnection)
        if !Task.isCancelled { navigationController?.popToViewController(self, animated: true) }
    }

    func showRoutes(_ machine: SavedEnvironment) {
        performAction { [self] in
            let routes = try await EnvironmentAuth.shared.routes(for: machine.id)
            guard navigationController?.topViewController === self, !routes.isEmpty else { return }
            navigationController?.pushViewController(RoutesViewController(accounts: self, routes: routes), animated: true)
        }
    }

    override func tableView(_ tableView: UITableView, leadingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        guard case let .machine(env) = sections[path.section].rows[path.row].page else { return nil }
        let routes = UIContextualAction(style: .normal, title: String(localized: "Routes")) { [weak self] _, _, done in
            done(false)
            self?.showRoutes(env)
        }
        routes.backgroundColor = .systemBlue
        return UISwipeActionsConfiguration(actions: [routes])
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        guard case let .machine(env) = sections[path.section].rows[path.row].page else { return nil }
        let remove = UIContextualAction(style: .destructive, title: String(localized: "Remove")) { [weak self] _, _, done in
            done(false)
            self?.confirmRemoval(env)
        }
        return UISwipeActionsConfiguration(actions: [remove])
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt path: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard case let .machine(env) = sections[path.section].rows[path.row].page else { return nil }
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            UIMenu(children: [
                UIAction(title: String(localized: "Routes"), image: UIImage(systemName: "network")) { _ in self?.showRoutes(env) },
                UIAction(title: String(localized: "Add route"), image: UIImage(systemName: "plus")) { _ in self?.addRoute(to: env) },
                UIAction(title: String(localized: "Review local work"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    self?.reviewLocalWork(on: env)
                },
                UIAction(title: String(localized: "Remove"), image: UIImage(systemName: "trash"),
                         attributes: .destructive) { _ in self?.confirmRemoval(env) }
            ])
        }
    }

    private func confirmRemoval(_ env: SavedEnvironment) {
        navigationItem.searchController?.searchBar.resignFirstResponder()
        let alert = paneConfirmation(title: String(localized: "Remove \(machineName(env))?"),
            message: String(localized: "This deletes the connection, drafts, queued messages and recovery copies on this device. Your threads stay on the server."))
        alert.addAction(UIAlertAction(title: String(localized: "Review local work"), style: .default) { [weak self] _ in
            self?.reviewLocalWork(on: env)
        })
        alert.addAction(UIAlertAction(title: String(localized: "Remove"), style: .destructive) { [weak self] _ in
            self?.performAction {
                try await EnvironmentAuth.shared.remove(env.id)
                ReadAloud.stop(in: env.id)
                self?.onRemoved()
            }
        })
        present(alert, animated: true)
    }

    func localWork(for machine: SavedEnvironment? = nil, session: ConnectSession?) -> LocalWorkViewController {
        LocalWorkViewController(machine: machine, session: session, sessions: workspace?.sessions)
    }

    private func reviewLocalWork(on machine: SavedEnvironment) {
        let page = localWork(for: machine, session: machine.isCloud ? ConnectClient.shared.session : nil)
        navigationController?.pushViewController(page, animated: true)
    }
}

private final class RoutesViewController: SettingsList {
    private let accounts: AccountsViewController
    private var routes: [SavedEnvironment]
    private var inUse: SavedEnvironment?
    private var checking: Task<Void, Never>?

    init(accounts: AccountsViewController, routes: [SavedEnvironment]) {
        self.accounts = accounts
        self.routes = routes
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        refreshConnection(reload: true)
    }

    func refreshConnection(reload: Bool = false) {
        guard let selected = routes.first else { return }
        let active = accounts.activeMachine?(selected.id)?.environment
        guard reload || active != inUse else { return }
        inUse = active
        if checking == nil { title = accounts.machineName(selected) }
        var rows = routes.map { route in
            var label = route.settingsRoute
            if route == selected { label += " · " + String(localized: "Preferred") }
            if route == inUse { label += " · " + String(localized: "In use") }
            if route == selected { return Row(label, detail: route.settingsOrigin) }
            return Row(label, detail: route.settingsOrigin) { [weak self] in
                self?.check(route, replacing: selected)
            }
        }
        // Connect can renew a moved address while its previous socket is still active.
        if let inUse, !routes.contains(inUse) {
            rows.append(Row(inUse.settingsRoute + " · " + String(localized: "In use"), detail: inUse.settingsOrigin))
        }
        rows.append(Row(String(localized: "Add route"), symbol: "plus", accessory: .disclosure) { [weak self] in
            self?.accounts.addRoute(to: selected)
        })
        let footer = inUse == nil ? String(localized: "No active connection") : nil
        sections = [Section(String(localized: "Routes"), rows, footer: footer)]
    }

    private func check(_ route: SavedEnvironment, replacing selected: SavedEnvironment) {
        guard checking == nil else { return }
        tableView.allowsSelection = false
        let name = title
        let promoting = route == inUse
        if !promoting { title = String(localized: "Connecting…") + " " + route.address }
        checking = Task {
            defer {
                checking = nil
                title = name
                tableView.allowsSelection = true
            }
            do {
                if promoting {
                    guard let machine = accounts.activeMachine?(route.id) else { throw EnvironmentAuthError.routeChanged }
                    try await machine.preferActiveRoute(route, replacing: selected)
                } else {
                    try await EnvironmentAuth.shared.selectRoute(route, replacing: selected)
                }
                accounts.routeSelected(route, keepingConnection: promoting)
            } catch {
                if !Task.isCancelled { reportFailure(error) }
            }
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        checking?.cancel()
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = super.tableView(tableView, cellForRowAt: path)
        if path.row == 0 {
            cell.accessoryType = .checkmark
            cell.accessibilityTraits.insert(.selected)
        }
        return cell
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        guard checking == nil, path.row > 0, path.row < routes.count else { return nil }
        let route = routes[path.row]
        let remove = UIContextualAction(style: .destructive, title: String(localized: "Remove")) { [weak self] _, _, done in
            done(false)
            self?.performAction { try await self?.confirmRemoval(route) }
        }
        return UISwipeActionsConfiguration(actions: [remove])
    }

    private func confirmRemoval(_ route: SavedEnvironment) async throws {
        let confirmation = try await EnvironmentAuth.shared.prepareRouteRemoval(route)
        guard navigationController?.topViewController === self, checking == nil, presentedViewController == nil else { return }
        guard let origin = route.settingsOrigin else { throw EnvironmentAuthError.invalidLink }
        let warning = String(localized: "Removing this address may disconnect you from this machine.")
        let alert = paneConfirmation(title: String(localized: "Remove \(route.settingsRoute)?"),
                                     message: confirmation.inUse ? origin + "\n\n" + warning : origin)
        if alert.preferredStyle == .alert { alert.preferredAction = alert.actions.first }
        alert.addAction(UIAlertAction(title: String(localized: "Remove"), style: .destructive) { [weak self] _ in
            self?.performAction {
                try await EnvironmentAuth.shared.removeInactiveRoute(route, confirmation: confirmation)
                self?.routes.removeAll { $0 == route }
                self?.refreshConnection(reload: true)
            }
        })
        present(alert, animated: true)
    }
}

extension UITableViewCell {
    func setAccountContent(_ content: UIListContentConfiguration) {
        contentConfiguration = content
        accessibilityLabel = content.text
        accessibilityValue = content.secondaryText
        // A row with a switch can also expose the system symbol's spoken name.
        for case let icon as UIImageView in contentView.subviews {
            icon.isAccessibilityElement = false
            icon.accessibilityElementsHidden = true
        }
    }
}

@MainActor
func machineControls(name: String, isOn: Bool, enabled: Bool = true, reconnect: UIAction? = nil,
                     change: @escaping (Bool) -> Void) -> UIStackView {
    // UIKit reports a lone accessory switch's value in place of the connection status.
    let controls = UIStackView()
    controls.alignment = .center
    controls.spacing = 8
    if let reconnect {
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "arrow.clockwise")
        let button = UIButton(configuration: config)
        button.addAction(reconnect, for: .touchUpInside)
        button.accessibilityLabel = String(localized: "Reconnect \(name)")
        button.isEnabled = enabled
        button.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        controls.addArrangedSubview(button)
    }
    let toggle = RowSwitch()
    toggle.isOn = isOn
    toggle.isEnabled = enabled
    toggle.accessibilityLabel = String(localized: "Enable \(name)")
    toggle.addAction(UIAction { action in
        if let toggle = action.sender as? UISwitch { change(toggle.isOn) }
    }, for: .valueChanged)
    controls.addArrangedSubview(toggle)
    var size = controls.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    size.height = max(size.height, 44)
    controls.frame.size = size
    return controls
}

final class PairViewController: UIViewController, UITextFieldDelegate {
    private let onConnected: (SavedEnvironment) -> Void
    private let machine: SavedEnvironment?
    private let method = UISegmentedControl(items: [String(localized: "Pairing link"), String(localized: "Pairing code")])
    private let link = UITextField()
    private let address = UITextField()
    private let code = UITextField()
    private let destination = UILabel()
    private let connect = UIButton(type: .system)
    private var pairing: Task<Void, Never>?
    var incomingLink: String?

    init(addingRouteTo machine: SavedEnvironment? = nil, onConnected: @escaping (SavedEnvironment) -> Void) {
        self.machine = machine
        self.onConnected = onConnected
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = machine == nil ? String(localized: "Pair environment") : String(localized: "Add route")
        view.backgroundColor = .appBackground
        method.selectedSegmentIndex = 0
        method.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        method.addTarget(self, action: #selector(changeMethod), for: .valueChanged)
        // Changing secure entry on a focused field can discard the prefix on the next keystroke.
        for field in [link, code] {
            field.isSecureTextEntry = true
            field.textContentType = .oneTimeCode
            field.writingToolsBehavior = .none
            field.returnKeyType = .go
        }
        link.placeholder = String(localized: "Pairing link")
        link.keyboardType = .URL
        link.text = incomingLink
        incomingLink = nil
        address.placeholder = String(localized: "Address")
        address.keyboardType = .URL
        address.returnKeyType = .next
        code.placeholder = String(localized: "Pairing code")
        for field in [link, address, code] {
            field.font = .preferredFont(forTextStyle: .body)
            field.adjustsFontForContentSizeCategory = true
            field.backgroundColor = .secondarySystemBackground
            field.clearButtonMode = .whileEditing
            field.spellCheckingType = .no
            field.borderStyle = .roundedRect
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.smartDashesType = .no
            field.smartQuotesType = .no
            field.delegate = self
            field.accessibilityLabel = field.placeholder
            field.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
            field.addTarget(self, action: #selector(changed(_:)), for: .editingChanged)
        }
        destination.font = .preferredFont(forTextStyle: .footnote)
        destination.adjustsFontForContentSizeCategory = true
        destination.textColor = .secondaryLabel
        destination.numberOfLines = 0
        var config = UIButton.Configuration.filled()
        config.title = String(localized: "Connect")
        config.buttonSize = .large
        connect.configuration = config
        connect.addTarget(self, action: #selector(pair), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [method, link, address, code, destination, connect])
        if let machine {
            let target = visibleApprovalText(machine.name + " · " + machine.address)
            stack.insertArrangedSubview(promptLabel(target, style: .headline), at: 0)
        }
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        let scroll = UIScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.keyboardDismissMode = .interactive
        scroll.alwaysBounceVertical = true
        view.addSubview(scroll)
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            scroll.leadingAnchor.constraint(equalTo: view.readableContentGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.readableContentGuide.trailingAnchor),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 20),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -20),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor)
        ])
        update()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if view.window == nil {
            pairing?.cancel()
            link.text = nil
            code.text = nil
            update()
        }
    }

    private var usingLink: Bool { method.selectedSegmentIndex == 0 }

    @objc private func changeMethod() {
        link.text = nil
        code.text = nil
        update()
        (usingLink ? link : address).becomeFirstResponder()
    }

    // Divert a link pasted or typed into the public address field before it can display a secret.
    func textField(_ textField: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
        guard textField === address, string.contains(where: { "?#@".contains($0) }) else { return true }
        let value = (address.text ?? "") as NSString
        method.selectedSegmentIndex = 0
        changeMethod()
        // Use the active input session. UIKit can clear text assigned to a secure field on its first key.
        link.insertText(value.replacingCharacters(in: range, with: string))
        return false
    }

    @objc private func changed(_ field: UITextField) {
        if field === address { code.text = nil }
        update()
    }

    private var target: (url: URL, credential: String)? {
        if usingLink {
            guard let parsed = try? PairingLink(link.text ?? "") else { return nil }
            return (parsed.baseURL, parsed.credential)
        }
        guard let url = try? PairingLink.address(address.text ?? ""),
              let credential = code.text?.trimmingCharacters(in: .whitespacesAndNewlines), !credential.isEmpty else { return nil }
        return (url, credential)
    }

    private func update() {
        link.isHidden = !usingLink
        address.isHidden = usingLink
        code.isHidden = usingLink
        let target = target
        destination.text = target.map { String(localized: "Connect to \($0.url.absoluteString)") }
            ?? (usingLink ? String(localized: "In T3 Code, open Sharing & access and create a pairing link.")
                : String(localized: "Enter the pairing code from T3 Code."))
        connect.isEnabled = target != nil && pairing == nil
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === address { code.becomeFirstResponder() }
        else if connect.isEnabled { pair() }
        return false
    }

    @objc private func pair() {
        guard pairing == nil, let target else { return }
        view.endEditing(true)
        method.isEnabled = false
        for field in [link, address, code] { field.isEnabled = false }
        connect.isEnabled = false
        connect.configuration?.showsActivityIndicator = true
        pairing = Task {
            defer {
                pairing = nil
                method.isEnabled = true
                for field in [link, address, code] { field.isEnabled = true }
                connect.configuration?.showsActivityIndicator = false
                update()
            }
            do {
                let environment = try await EnvironmentAuth.shared.pair(
                    baseURL: target.url, credential: target.credential, addingRouteTo: machine)
                // A committed route must also replace the running session if this page just closed.
                if machine == nil { try Task.checkCancellation() }
                onConnected(environment)
            } catch { reportFailure(error) }
        }
    }
}
