import UIKit

@MainActor private func configureField(_ field: UITextField, label: String, secret: Bool = false) {
    field.placeholder = label
    field.accessibilityLabel = label
    field.autocapitalizationType = .none
    field.autocorrectionType = .no
    field.spellCheckingType = .no
    field.smartQuotesType = .no
    field.smartDashesType = .no
    field.isSecureTextEntry = secret
}

final class ClaudeAccountEditor: SettingsList, UITextFieldDelegate {
    private weak var settings: ServerSettingsViewController?
    private let id: String?
    private let name = UITextField()
    private let folder = UITextField()
    private lazy var cells = [ProjectFormCell(name), ProjectFormCell(folder)]

    init(settings: ServerSettingsViewController, id: String?) {
        self.settings = settings
        self.id = id
        super.init(style: .insetGrouped)
        title = id == nil ? String(localized: "Add Claude account") : String(localized: "Edit Claude account")
        let instance = id.map { settings.config["settings"]["providerInstances"][$0] } ?? .null
        name.text = instance["displayName"].string
        folder.text = instance["config"]["homePath"].string
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        guard let settings else { return }
        let account = String(localized: "Account name")
        let path = String(localized: "Claude config folder")
        let help = String(localized: "Use a config folder on \(settings.environmentName) where you already signed in with the Claude CLI.")
        sections = [Section(account, [Row(account)]), Section(path, [Row(path)], footer: help)]
        configureField(name, label: account)
        configureField(folder, label: path)
        for field in [name, folder] {
            field.placeholder = nil
            field.font = .preferredFont(forTextStyle: .body)
            field.adjustsFontForContentSizeCategory = true
            field.clearButtonMode = .whileEditing
            field.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
            field.delegate = self
            field.addAction(UIAction { [weak self] _ in self?.update() }, for: .editingChanged)
        }
        name.returnKeyType = .next
        folder.returnKeyType = .done
        tableView.keyboardDismissMode = .interactive
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: id == nil ? String(localized: "Add") : String(localized: "Save"),
            style: .done, target: self, action: #selector(save))
        update()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if name.window != nil { name.becomeFirstResponder() }
    }

    override func tableView(_ tableView: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
        let cell = cells[path.section]
        cell.backgroundColor = .secondarySystemGroupedBackground
        return cell
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === name { folder.becomeFirstResponder() }
        else { folder.resignFirstResponder() }
        return false
    }

