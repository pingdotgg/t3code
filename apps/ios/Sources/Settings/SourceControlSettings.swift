import UIKit

struct SourceControlProvider {
    let kind: String
    let label: String
    let available: Bool
    let signedIn: Bool
    let appSignIn: Bool
    let summary: String

    init?(_ item: JSON) {
        guard let kind = item["kind"].string, !kind.isEmpty, let label = item["label"].string else { return nil }
        self.kind = kind
        self.label = label
        available = item["status"] == "available"
        signedIn = available && item["auth"]["status"] == "authenticated"
        appSignIn = kind == "github" && item["appSignIn"] == true
        func value(_ field: JSON) -> String? { field["value"].string ?? field.string }
        let status = item["auth"]["status"] == "unknown" ? String(localized: "Unknown") :
            signedIn ? String(localized: "Signed in") : String(localized: "Not signed in")
        let detail = available ? value(item["auth"]["detail"]) : item["installHint"].string
        summary = [available ? status : String(localized: "Unavailable"), value(item["auth"]["account"]),
                   detail, value(item["version"])].compactMap { $0 }.joined(separator: " · ")
    }

    func offered(in options: [String: Bool]) -> Bool { options[kind] ?? (kind == "github") }

    var publicHost: String? {
        switch kind {
        case "github": "github.com"
        case "tanstack-source": "source.tanstack.com"
        default: nil
        }
    }

    static func host(_ input: String) -> String? {
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let parts = URLComponents(string: "https://" + name), let host = parts.host,
              !host.isEmpty, parts.user == nil, parts.password == nil, parts.path.isEmpty,
              parts.query == nil, parts.fragment == nil, parts.url != nil,
              parts.port.map({ (1...65535).contains($0) }) != false,
              name == host + (parts.port.map { ":\($0)" } ?? ""),
              host.utf8.allSatisfy({ $0 == 45 || $0 == 46 || (48...57).contains($0) || (97...122).contains($0) }),
              host.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({
                  !$0.isEmpty && $0.first != "-" && $0.last != "-"
              }) else { return nil }
        return name
    }

    static func saved(_ value: JSON) -> Bool {
        if let text = value.string { return !text.isEmpty }
        return value.object != nil
    }
}

final class SourceControlSettings: SettingsList {
    private weak var settings: ServerSettingsViewController?
    private var source: RPCSubscription?
    private var providers: [SourceControlProvider] = []
    private var discovery: Task<Void, Never>?
    private var signIn: Task<Void, Never>?
    private var prompt: (code: String, url: URL)?
    private var message: String?

