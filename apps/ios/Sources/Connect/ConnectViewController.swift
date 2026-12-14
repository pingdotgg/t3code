import AuthenticationServices
import UIKit

private extension ConnectHostRequest {
    var name: String { visibleApprovalText(reported.hostName).replacingOccurrences(of: "\n", with: " ") }

    func details(email: String?) -> String {
        let system = [reported.platform, reported.arch, "T3 Code " + reported.version].joined(separator: " · ")
        var lines = [email, String(localized: "Reported by machine") + " · " + visibleApprovalText(system)].compactMap { $0 }
        if let observed {
            let location = [observed.city, observed.country].compactMap { $0 }.joined(separator: ", ")
            let network = [location, observed.asOrganization].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
            if !network.isEmpty { lines.append(String(localized: "Seen from") + " · " + visibleApprovalText(network)) }
        }
        if let date = try? Date(createdAt, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: createdAt.contains("."))) {
            lines.append(date.formatted(date: .abbreviated, time: .shortened))
        }
        if managedTunnelsEnabled { lines.append(String(localized: "Managed tunnel requested")) }
        if let verificationCode {
            lines.append("\n" + verificationCode)
            lines.append(status == "approved" ? String(localized: "Waiting for the machine to connect")
                         : String(localized: "Add this machine only if it shows the same code."))
        } else { lines.append(String(localized: "The key does not match. Reject this request.")) }
        return lines.joined(separator: "\n")
    }
}

final class ConnectViewController: UITableViewController {
    private enum Row {
        case signIn
        case provider(name: String, strategy: String)
        case email
        case code
        case environment(LinkedEnvironment)
        case host(ConnectHostRequest)
        case retryHosts
    }

    private let accounts: AccountsViewController
    private let client = ConnectClient.shared
    private let requests = ConnectRequests()
    private var rows: [Row] = []
    private var hostRows: [Row] = []
    private var hostWatch: Task<Void, Never>?
    private var followLinkUntil = Date.distantPast
    private var isEmpty: Bool { rows.isEmpty && hostRows.isEmpty }
    private var operation: Task<Void, Never>?
    private var started = false
    private var listing = false
    private var resettingAccount = false
    private var acceptedSession: ConnectSession?
    private var accountEmail: String?
    private var pendingEmail: String?

    init(accounts: AccountsViewController) {
        self.accounts = accounts
        super.init(style: .plain)
        title = "T3 Connect"
    }

    required init?(coder: NSCoder) { fatalError() }

    override func loadView() { tableView = AlertPresentingTable(frame: .zero, style: .plain) }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        tableView.estimatedRowHeight = 54
        let refresh = UIRefreshControl()
        refresh.addTarget(self, action: #selector(reloadList), for: .valueChanged)
        refreshControl = refresh
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { watchRequests(); return }
        started = true
        run(String(localized: "Opening T3 Connect…")) { controller in
            if try await !controller.client.isSignedIn() {
                try await controller.client.signIn()
            }
            try await controller.loadEnvironments()
        }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        hostWatch?.cancel()
        if isMovingFromParent || isBeingDismissed || navigationController?.isBeingDismissed == true {
            operation?.cancel()
            requests.cancelAll()
        }
    }

    private var hosts: [ConnectHostRequest]? {
        if case .retryHosts = hostRows.first { return nil }
        return hostRows.compactMap { row in
            guard case .host(let request) = row else { return nil }
            return request
        }
    }

    private func watchRequests(afterLoad: Bool = false) {
        hostWatch?.cancel()
        guard listing, let session = acceptedSession, operation == nil, viewIfLoaded?.window != nil else { return }
        hostWatch = Task { [weak self] in
            var initial = afterLoad
            while !Task.isCancelled, self != nil {
                await self?.refreshRequests(for: session, initial: initial)
                initial = false
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
            }
        }
    }