    func update() {
        guard let settings else { return }
        let writable = settings.writable && (id.map(settings.preferences.canEditClaude) ?? settings.preferences.canAddClaude)
        name.isEnabled = writable
        folder.isEnabled = writable
        let filled = [name, folder].allSatisfy { !($0.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        navigationItem.rightBarButtonItem?.isEnabled = writable && (id != nil || filled)
    }

    @objc private func save() {
        guard let settings, settings.active === self, settings.writable,
              let input = settings.preferences.saveClaude(id, name: name.text ?? "", folder: folder.text ?? "") else {
            failure(String(localized: "This account cannot be changed."))
            return
        }
        settings.write(input) { [weak self] in
            guard let self, self.settings?.active === self else { return }
            navigationController?.popViewController(animated: true)
        }
        update()
    }
}

extension ServerSettingsViewController {
    func editClaude(_ id: String?) {
        guard writable, id.map(preferences.canEditClaude) ?? preferences.canAddClaude else { return }
        navigationController?.pushViewController(ClaudeAccountEditor(settings: self, id: id), animated: true)
    }

    func confirmRemoveClaude(_ id: String, name: String) {
        let page = active
        confirm(String(localized: "Remove \(name)?"),
                message: String(localized: "This removes the account from the model picker on \(environmentName). The folder and its sign-in stay on the server."),
                action: String(localized: "Remove"), destructive: true) { [weak self, weak page] in
            guard let self else { return }
            write(preferences.removeClaude(id)) { [weak self, weak page] in
                guard let self, active === page else { return }
                navigationController?.popViewController(animated: true)
            }
        }
    }
}

final class ProviderAccountViewController: UIViewController {
    private weak var settings: ServerSettingsViewController?
    private let id: String
    private var subscription: Task<Void, Never>?
    private var state: JSON = .null
    private var failed = false
    private var pending = false
    private var errorMessage: String?
    private var revealedEmail: String?
    private let summary = UIStackView()
    private let output = UITextView()
    private lazy var terminalHeight = output.heightAnchor.constraint(equalToConstant: 220)
    private let form = UIStackView()
    private let actions = UIStackView()
    private var prompt: ProviderSignIn.Form?
    private var fields: [String: UITextField] = [:]

    init(settings: ServerSettingsViewController, id: String) {
        self.settings = settings
        self.id = id
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { subscription?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .appBackground
        navigationItem.largeTitleDisplayMode = .never
        let scroll = UIScrollView()
        scroll.keyboardDismissMode = .interactive
        scroll.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(scroll)
        output.backgroundColor = .clear
        output.isEditable = false
        output.adjustsFontForContentSizeCategory = true
        let stack = UIStackView(arrangedSubviews: [summary, output, form, actions])
        for group in [stack, summary, form, actions] {
            group.axis = .vertical
            group.spacing = 12
        }
        stack.translatesAutoresizingMaskIntoConstraints = false
        scroll.addSubview(stack)
        NSLayoutConstraint.activate([
            scroll.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
            scroll.topAnchor.constraint(equalTo: view.topAnchor),
            scroll.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            stack.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 20),
            stack.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -20),
            stack.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 16),
            stack.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor, constant: -20),
            stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40)
        ])
        render()
    }

    private var account: ProviderSignIn? {
        guard let provider = settings?.preferences.signInProvider(id), state["instanceId"].string == id else { return nil }
        return ProviderSignIn(provider: provider, state: state)
    }

    private func subscribe(_ rpc: RPCClient) {
        subscription = Task { [weak self, id] in
            do {
                for try await value in try await rpc.stream("provider.auth.subscribe", ["instanceId": .string(id)]) {
                    guard !Task.isCancelled, let self else { return }
                    guard value["instanceId"].string == id else { break }
                    state = value
                    render()
                }
            } catch {
                // A closed stream and a failed subscription both need a fresh snapshot.
            }
            guard !Task.isCancelled, let self else { return }
            state = .null
            failed = true
            render()
        }
    }

    func render() {
        guard isViewLoaded else { return }
        for view in summary.arrangedSubviews + actions.arrangedSubviews { view.removeFromSuperview() }
        let current = account
        if current == nil { revealedEmail = nil }
        showForm(current?.form)
        showOutput(current?.interaction ?? .null)
        guard let settings, let provider = settings.preferences.signInProvider(id) else {
            subscription?.cancel()
            subscription = nil
            state = .null
            failed = false
            summary.addArrangedSubview(promptLabel(String(localized: "This provider is unavailable.")))
            return
        }
        title = provider["displayName"].string ?? id
        if subscription == nil { subscribe(settings.rpc) }
        guard let current else {
            if failed {
                summary.addArrangedSubview(promptLabel(String(localized: "Could not load provider sign-in.")))
                actions.addArrangedSubview(promptButton(String(localized: "Try again")) { [weak self] in
                    self?.failed = false
                    self?.subscription = nil
                    self?.render()
                })
            } else {
                summary.addArrangedSubview(promptLabel(String(localized: "Loading…")))
            }
            return
        }
        summary.addArrangedSubview(promptLabel(status(current)))
        let email = current.signedIn && !current.active && provider["enabled"] == true ? provider["auth"]["email"].string : nil
        if revealedEmail != email { revealedEmail = nil }
        if let email {
            let button = promptButton(revealedEmail ?? String(localized: "Show email")) { [weak self] in
                self?.revealedEmail = self?.revealedEmail == nil ? email : nil
                self?.render()
            }
            if revealedEmail != nil { button.accessibilityHint = String(localized: "Hide email") }
            summary.addArrangedSubview(button)
        }
        if let errorMessage { summary.addArrangedSubview(promptLabel(errorMessage, color: .warningInk)) }
        if current.active { showInteraction(current) } else { showOptions(current) }
        for control in (summary.arrangedSubviews + form.arrangedSubviews + actions.arrangedSubviews).compactMap({ $0 as? UIControl }) {
            control.isEnabled = settings.writable && !pending
        }
    }

    private func status(_ account: ProviderSignIn) -> String {
        if account.active || state["phase"] == "failed" || state["phase"] == "cancelled",
           let message = state["message"].string { return message }
        if account.active { return String(localized: "Waiting for sign-in…") }
        if account.provider["enabled"] != true { return String(localized: "Disabled") }
        if account.signedIn { return String(localized: "Signed in") }
        if account.discovering { return String(localized: "Discovering sign-in methods…") }
        if account.external { return String(localized: "Follow the provider’s instructions to sign in on the server.") }
        if account.provider["installed"] != true { return String(localized: "Not installed") }
        return account.usesCredentials ? String(localized: "Connect to load models") : String(localized: "Not signed in")
    }

    private func showOptions(_ account: ProviderSignIn) {
        if account.external, let url = ProviderSignIn.webURL(account.provider["setup"]["documentationUrl"]) {
            actions.addArrangedSubview(promptButton(String(localized: "Documentation")) { [weak self] in self?.open(url) })
        }
        if account.canStart {
            let title = account.signedIn ? String(localized: "Change account")
                : account.usesCredentials ? String(localized: "Connect") : String(localized: "Sign in")
            let button = promptButton(title, primary: true) { [weak self] in self?.start(nil) }
            if account.methods.count > 1 {
                button.menu = UIMenu(children: account.methods.compactMap { method in
                    guard let id = method["id"].string, let name = method["name"].string else { return nil }
                    return UIAction(title: name) { [weak self] _ in self?.start(id) }
                })
                button.showsMenuAsPrimaryAction = true
            }
            actions.addArrangedSubview(button)
        }
        for method in account.methods where method["canRemove"] == true {
            guard let name = method["name"].string, let methodID = method["id"].string else { continue }
            let label = String(localized: "Remove incomplete connection (\(name))")
            let button = promptButton(label) { [weak self] in
                self?.settings?.confirm(label, action: String(localized: "Remove"), destructive: true) { [weak self] in
                    guard let self, let current = self.account, !current.active, current.methods.contains(method) else { return }
                    run("provider.auth.removeMethod", ["instanceId": .string(id), "methodId": .string(methodID)])
                }
            }
            button.tintColor = .deletionInk
            actions.addArrangedSubview(button)
        }
        if account.canLogout {
            let button = promptButton(String(localized: "Sign out")) { [weak self] in self?.signOut() }
            button.tintColor = .deletionInk
            actions.addArrangedSubview(button)
        }
    }

    private func start(_ method: String?) {
        guard let account, account.canStart else { return }
        var input: JSON = ["instanceId": .string(id)]
        if let method {
            guard account.methods.contains(where: { $0["id"].string == method }) else { return }
            input["methodId"] = .string(method)
        } else if account.methods.count > 1 { return }
        run("provider.auth.start", input)
    }

    private func signOut() {
        guard let settings, let auth = account?.provider["auth"] else { return }
        settings.confirm(String(localized: "Sign out?"),
                         message: String(localized: "Running threads that use this account on \(settings.environmentName) will stop. Their history will stay available."),
                         action: String(localized: "Sign out"), destructive: true) { [weak self] in
            guard let self, let account, account.canLogout, account.provider["auth"] == auth else { return }
            run("provider.auth.logout", ["instanceId": .string(id)])
        }
    }

    private func showInteraction(_ account: ProviderSignIn) {
        guard let flow = account.flow else { return }
        let interaction = account.interaction
        if interaction["type"] == "deviceCode" {
            summary.addArrangedSubview(promptLabel(String(localized: "Enter this code on the sign-in page.")))
        }
        if let url = account.url {
            let button = promptButton(String(localized: "Open sign-in page"), primary: true) { [weak self] in
                guard let self, let current = self.account, current.flow == flow, current.url == url,
                      current.interaction["id"] == interaction["id"] else { return }
                if current.interaction["type"] == "browser", current.interaction["requiresConsent"] == true {
                    guard let input = current.response(["type": "browser", "action": "accept"]) else { return }
                    run("provider.auth.respond", input) { [weak self] in self?.open(url) }
                } else { open(url) }
            }
            button.accessibilityHint = url.host
            summary.addArrangedSubview(button)
        }
        actions.addArrangedSubview(promptButton(String(localized: "Cancel sign-in")) { [weak self] in
            guard let self, self.account?.flow == flow else { return }
            run("provider.auth.cancel", ["instanceId": .string(id), "flowId": .string(flow)])
        })
    }

    private func showOutput(_ interaction: JSON) {
        let terminal = interaction["type"] == "terminal"
        let text = terminal
            ? interaction["output"].string?.replacingOccurrences(of: "\u{1b}\\[[0-?]*[ -/]*[@-~]", with: "", options: .regularExpression)
            : interaction["userCode"].string
        terminalHeight.isActive = terminal
        output.isHidden = text == nil
        output.isScrollEnabled = terminal
        guard output.text != (text ?? "") else { return }
        output.font = .preferredFont(forTextStyle: terminal ? .callout : .title2)
        output.text = text
        if terminal { output.scrollRangeToVisible(NSRange(location: output.text.utf16.count, length: 0)) }
    }

    private func showForm(_ next: ProviderSignIn.Form?) {
        guard prompt != next else { return }
        prompt = next
        for field in fields.values { field.text = nil }
        fields.removeAll()
        for view in form.arrangedSubviews { view.removeFromSuperview() }
        guard let next else { return }
        let title: String
        switch next.kind {
        case .callback:
            addField("callback", String(localized: "Final localhost URL"), secret: true)
            title = String(localized: "Continue")
        case .terminal:
            addField("input", String(localized: "Terminal response"), secret: true)
            title = String(localized: "Send response")
        case let .credentials(entries):
            for field in entries {
                guard let name = field["name"].string, let label = field["label"].string else { continue }
                addField(name, label, secret: field["secret"] != false)
            }
            title = String(localized: "Connect")
        }
        form.addArrangedSubview(promptButton(title, primary: true) { [weak self] in
            guard let self, let account, prompt == next else { return }
            guard let request = account.submission(next, values: fields.mapValues { $0.text ?? "" }) else {
                errorMessage = String(localized: "Check the sign-in fields and try again.")
                render()
                return
            }
            run(request.method, request.input) { [weak self] in
                guard let self, prompt == next else { return }
                for field in fields.values { field.text = nil }
            }
        })
    }

    private func addField(_ name: String, _ label: String, secret: Bool) {
        let field = UITextField()
        configureField(field, label: label, secret: secret)
        field.font = .preferredFont(forTextStyle: .body)
        field.adjustsFontForContentSizeCategory = true
        field.borderStyle = .roundedRect
        field.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        fields[name] = field
        form.addArrangedSubview(promptLabel(label, style: .subheadline))
        form.addArrangedSubview(field)
    }

    private func open(_ url: URL) {
        guard settings?.active === self else { return }
        UIApplication.shared.open(url) { [weak self] opened in
            self?.errorMessage = opened ? nil : String(localized: "Could not open the page.")
            self?.render()
        }
    }

    private func run(_ method: String, _ input: JSON, success: (() -> Void)? = nil) {
        guard !pending, let settings, settings.writable, settings.active === self, account != nil else { return }
        pending = true
        errorMessage = nil
        render()
        Task { [weak self, rpc = settings.rpc] in
            do {
                _ = try await rpc.call(method, input)
                success?()
            } catch {
                self?.errorMessage = String(localized: "Could not update provider sign-in.")
            }
            self?.pending = false
            self?.render()
        }
    }
}
