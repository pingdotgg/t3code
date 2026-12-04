import UIKit

final class AccountsViewController: UITableViewController {
    private weak var workspace: WorkspaceController?
    private let onConnected: (SavedEnvironment) -> Void
    private let onRemoved: () -> Void
    private let onChangedAccount: () -> Void
    private var saved: [SavedEnvironment] = []
    private var hasShares = false
    private enum Section { case environments, add, preferences, server }
    private var sections: [Section] {
        (saved.isEmpty ? [] : [.environments]) + [.add, .preferences] + (workspace == nil ? [] : [.server])
    }

    init(workspace: WorkspaceController?, onConnected: @escaping (SavedEnvironment) -> Void,
         onRemoved: @escaping () -> Void, onChangedAccount: @escaping () -> Void) {
        self.workspace = workspace
        self.onConnected = onConnected
        self.onRemoved = onRemoved
        self.onChangedAccount = onChangedAccount
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        if workspace != nil {
            title = String(localized: "Settings")
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        } else {
            let logo = UIImageView(image: UIImage(named: "t3-black-web-icon-512x512"))
            logo.contentMode = .scaleAspectFit
            logo.heightAnchor.constraint(equalToConstant: 96).isActive = true
            let heading = UILabel()
            heading.font = .preferredFont(forTextStyle: .largeTitle)
            heading.adjustsFontForContentSizeCategory = true
            heading.textAlignment = .center
            heading.text = "T3 Code"
            let header = UIStackView(arrangedSubviews: [logo, heading])
            header.axis = .vertical
            header.isAccessibilityElement = true
            header.accessibilityLabel = heading.text
            header.accessibilityTraits = .header
            header.isLayoutMarginsRelativeArrangement = true
            header.directionalLayoutMargins = .init(top: 44, leading: 0, bottom: 22, trailing: 0)
            header.frame.size.height = header.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize).height
            tableView.tableHeaderView = header
            navigationItem.backButtonTitle = String(localized: "Back")
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        refreshSharedItems()
        performAction { [self] in
            saved = try await EnvironmentAuth.shared.saved()
            tableView.reloadData()
        }
    }

    func refreshSharedItems() {
        guard workspace == nil, SharedItemsController.available else { return }
        if let page = presentedViewController?.children.first as? SharedItemsController { page.reload() }
        Task { [weak self] in
            let pending = (try? await SharedItemsController.pending().isEmpty) == false
            guard let self, hasShares != pending else { return }
            hasShares = pending
            tableView.reloadData()
        }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { sections.count }
    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        switch sections[section] {
        case .environments: saved.count
        case .add: 2
        case .preferences: hasShares ? 4 : 3
        case .server: workspace?.environment.permissions.contains("orchestration:read") == true ? 3 : 1
        }
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        sections[section] == .environments ? String(localized: "Environments") : nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        var content = cell.defaultContentConfiguration()
        cell.accessoryType = .disclosureIndicator
        switch sections[path.section] {
        case .environments:
            let env = saved[path.row]
            content.text = env.name
            content.secondaryText = env.address
            content.image = UIImage(systemName: env.isCloud ? "cloud" : "desktopcomputer")
            cell.accessoryType = env.id == workspace?.environment.id ? .checkmark : .none
        case .add:
            if path.row == 0 {
                content.text = saved.contains(where: \.isCloud) ? "T3 Connect" : String(localized: "Sign in with T3 Connect")
                content.image = UIImage(systemName: "cloud")
                content.textProperties.font = .preferredFont(forTextStyle: .headline)
            } else {
                content.text = String(localized: "Pair with a link")
                content.image = UIImage(systemName: "link")
            }
            content.directionalLayoutMargins.top = 16
            content.directionalLayoutMargins.bottom = 16
        case .preferences:
            let options = [(String(localized: "Appearance"), "textformat.size"),
                           (String(localized: "Chat input"), "keyboard"),
                           (String(localized: "This device"), "iphone"),
                           (String(localized: "Shared items"), "tray")]
            content.text = options[path.row].0
            content.image = UIImage(systemName: options[path.row].1)
        case .server:
            let options = [(String(localized: "Server settings"), "server.rack"),
                           (String(localized: "Workflows"), "arrow.triangle.branch"),
                           (String(localized: "Scheduled tasks"), "calendar.badge.clock")]
            content.text = options[path.row].0
            content.image = UIImage(systemName: options[path.row].1)
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt path: IndexPath) {
        tableView.deselectRow(at: path, animated: true)
        let next: UIViewController
        switch sections[path.section] {
        case .environments:
            onConnected(saved[path.row])
            return
        case .add:
            openConnection(cloud: path.row == 0)
            return
        case .preferences:
            switch path.row {
            case 0: next = ReadingSettingsViewController(additionalSections: ToolVisibility.settings)
            case 1: next = ChatInputSettingsViewController()
            case 3:
                let page = SharedItemsController(workspace: nil, start: nil)
                page.onCountChange = { [weak self] count in
                    self?.hasShares = count > 0
                    self?.tableView.reloadData()
                }
                present(UINavigationController(rootViewController: page), animated: true)
                return
            default: next = LocalSettingsViewController(workspace: workspace, saved: saved)
            }
        case .server:
            guard let workspace else { return }
            switch path.row {
            case 1: next = workspace.workflows()
            case 2: next = workspace.schedules()
            default:
                next = ServerSettingsViewController(rpc: workspace.rpc, environment: workspace.environment)
            }
        }
        navigationController?.pushViewController(next, animated: true)
    }

    func openConnection(cloud: Bool) {
        let next: UIViewController
        if cloud {
            next = ConnectViewController(onConnected: onConnected, onSignOut: onRemoved, onChangedAccount: onChangedAccount)
        } else {
            next = PairViewController(onConnected: onConnected)
        }
        navigationController?.pushViewController(next, animated: true)
    }

    override func tableView(_ tableView: UITableView, trailingSwipeActionsConfigurationForRowAt path: IndexPath) -> UISwipeActionsConfiguration? {
        guard sections[path.section] == .environments else { return nil }
        let env = saved[path.row]
        let remove = UIContextualAction(style: .destructive, title: String(localized: "Remove")) { [weak self] _, _, done in
            done(false)
            self?.confirmRemoval(env)
        }
        return UISwipeActionsConfiguration(actions: [remove])
    }

    override func tableView(_ tableView: UITableView, contextMenuConfigurationForRowAt path: IndexPath,
                            point: CGPoint) -> UIContextMenuConfiguration? {
        guard sections[path.section] == .environments else { return nil }
        let env = saved[path.row]
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            UIMenu(children: [UIAction(title: String(localized: "Remove"), image: UIImage(systemName: "trash"),
                                       attributes: .destructive) { _ in self?.confirmRemoval(env) }])
        }
    }