    private func refreshRequests(for session: ConnectSession, initial: Bool) async {
        func ready() -> Bool {
            guard !Task.isCancelled, operation == nil, !requests.busy, acceptedSession == session,
                  client.session == session, !tableView.isTracking, !tableView.isDecelerating,
                  let scene = view.window?.windowScene else { return false }
            // Hosted sign-in can still be dismissing when its initial account listing arrives.
            if initial { return scene.activationState == .foregroundActive || scene.activationState == .foregroundInactive }
            return presentedViewController == nil && scene.activationState == .foregroundActive
        }
        guard ready() else { return }
        let incoming = try? await client.hostRequests(for: session)
        guard ready() else { return }
        // A claimed request can disappear before the relay finishes registering the machine.
        if let incoming, let hosts, hosts.contains(where: { old in !incoming.contains { $0.requestId == old.requestId } }) {
            followLinkUntil = .now.addingTimeInterval(120)
        }
        var machines = client.listedMachines
        if followLinkUntil > .now, let refreshed = try? await client.environments(for: session) {
            guard ready() else { return }
            if refreshed.map(\.environmentId) != machines.map(\.environmentId) {
                followLinkUntil = .distantPast
                show(refreshed, email: accountEmail, hosts: incoming)
                return
            }
            machines = refreshed
        }
        if incoming != hosts { show(machines, email: accountEmail, hosts: incoming) }
    }

    @objc private func reloadList() {
        refreshControl?.endRefreshing()
        run(String(localized: "Loading servers…")) { controller in
            if try await controller.client.isSignedIn() {
                try await controller.loadEnvironments()
            } else {
                await controller.showSignInOptions()
            }
        }
    }

    private func loadEnvironments() async throws {
        guard let session = client.session else { throw ConnectError.signedOut }
        if session != acceptedSession {
            clearListing(String(localized: "Loading servers…"))
        }
        let change = try await EnvironmentAuth.shared.prepareAccount(session)
        try Task.checkCancellation()
        guard client.session == session else { throw ConnectError.signedOut }
        if let change {
            confirmSwitch(change)
            return
        }
        acceptedSession = session
        let environments = try await client.environments(for: session)
        try await accounts.reloadSaved()
        try Task.checkCancellation()
        guard client.session == session else { throw ConnectError.signedOut }
        show(environments, email: client.email, hosts: hosts)
    }

    private func clearListing(_ message: String) {
        requests.cancelAll()
        followLinkUntil = .distantPast
        acceptedSession = nil
        accountEmail = nil
        listing = false
        hostRows = []
        rows = []
        render()
        emptyState(message)
    }

    private func detachCloud(_ direct: [SavedEnvironment], message: String) {
        resettingAccount = true
        pendingEmail = nil
        clearListing(message)
        accounts.didResetCloud(direct)
    }

    func show(_ environments: [LinkedEnvironment], email: String?, hosts: [ConnectHostRequest]? = []) {
        listing = true
        accountEmail = email
        hostRows = hosts?.map(Row.host) ?? [.retryHosts]
        rows = environments.map(Row.environment)
        render()
        if isEmpty {
            emptyState(
                String(localized: "No linked servers"),
                detail: String(localized: "Turn on T3 Connect in Sharing & access on your computer."),
                retry: true
            )
        }
    }

    private func showSignInOptions() async {
        requests.cancelAll()
        followLinkUntil = .distantPast
        acceptedSession = nil
        listing = false
        accountEmail = nil
        hostRows = []
        let providers = await client.socialProviders()
        guard !Task.isCancelled else { return }
        rows = [.signIn] + providers.map { .provider(name: $0.name, strategy: $0.strategy) }
        if client.supportsEmailCode {
            rows.append(.email)
            if pendingEmail != nil { rows.append(.code) }
        }
        render()
    }