    init(_ settings: ServerSettingsViewController) {
        self.settings = settings
        super.init(style: .insetGrouped)
        navigationItem.setTitle(String(localized: "Source control providers"), machine: settings.environmentName)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { discovery?.cancel(); signIn?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.scan() }, for: .valueChanged)
        scan()
    }

    private func scan() {
        discovery?.cancel()
        guard let settings, let current = settings.updateSource else {
            source = nil
            refreshControl?.endRefreshing()
            render()
            return
        }
        discovery = Task { [weak self, rpc = settings.rpc] in
            let result = try? await rpc.call("server.discoverSourceControl", [:], whileActive: current)
            guard !Task.isCancelled, let self else { return }
            discovery = nil
            refreshControl?.endRefreshing()
            let items = result?["sourceControlProviders"].array
            source = items == nil ? nil : current
            providers = items?.compactMap(SourceControlProvider.init) ?? []
            render()
        }
        render()
    }

    private var retry: Section {
        let row = Row(String(localized: "Try again"), symbol: "arrow.clockwise", color: .tintColor) { [weak self] in self?.scan() }
        return Section(nil, [discovery == nil ? row : Row(String(localized: "Loading…"))])
    }

    func render() {
        guard let settings, let source, settings.updateSource == source else {
            sections = [retry]
            (navigationController?.topViewController as? SettingsPane)?.rebuild()
            return
        }
        let rows = providers.map { provider in
            Row(provider.label, detail: provider.summary, symbol: provider.signedIn ? "checkmark.circle" : "circle",
                accessory: .disclosure) { [weak self] in
                guard let self, let settings = self.settings else { return }
                settings.push(provider.label) { [weak self] _ in self?.details(provider.kind) ?? [] }
            }
        }
        sections = [Section(nil, rows.isEmpty ? [Row(String(localized: "No results"))] : rows)]
        (navigationController?.topViewController as? SettingsPane)?.rebuild()
    }

    private func writable(_ path: String, on current: RPCSubscription) -> Bool {
        guard let settings, settings.updateSource == current, current == source else { return false }
        return settings.writable && settings.preferences.allows(path)
    }

    private func details(_ kind: String) -> [Section] {
        guard let settings, let source, source == settings.updateSource,
              let provider = providers.first(where: { $0.kind == kind }) else { return [retry] }
        let values = settings.config["settings"]
        let offered = values["offeredSourceControlProviders"].object?.compactMapValues(\.bool) ?? [:]
        let path = "offeredSourceControlProviders." + kind
        let toggle: ((Bool) -> Void)? = writable(path, on: source) ? { [weak self] enabled in
            guard let self, writable(path, on: source) else { return }
            self.settings?.write(["patch": ["offeredSourceControlProviders": .object([kind: .bool(enabled)])]], whileActive: source)
        } : nil
        var result = [Section(settings.environmentName, [
            Row(String(localized: "Show in Add project"), detail: provider.summary,
                accessory: .toggle(provider.offered(in: offered), toggle))
        ])]
        let saved = values["sourceControlHosts"][kind]
        if provider.appSignIn || (kind == "github" && SourceControlProvider.saved(saved["signIns"]["github.com"])) {
            result.append(github(saved["signIns"], on: source))
        }
        if let host = provider.publicHost {
            let tokens = saved["tokens"].object ?? [:]
            var hosts = tokens.keys.filter { $0 != host && SourceControlProvider.saved(tokens[$0] ?? .null) }.sorted()
            hosts.insert(host, at: 0)
            var rows = hosts.map { name in
                field(provider, key: "tokens", title: name, value: tokens[name] ?? .null, host: name, on: source)
            }
            if writable("sourceControlHosts.\(kind).tokens", on: source) {
                rows.append(Row(String(localized: "Add host"), symbol: "plus", color: .tintColor) { [weak self] in
                    self?.addHost(provider, on: source)
                })
            }
            result.append(Section(String(localized: "Access token"), rows))
        } else if kind == "bitbucket" || kind == "gitcafe" {
            let fields = kind == "gitcafe" ? [("token", String(localized: "Access token"))] :
                [("accessToken", String(localized: "Access token")), ("email", String(localized: "Atlassian account email")),
                 ("apiToken", String(localized: "API token"))]
            result.append(Section(nil, fields.map { field(provider, key: $0.0, title: $0.1, value: saved[$0.0], on: source) }))
        }
        return result
    }

    private func field(_ provider: SourceControlProvider, key: String, title: String, value: JSON,
                       host: String? = nil, on source: RPCSubscription) -> Row {
        let saved = SourceControlProvider.saved(value)
        let detail = key == "email" ? value.string : saved ? String(localized: "Saved securely") : nil
        let edit = writable("sourceControlHosts.\(provider.kind).\(key)", on: source)
        return Row(title, detail: detail, symbol: key == "email" ? "envelope" : "key", accessory: edit ? .disclosure : .none,
                   action: edit ? { [weak self] in self?.edit(provider, key: key, title: title, value: value, host: host, on: source) } : nil)
    }

    // Enter the host separately. A name and a secure field together trigger a password-save prompt.
    private func addHost(_ provider: SourceControlProvider, on source: RPCSubscription) {
        guard let settings, writable("sourceControlHosts.\(provider.kind).tokens", on: source) else { return }
        let dialog = UIAlertController(title: String(localized: "Add host"), message: settings.updateMachine, preferredStyle: .alert)
        dialog.addTextField { input in
            input.placeholder = String(localized: "Host name")
            input.autocapitalizationType = .none
            input.autocorrectionType = .no
            input.keyboardType = .URL
        }
        dialog.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        dialog.addAction(UIAlertAction(title: String(localized: "Continue"), style: .default) { [weak self, weak dialog] _ in
            guard let self, let settings = self.settings, let page = settings.active as? SettingsPane else { return }
            guard let host = SourceControlProvider.host(dialog?.textFields?.first?.text ?? "") else {
                return page.failure(String(localized: "Enter a valid host name."))
            }
            let saved = settings.config["settings"]["sourceControlHosts"][provider.kind]["tokens"][host]
            edit(provider, key: "tokens", title: host, value: saved, host: host, on: source)
        })
        settings.active.present(dialog, animated: true)
    }

    private func edit(_ provider: SourceControlProvider, key: String, title: String, value: JSON,
                      host: String? = nil, on source: RPCSubscription) {
        let kind = provider.kind
        let field = "sourceControlHosts.\(kind).\(key)"
        guard let settings, writable(field, on: source) else { return }
        let saved = SourceControlProvider.saved(value)
        let owner = settings.updateMachine + " · " + visibleApprovalText(provider.label)
        let dialog = UIAlertController(title: visibleApprovalText(title), message: owner, preferredStyle: .alert)
        let label = key == "tokens" ? String(localized: "Access token") : title
        dialog.addTextField { input in
            input.isSecureTextEntry = key != "email"
            input.autocapitalizationType = .none
            input.autocorrectionType = .no
            input.spellCheckingType = .no
            input.smartQuotesType = .no
            input.smartDashesType = .no
            input.placeholder = label
            input.accessibilityLabel = label
            if key == "email" { input.keyboardType = .emailAddress; input.text = value.string }
            else { input.textContentType = .oneTimeCode }
        }
        let secret = dialog.textFields?.last
        let save: (Bool) -> Void = { [weak self, weak secret] remove in
            let text = remove ? "" : (secret?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            secret?.text = nil
            guard let self, let owner = self.settings, let page = owner.active as? SettingsPane else { return }
            guard writable(field, on: source), remove || !text.isEmpty else {
                return page.failure(String(localized: "This account cannot be changed."))
            }
            let current = owner.config["settings"]["sourceControlHosts"][kind][key]
            let update: JSON
            if let host {
                guard current[host] == value else { return page.failure(String(localized: "Refresh and try again.")) }
                update = .object([host: .string(text)])
            } else {
                guard current == value else { return page.failure(String(localized: "Refresh and try again.")) }
                update = .string(text)
            }
            self.save(kind, fields: [key: update], on: source)
        }
        dialog.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let commit = UIAlertAction(title: saved ? String(localized: "Replace") : String(localized: "Save"), style: .default) { _ in save(false) }
        commit.isEnabled = false
        secret?.addAction(UIAction { [weak secret, weak commit] _ in
            commit?.isEnabled = secret?.text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        }, for: .editingChanged)
        dialog.addAction(commit)
        if saved {
            dialog.addAction(UIAlertAction(title: String(localized: "Remove"), style: .destructive) { _ in save(true) })
        }
        if let host, let name = SourceControlProvider.host(host) {
            let path = kind == "github" ? "/settings/personal-access-tokens/new" : "/settings/tokens"
            if let url = URL(string: "https://\(name)\(path)") {
                dialog.addAction(UIAlertAction(title: String(localized: "Create a token"), style: .default) { _ in
                    UIApplication.shared.open(url)
                })
            }
        }
        settings.active.present(dialog, animated: true)
    }

    private func save(_ kind: String, fields: [String: JSON], on source: RPCSubscription) {
        guard fields.keys.allSatisfy({ writable("sourceControlHosts.\(kind).\($0)", on: source) }) else { return }
        let hosts = JSON.object([kind: .object(fields)])
        settings?.write(["patch": ["sourceControlHosts": hosts]], whileActive: source) { [weak self] in self?.scan() }
    }

    private static let githubInput: JSON = ["provider": "github", "host": "github.com"]
    private static let githubAccess = "sourceControlHosts.github.signIns"

    private func github(_ sessions: JSON, on source: RPCSubscription) -> Section {
        let canChange = writable(Self.githubAccess, on: source)
        let signedIn = SourceControlProvider.saved(sessions["github.com"])
        var rows: [Row] = []
        if signedIn {
            rows.append(Row(String(localized: "Signed in"), detail: "github.com", symbol: "checkmark.circle"))
            rows.append(Row(String(localized: "Install on an organization"), symbol: "safari") {
                if let url = URL(string: "https://github.com/apps/t3-code-for-github/installations/new") {
                    UIApplication.shared.open(url)
                }
            })
            if canChange {
                rows.append(Row(String(localized: "Sign out"), color: .systemRed) { [weak self] in
                    guard let self, let settings else { return }
                    settings.confirm("T3 Code for GitHub", message: settings.updateMachine,
                                     action: String(localized: "Sign out"), destructive: true) { [weak self] in
                        guard let self, let current = self.settings?.config["settings"]["sourceControlHosts"]["github"]["signIns"],
                              current == sessions else { return }
                        var next = current
                        next["github.com"] = ""
                        save("github", fields: ["signIns": next], on: source)
                    }
                })
            }
        } else if let prompt {
            rows.append(Row(prompt.code, detail: String(localized: "Copy code"), symbol: "doc.on.doc") {
                UIPasteboard.general.setItems([["public.utf8-plain-text": prompt.code]],
                                             options: [.localOnly: true, .expirationDate: Date.now.addingTimeInterval(300)])
            })
            rows.append(Row(String(localized: "Open in browser"), detail: "github.com", symbol: "safari") {
                UIApplication.shared.open(prompt.url)
            })
            rows.append(Row(String(localized: "Cancel sign-in"), color: .systemRed) { [weak self] in self?.cancelSignIn(on: source) })
        } else if signIn != nil {
            rows.append(Row(String(localized: "Connecting…")))
        } else {
            rows.append(Row(canChange ? String(localized: "Sign in") : String(localized: "Not signed in"),
                            symbol: "person.crop.circle", color: canChange ? .tintColor : .secondaryLabel,
                            action: canChange ? { [weak self] in self?.startSignIn(on: source) } : nil))
        }
        let hint = prompt == nil ? String(localized: "Use the GitHub app for higher API limits.") :
            String(localized: "Enter the code on GitHub to approve this machine.")
        return Section("T3 Code for GitHub", rows, footer: message ?? (signedIn ? nil : hint))
    }

    private func startSignIn(on source: RPCSubscription) {
        guard let rpc = settings?.rpc, writable(Self.githubAccess, on: source), signIn == nil else { return }
        message = nil
        signIn = Task { [weak self] in
            do {
                let reply = try await rpc.call("sourceControl.signInStart", Self.githubInput, whileActive: source)
                guard !Task.isCancelled else { return }
                guard let code = reply["userCode"].string, !code.isEmpty,
                      let url = URL(string: "https://github.com/login/device"), reply["verificationUri"].string == url.absoluteString else {
                    throw WorkspaceError.unavailable
                }
                self?.prompt = (code, url)
                self?.render()
                _ = try await rpc.call("sourceControl.signInWait", Self.githubInput, whileActive: source)
                guard !Task.isCancelled else { return }
                self?.finishSignIn(nil)
            } catch {
                guard !Task.isCancelled else { return }
                self?.finishSignIn(String(localized: "Sign-in did not finish."))
            }
        }
        render()
    }

    private func cancelSignIn(on source: RPCSubscription) {
        guard let rpc = settings?.rpc, prompt != nil else { return }
        signIn?.cancel()
        prompt = nil
        signIn = Task { [weak self] in
            let result = try? await rpc.call("sourceControl.signInCancel", Self.githubInput, whileActive: source)
            guard !Task.isCancelled else { return }
            self?.finishSignIn(result == nil ? String(localized: "Could not confirm the change. Refresh and check access.") : nil)
        }
        render()
    }

    private func finishSignIn(_ error: String?) {
        signIn = nil
        prompt = nil
        message = error
        scan()
    }
}