    private func confirmRemoval(_ env: SavedEnvironment) {
        let alert = UIAlertController(title: String(localized: "Remove \(env.name)?"),
            message: String(localized: "This removes its connection and drafts on this device. Your threads stay on the server."),
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Remove"), style: .destructive) { [weak self] _ in
            self?.performAction {
                try await EnvironmentAuth.shared.remove(env.id)
                self?.onRemoved()
            }
        })
        present(alert, animated: true)
    }
}

final class PairViewController: UIViewController, UITextFieldDelegate {
    private let onConnected: (SavedEnvironment) -> Void
    private let link = UITextField()
    private let code = UITextField()
    private let destination = UILabel()
    private let connect = UIButton(type: .system)
    private var pairing: Task<Void, Never>?
    var incomingLink: String?

    init(onConnected: @escaping (SavedEnvironment) -> Void) {
        self.onConnected = onConnected
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Pair environment")
        view.backgroundColor = .black
        link.placeholder = String(localized: "Pairing link or server URL")
        link.text = incomingLink
        link.keyboardType = .URL
        link.returnKeyType = .next
        code.placeholder = String(localized: "Pairing code")
        code.returnKeyType = .go
        code.isSecureTextEntry = true
        for field in [link, code] {
            field.borderStyle = .roundedRect
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.smartDashesType = .no
            field.smartQuotesType = .no
            field.delegate = self
            field.accessibilityLabel = field.placeholder
            field.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
            field.addTarget(self, action: #selector(changed), for: .editingChanged)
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
        let stack = UIStackView(arrangedSubviews: [link, code, destination, connect])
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
        changed()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if view.window == nil { pairing?.cancel() }
    }

    @objc private func changed() {
        let parsed = try? PairingLink(link.text ?? "")
        code.isHidden = parsed != nil
        link.isSecureTextEntry = parsed != nil
        destination.text = parsed.map { String(localized: "Connect to \($0.baseURL.absoluteString)") }
            ?? String(localized: "In T3 Code, open Sharing & access and create a pairing link.")
        connect.isEnabled = parsed != nil || (!(link.text ?? "").isEmpty && !(code.text ?? "").isEmpty)
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if connect.isEnabled { pair() } else { code.becomeFirstResponder() }
        return true
    }

    @objc private func pair() {
        guard connect.isEnabled, pairing == nil else { return }
        let value = (link.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let credential = (code.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasLink = code.isHidden
        view.endEditing(true)
        link.isEnabled = false
        code.isEnabled = false
        connect.isEnabled = false
        connect.configuration?.showsActivityIndicator = true
        pairing = Task {
            defer {
                pairing = nil
                link.isEnabled = true
                code.isEnabled = true
                connect.configuration?.showsActivityIndicator = false
                changed()
            }
            do {
                let environment: SavedEnvironment
                if hasLink {
                    environment = try await EnvironmentAuth.shared.pair(value)
                } else {
                    let url = try PairingLink.address(value)
                    environment = try await EnvironmentAuth.shared.pair(baseURL: url, credential: credential)
                }
                try Task.checkCancellation()
                onConnected(environment)
            } catch { reportFailure(error) }
        }
    }
}