    private func run(_ message: String, _ action: @escaping (ConnectViewController) async throws -> Void) {
        guard operation == nil, !requests.busy else { return }
        hostWatch?.cancel()
        if isEmpty { emptyState(message) }
        tableView.allowsSelection = false
        operation = Task { [weak self] in
            guard let self else { return }
            defer {
                self.operation = nil
                self.tableView.allowsSelection = true
                self.refreshConnections()
                self.watchRequests(afterLoad: true)
            }
            do {
                try await action(self)
            } catch {
                if self.resettingAccount {
                    self.resettingAccount = false
                    let close = self.accounts.onRemoved
                    guard self.viewIfLoaded?.window != nil else { close(); return }
                    let alert = UIAlertController(title: "T3 Connect", message: error.localizedDescription, preferredStyle: .alert)
                    if await EnvironmentAuth.shared.pendingSignOut != nil {
                        alert.addAction(UIAlertAction(title: String(localized: "Retry"), style: .default) { [weak self] _ in
                            self?.run(String(localized: "Signing out…")) { controller in
                                controller.resettingAccount = true
                                try await controller.client.finishSignOut()
                                controller.resettingAccount = false
                                close()
                            }
                        })
                    }
                    alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default) { _ in close() })
                    self.present(alert, animated: true)
                    return
                }
                guard !Task.isCancelled else { return }
                if !self.client.hasSession {
                    await self.showSignInOptions()
                } else if self.isEmpty {
                    self.render()
                    self.emptyState(String(localized: "Could not load servers"), retry: true)
                }
                guard !Task.isCancelled, !(error is CancellationError),
                      (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin else { return }
                let alert = UIAlertController(title: "T3 Connect", message: error.localizedDescription, preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                self.present(alert, animated: true)
            }
        }
        refreshConnections()
    }

    private func render() {
        contentUnavailableConfiguration = nil
        var actions: [UIBarButtonItem] = []
        if listing {
            actions.append(UIBarButtonItem(systemItem: .done, primaryAction: UIAction { [weak self] _ in
                self?.accounts.finishConnecting()
            }))
        }
        if acceptedSession != nil {
            let signOut = UIAction(title: String(localized: "Sign Out"), image: UIImage(systemName: "rectangle.portrait.and.arrow.right"),
                                   attributes: .destructive) { [weak self] _ in self?.confirmSignOut() }
            var menu: [UIMenuElement] = []
            if !registered.isEmpty {
                menu.append(UIAction(title: String(localized: "Deregister server…"), image: UIImage(systemName: "minus.circle")) {
                    [weak self] _ in self?.chooseServerToDeregister()
                })
            }
            menu.append(signOut)
            actions.append(UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"), menu: UIMenu(children: menu)))
        }
        navigationItem.rightBarButtonItems = actions
        refreshConnections()
    }

    func refreshConnections() {
        guard isViewLoaded else { return }
        let ready = operation == nil && !requests.busy
        for item in navigationItem.rightBarButtonItems ?? [] { item.isEnabled = ready }
        tableView.reloadData()
    }

    private func confirmSwitch(_ change: EnvironmentAuth.AccountSwitch) {
        let title = String(localized: "Switch T3 Connect accounts?")
        let warning = String(localized: "Switching removes the previous account’s T3 Connect connections from this device. For machines without a direct connection, this permanently deletes drafts, messages queued on this device, unsaved file edits and recovery copies. Cancel to sign in again and keep your work.")
        emptyState(title, retry: true)
        let alert = UIAlertController(title: title, message: [client.email, warning].compactMap { $0 }.joined(separator: "\n\n"),
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in
            self?.run(String(localized: "Signing out…")) { controller in
                try await controller.client.cancelSwitch(change)
                controller.pendingEmail = nil
                await controller.showSignInOptions()
            }
        })
        alert.addAction(UIAlertAction(title: String(localized: "Delete and Switch"), style: .destructive) { [weak self] _ in
            let message = String(localized: "Loading servers…")
            self?.run(message) { controller in
                try await controller.client.switchAccount(change) { controller.detachCloud($0, message: message) }
                controller.resettingAccount = false
                controller.accounts.onChangedAccount()
            }
        })
        present(alert, animated: true)
    }

    private func confirmSignOut() {
        guard let session = acceptedSession else { return }
        let alert = paneConfirmation(
            title: String(localized: "Sign out of T3 Connect?"),
            message: String(localized: "Signing out removes T3 Connect connections from this device. For machines without a direct connection, this permanently deletes drafts, messages queued on this device, unsaved file edits and recovery copies."))
        alert.addAction(UIAlertAction(title: String(localized: "Review local work"), style: .default) { [weak self] _ in
            guard let self else { return }
            navigationController?.pushViewController(accounts.localWork(session: session), animated: true)
        })
        alert.addAction(UIAlertAction(title: String(localized: "Sign Out"), style: .destructive) { [weak self] _ in
            let message = String(localized: "Signing out…")
            self?.run(message) { controller in
                try await controller.client.signOut(session) { controller.detachCloud($0, message: message) }
                controller.resettingAccount = false
                controller.accounts.onRemoved()
            }
        })
        present(alert, animated: true)
    }

    private func emptyState(_ title: String, detail: String? = nil, retry: Bool = false) {
        var state = UIContentUnavailableConfiguration.empty()
        state.text = title
        state.secondaryText = detail
        if retry {
            state.button.title = String(localized: "Refresh")
            state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.reloadList() }
        }
        contentUnavailableConfiguration = state
    }

    private func signIn(provider: String? = nil) {
        run(String(localized: "Signing in…")) { controller in
            try await controller.client.signIn(provider: provider)
            try await controller.loadEnvironments()
        }
    }

    private func enterEmailOrCode(isCode: Bool) {
        let alert = UIAlertController(
            title: isCode ? String(localized: "Enter the code") : String(localized: "Sign in with email"),
            message: isCode ? pendingEmail : nil, preferredStyle: .alert
        )
        alert.addTextField { field in
            field.placeholder = isCode ? String(localized: "Verification code") : String(localized: "Email address")
            field.keyboardType = isCode ? .numberPad : .emailAddress
            field.textContentType = isCode ? .oneTimeCode : .emailAddress
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Continue"), style: .default) { [weak self, weak alert] _ in
            guard let value = alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !value.isEmpty else { return }
            self?.run(String(localized: "Signing in…")) { controller in
                if isCode {
                    try await controller.client.verifyCode(value)
                    controller.pendingEmail = nil
                    try await controller.loadEnvironments()
                } else {
                    try await controller.client.sendCode(to: value)
                    controller.pendingEmail = value
                    await controller.showSignInOptions()
                    if !Task.isCancelled { controller.enterEmailOrCode(isCode: true) }
                }
            }
        })
        present(alert, animated: true)
    }

    private func connect(_ id: String) {
        guard listing, operation == nil, let session = acceptedSession else { return }
        requests.start(id) { [client] in
            guard client.session == session else { throw ConnectError.signedOut }
            return try await client.connect(environmentID: id)
        } approvalCode: {
            ConnectRelay.verificationCode(try await EnvironmentAuth.shared.thumbprint())
        } saved: { [accounts] in
            accounts.didSave($0)
        } changed: { [weak self] in
            self?.refreshConnections()
        }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { hostRows.isEmpty ? 1 : 2 }

    private func items(_ section: Int) -> [Row] { !hostRows.isEmpty && section == 0 ? hostRows : rows }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { items(section).count }

    override func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        guard listing, !items(section).isEmpty else { return nil }
        let header = UITableViewHeaderFooterView(reuseIdentifier: nil)
        var content = header.defaultContentConfiguration()
        if !hostRows.isEmpty && section == 0 {
            content.text = String(localized: "Machines waiting to join")
        } else {
            content.text = String(localized: "Choose one or more machines")
        }
        content.textProperties.numberOfLines = 0
        header.contentConfiguration = content
        return header
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        isEmpty || section != tableView.numberOfSections - 1 ? nil : accountEmail
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        cell.backgroundColor = .appBackground
        cell.accessoryView = nil
        cell.isUserInteractionEnabled = true
        cell.accessoryType = .disclosureIndicator
        cell.accessibilityTraits = .button
        var content = cell.defaultContentConfiguration()
        content.directionalLayoutMargins.top = 14
        content.directionalLayoutMargins.bottom = 14
        content.imageProperties.tintColor = .label
        switch items(indexPath.section)[indexPath.row] {
        case .signIn:
            content.text = String(localized: "Sign in with T3 Connect")
            content.image = UIImage(systemName: "person.crop.circle")
        case .provider(let name, _):
            content.text = String(localized: "Continue with \(name)")
            content.image = UIImage(systemName: "arrow.up.right.square")
        case .email:
            content.text = String(localized: "Continue with email")
            content.image = UIImage(systemName: "envelope")
        case .code:
            content.text = String(localized: "Enter the code")
            content.secondaryText = pendingEmail
            content.image = UIImage(systemName: "number")
        case .retryHosts:
            content.image = UIImage(systemName: "arrow.clockwise")
            content.text = String(localized: "Couldn’t load machine requests. Retry")
            content.textProperties.color = .warningInk
            content.textProperties.numberOfLines = 0
        case .host(let host):
            content.image = UIImage(systemName: "desktopcomputer.badge.plus")
            content.text = host.name
            content.textProperties.numberOfLines = 0
            content.secondaryText = host.status == "approved" ? String(localized: "Waiting for the machine to connect")
                : String(localized: "Review request")
            if host.verificationCode == nil {
                content.secondaryText = String(localized: "The key does not match. Reject this request.")
                content.secondaryTextProperties.color = .deletionInk
            }
            content.secondaryTextProperties.numberOfLines = 0
            cell.isUserInteractionEnabled = !requests.busy
        case .environment(let environment):
            content.image = UIImage(systemName: "desktopcomputer")
            content.textProperties.numberOfLines = 0
            content.secondaryTextProperties.numberOfLines = 0
            cell.accessoryType = .none
            cell.accessoryView = machineControl(environment, content: &content)
        }
        cell.contentConfiguration = content
        cell.contentView.accessibilityElementsHidden = true
        cell.accessibilityLabel = content.text
        cell.accessibilityValue = content.secondaryText
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch items(indexPath.section)[indexPath.row] {
        case .signIn: signIn()
        case .provider(_, let strategy): signIn(provider: strategy)
        case .email: enterEmailOrCode(isCode: false)
        case .code: enterEmailOrCode(isCode: true)
        case .retryHosts: reloadList()
        case .host(let host): review(host)
        case .environment(let environment):
            let id = environment.environmentId
            if case .connecting = requests.states[id] {
                cancel(id)
            } else if requests.states[id] == nil, accounts.saved.contains(where: { $0.id == id && $0.isCloud }) {
                accounts.setEnabled(id, !accounts.enabled(id))
            } else {
                connect(id)
            }
        }
    }

    private func review(_ host: ConnectHostRequest) {
        guard let session = acceptedSession, client.session == session, !requests.busy else { return }
        guard host.isLive else { reloadList(); return }
        let alert = paneConfirmation(title: host.name, message: host.details(email: accountEmail))
        func add(_ title: String, _ decision: ConnectRelay.Decision) {
            alert.addAction(UIAlertAction(title: title, style: decision == .reject ? .destructive : .default) { [weak self] _ in
                self?.run(title) { page in
                    let result = try await page.client.decide(host, decision, for: session)
                    if decision == .approve { page.followLinkUntil = .now.addingTimeInterval(120) }
                    page.hostRows = page.hostRows.compactMap { row in
                        guard case .host(let old) = row, old.requestId == host.requestId else { return row }
                        return result.isLive ? .host(result) : nil
                    }
                    page.refreshConnections()
                    try await page.loadEnvironments()
                }
            })
        }
        if host.status == "pending", host.verificationCode != nil { add(String(localized: "Add machine"), .approve) }
        add(String(localized: "Reject"), .reject)
        present(alert, animated: true)
    }

    private var registered: [LinkedEnvironment] {
        rows.compactMap { row in
            guard case .environment(let machine) = row, machine.linkedAt != nil else { return nil }
            return machine
        }
    }

    private func chooseServerToDeregister() {
        guard let session = acceptedSession, client.session == session, !requests.busy else { return }
        let sheet = UIAlertController(title: String(localized: "Deregister server…"), message: nil, preferredStyle: .actionSheet)
        for machine in registered {
            let name = machineName(machine)
            sheet.addAction(UIAlertAction(title: name, style: .default) { [weak self] _ in
                guard let self, acceptedSession == session, let current = registered.first(where: {
                    $0.environmentId == machine.environmentId && $0.linkedAt == machine.linkedAt
                }), machineName(current) == name else { return }
                confirmDeregister(current)
            })
        }
        sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        sheet.popoverPresentationController?.sourceItem = navigationItem.rightBarButtonItems?.last
        present(sheet, animated: true)
    }

    private func confirmDeregister(_ machine: LinkedEnvironment) {
        guard let session = acceptedSession, client.session == session, !requests.busy else { return }
        let id = machine.environmentId
        let name = machineName(machine)
        let identity = [accountEmail, id].compactMap { $0 }.joined(separator: "\n")
        let warning = String(localized: "This removes the server and its managed tunnel from your T3 Connect account. Direct connections and drafts on this phone stay in place.")
        let alert = paneConfirmation(title: String(localized: "Deregister server?") + "\n" + name, message: identity + "\n\n" + warning)
        let remove = String(localized: "Deregister")
        alert.addAction(UIAlertAction(title: remove, style: .destructive) { [weak self] _ in
            self?.run(remove) { page in
                try await page.client.deregister(machine, for: session)
                page.requests.cancel(id)
                try await page.accounts.didDeregister(id)
                page.rows = page.client.listedMachines.map(Row.environment)
                page.render()
                try await page.loadEnvironments()
            }
        })
        present(alert, animated: true)
    }

    private func cancel(_ id: String) {
        requests.cancel(id)
        refreshConnections()
    }

    // Keep the same machine name on the switch, in the removal menu and at confirmation.
    private func machineName(_ environment: LinkedEnvironment) -> String {
        let id = environment.environmentId
        let linkedIDs = rows.compactMap { row -> String? in
            guard case .environment(let other) = row, other.label == environment.label, other.environmentId != id else { return nil }
            return other.environmentId
        }
        let savedIDs = accounts.saved.filter { $0.name == environment.label && $0.id != id }.map(\.id)
        return visibleApprovalText(MachineInbox.distinctName(environment.label, id: id, otherIDs: linkedIDs + savedIDs))
    }

    private func machineControl(_ environment: LinkedEnvironment, content: inout UIListContentConfiguration) -> UIView {
        let id = environment.environmentId
        let saved = accounts.saved.first { $0.id == id }
        let name = machineName(environment)
        content.text = name
        if let saved, saved.name != environment.label {
            content.text = name + " · " + accounts.machineName(saved)
        }
        let address = environment.endpoint.flatMap { endpoint -> String? in
            let url = endpoint.httpBaseUrl
            guard let host = url.host(), !host.isEmpty else { return nil }
            return url.port.map { host + ":" + String($0) } ?? host
        }
        func detail(_ message: String) -> String {
            [address, message].compactMap { $0 }.joined(separator: "\n")
        }
        let retry = UIAction { [weak self] _ in self?.connect(id) }
        func button(_ title: String, action: UIAction? = nil) -> UIButton {
            var config = UIButton.Configuration.plain()
            config.title = title
            let button = UIButton(configuration: config)
            button.accessibilityLabel = title + " · " + name
            button.addAction(action ?? retry, for: .touchUpInside)
            button.isEnabled = operation == nil
            button.sizeToFit()
            return button
        }
        switch requests.states[id] {
        case .connecting:
            content.secondaryText = detail(String(localized: "Connecting…"))
            return button(String(localized: "Cancel"), action: UIAction { [weak self] _ in self?.cancel(id) })
        case .approval(let code):
            let instruction = String(localized: "In Sharing & access on \(name), approve this device if the code matches.")
            content.secondaryText = detail(code + "\n" + instruction)
            return button(String(localized: "Continue"))
        case .failed(let message):
            content.secondaryText = detail(message)
            content.secondaryTextProperties.color = .warningInk
            return button(String(localized: "Retry"))
        case nil: break
        }
        if let saved {
            content.secondaryText = accounts.connectionLabel(saved)
            if !saved.isCloud { return button(String(localized: "Use T3 Connect")) }
        } else {
            content.secondaryText = address
        }
        let toggle = machineSwitch(name: name, enabled: saved != nil && accounts.enabled(id)) { [weak self] enabled in
            guard let self, operation == nil else { return }
            if saved != nil { accounts.setEnabled(id, enabled) }
            else if enabled { connect(id) }
        }
        toggle.isEnabled = operation == nil
        guard saved != nil else { return toggle }
        var config = UIButton.Configuration.plain()
        config.image = UIImage(systemName: "arrow.clockwise")
        let reconnect = UIButton(configuration: config)
        reconnect.addAction(retry, for: .touchUpInside)
        reconnect.accessibilityLabel = String(localized: "Reconnect \(name)")
        reconnect.isEnabled = operation == nil
        reconnect.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        reconnect.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        let controls = UIStackView(arrangedSubviews: [reconnect, toggle])
        controls.alignment = .center
        controls.spacing = 8
        controls.frame.size = controls.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        return controls
    }
}
