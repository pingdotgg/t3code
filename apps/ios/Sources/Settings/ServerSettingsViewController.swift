import UIKit

final class ServerSettingsViewController: SettingsList {
    let rpc: RPCClient
    private let environment: SavedEnvironment
    private let providerID: String?
    private var subscription: Task<Void, Never>?
    private(set) var config: JSON = .null
    private var providers: [ChatProvider] = []
    private var failureMessage: String?
    private var pending: (key: String, value: JSON)?
    var saving = false
    var preferences: ServerPreferences { ServerPreferences(permissions: environment.permissions, config: config) }
    var environmentName: String { environment.name }
    var writable: Bool { !saving && failureMessage == nil }
    var active: UIViewController { navigationController?.topViewController ?? self }
    private var settings: JSON {
        var value = config["settings"]
        if let pending { value[pending.key] = pending.value }
        return value
    }

    init(rpc: RPCClient, environment: SavedEnvironment, providerID: String? = nil) {
        self.rpc = rpc
        self.environment = environment
        self.providerID = providerID
        super.init(style: .insetGrouped)
        title = String(localized: "Server settings")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { subscription?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        refreshControl = UIRefreshControl()
        refreshControl?.addAction(UIAction { [weak self] _ in self?.refresh() }, for: .valueChanged)
        subscribe()
    }

    private func subscribe() {
        subscription?.cancel()
        failureMessage = nil
        render()
        guard environment.permissions.contains("orchestration:read") else { return }
        subscription = Task { [weak self, rpc] in
            do {
                let events = try await rpc.stream("subscribeServerConfig", [
                    "omitKeybindings": true, "usageLimitSources": true,
                    "workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true,
                    "providerCatalogDigests": true
                ])
                for try await event in events {
                    guard !Task.isCancelled, let self else { return }
                    switch event["type"].string {
                    case "snapshot": config = event["config"]
                    case "settingsUpdated": config["settings"] = event["payload"]["settings"]
                    case "providerStatuses": config["providers"] = event["payload"]["providers"]
                    case "usageLimitSourcesUpdated": config["usageLimitSources"] = event["payload"]["sources"]
                    default: continue
                    }
                    if event["type"].string != "usageLimitSourcesUpdated" {
                        let next = await Self.readProviders(config)
                        guard !Task.isCancelled else { return }
                        providers = next
                    }
                    render()
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.failureMessage = error.localizedDescription
                self?.render()
            }
        }
    }

    private nonisolated static func readProviders(_ config: JSON) async -> [ChatProvider] {
        ProviderCatalog(config: config).providers
    }

    private func refresh() {
        if failureMessage != nil { subscribe() }
        guard environment.permissions.contains("orchestration:read") else {
            refreshControl?.endRefreshing()
            return
        }
        Task {
            defer { refreshControl?.endRefreshing() }
            do {
                _ = try await rpc.call("server.refreshProviders", ["limitsOnly": true, "omitProviders": true])
            } catch { failure(error.localizedDescription) }
        }
    }

    func render() {
        var result: [Section] = []
        var links: [Row] = []
        if environment.permissions.contains("access:read") {
            links.append(Row(String(localized: "Devices and access"), symbol: "person.badge.key", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                navigationController?.pushViewController(DeviceAccessViewController(rpc: rpc, environment: environment), animated: true)
            })
        }
        if environment.permissions.contains("diagnostics:read") {
            links.append(Row(String(localized: "Token usage and cost"), symbol: "chart.bar", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                let usage = TokenUsageViewController(rpc: rpc)
                if environment.permissions.contains("orchestration:read") {
                    usage.onProvider = { [weak self] id in self?.showProvider(id) }
                    usage.providerLabel = { [weak self] id in
                        let provider = self?.preferences.provider(id)
                        return provider?["displayName"].string ?? id
                    }
                }
                navigationController?.pushViewController(usage, animated: true)
            })
        }
        if providerID == nil, !links.isEmpty { result.append(Section(environment.name, links)) }
        if let failureMessage {
            result.append(Section(nil, [Row(String(localized: "Try again"), detail: failureMessage, symbol: "arrow.clockwise") { [weak self] in
                self?.subscribe()
            }]))
        } else if config == .null && environment.permissions.contains("orchestration:read") {
            result.append(Section(nil, [Row(String(localized: "Loading settings…"))]))
        }

        if let providerID, config != .null {
            title = preferences.provider(providerID)?["displayName"].string ?? providerID
            result += providerDetails(providerID)
        } else if config["settings"].object != nil {
            let controls = [
                page(String(localized: "Providers and limits"), "cpu") { [weak self] _ in self?.providerSections() ?? [] },
                page(String(localized: "Threads"), "bubble.left.and.bubble.right") { [weak self] _ in self?.threads() ?? [] },
                page(String(localized: "Worktrees and Git"), "arrow.triangle.branch") { [weak self] _ in self?.worktrees() ?? [] },
                page(String(localized: "Server controls"), "server.rack") { [weak self] _ in self?.serverControls() ?? [] }
            ]
            let managed = config["managedPolicy"]["organization"].string.map { String(localized: "Some settings are managed by \($0).") }
            result.append(Section(nil, controls, footer: managed))
        }
        if result.isEmpty {
            result.append(Section(nil, [Row(String(localized: "This connection has no server settings access."))]))
        }
        sections = result
        (active as? SettingsPane)?.rebuild()
        (active as? ProviderAccountViewController)?.render()
        (active as? ClaudeAccountEditor)?.update()
    }

    func page(_ title: String, _ symbol: String, detail: String? = nil, searchable: Bool = false,
              build: @escaping (String) -> [Section]) -> Row {
        Row(title, detail: detail, symbol: symbol, accessory: .disclosure) { [weak self] in
            self?.push(title, searchable: searchable, build: build)
        }
    }

    func push(_ title: String, searchable: Bool = false, build: @escaping (String) -> [Section]) {
        let page = SettingsPane(style: .insetGrouped)
        page.title = title
        page.build = build
        if searchable {
            let search = UISearchController(searchResultsController: nil)
            search.obscuresBackgroundDuringPresentation = false
            search.searchResultsUpdater = page
            page.navigationItem.searchController = search
            page.definesPresentationContext = true
        }
        navigationController?.pushViewController(page, animated: true)
    }

    private func editable(_ key: String) -> Bool {
        writable && preferences.allows(key, scope: key == "requireConnectDeviceApproval" ? "access:write" : "settings:write")
    }

    private func save(_ key: String, _ value: JSON) {
        guard editable(key), value != settings[key] else { render(); return }
        pending = (key, value)
        write(["patch": .object([key: value])])
    }

    func write(_ input: JSON?, onSuccess: (() -> Void)? = nil) {
        guard writable, let input else { render(); return }
        saving = true
        if pending != nil { render() }
        Task {
            defer { saving = false; pending = nil; render() }
            do {
                config["settings"] = try await rpc.call("server.updateSettings", input)
                onSuccess?()
            } catch { (active as? SettingsList)?.failure(error.localizedDescription) }
        }
    }

    private func modelRow(_ title: String, key: String) -> Row {
        let current = settings[key]
        let providers = self.providers
        let automatic = key == "fallbackModelSelection" ? String(localized: "None") : String(localized: "Automatic")
        let providerID = current["instanceId"].string
        let modelID = current["model"].string
        let selected = providers.first { $0.id == providerID }?.models.first { $0.id == modelID }
        let choices = UIDeferredMenuElement.uncached { [weak self] complete in
            var menu: [UIMenuElement] = [UIAction(title: automatic, state: current == .null ? .on : .off) { [weak self] _ in
                self?.save(key, .null)
            }]
            for provider in providers {
                let models = provider.models.map { model in
                    let selected = providerID == provider.id && modelID == model.id
                    return UIAction(title: model.name, state: selected ? .on : .off) { [weak self] _ in
                        guard !selected else { return }
                        self?.save(key, ["instanceId": .string(provider.id), "model": .string(model.id)])
                    }
                }
                menu.append(UIMenu(title: provider.name, children: models))
            }
            complete(menu)
        }
        return Row(title, accessory: .menu(selected?.name ?? modelID ?? automatic,
            editable(key) ? UIMenu(children: [choices]) : nil))
    }

    private func threads() -> [Section] {
        let modes: [(JSON, String)] = [
            ("approval-required", String(localized: "Supervised")), ("auto-accept-edits", String(localized: "Auto-accept edits")),
            ("auto", String(localized: "Auto")), ("full-access", String(localized: "Full access"))
        ]
        let allowed = Set(providers.flatMap(\.runtimeModes))
        let days: [(JSON, String)] = [(.null, String(localized: "Never")), (1, String(localized: "1 day"))] + [3, 7, 14, 30, 60, 90].map {
            (.number(Double($0)), String(localized: "\($0) days"))
        }
        var defaults = [
            modelRow(String(localized: "Default model"), key: "defaultModelSelection"),
            modelRow(String(localized: "Fallback model"), key: "fallbackModelSelection")
        ]
        if !allowed.isEmpty {
            defaults.append(choice(String(localized: "Default permissions"), "defaultRuntimeMode",
                                   modes.filter { allowed.contains($0.0.string ?? "") }))
        }
        defaults.append(choice(String(localized: "Show replies"), "responseStreamingMode", [
            ("paragraph", String(localized: "By paragraph")), ("turn", String(localized: "After each turn"))
        ]))
        return [
            Section(String(localized: "New threads"), defaults),
            Section(String(localized: "Thread list"), [choice(String(localized: "Settle inactive threads"), "sidebarAutoSettleAfterDays", days)] + switches([
                ("sidebarAutoSettleKeepPullRequests", String(localized: "Keep threads with open pull requests")),
                ("sidebarAutoSettleOnMerge", String(localized: "Settle after merge")),
                ("snoozeLimitedThreads", String(localized: "Snooze rate-limited threads")),
                ("autoResumeLimitedThreads", String(localized: "Resume when limits reset"))
            ]))
        ]
    }

    private func worktrees() -> [Section] {
        let inherit = String(localized: "Use project default")
        return [
            Section(String(localized: "Workspace"), [
                choice(String(localized: "New threads"), "defaultThreadEnvMode", [
                    (.null, inherit), ("local", String(localized: "Current checkout")), ("worktree", String(localized: "New worktree"))
                ]),
                choice(String(localized: "Submodules"), "worktreeSubmodules", [
                    (.null, inherit), ("recursive", String(localized: "Recursive")),
                    ("top-level", String(localized: "Top level")), ("none", String(localized: "Skip"))
                ])
            ] + switches([
                ("newWorktreesStartFromOrigin", String(localized: "Start worktrees from origin")),
                ("defaultAutoPull", String(localized: "Pull clean default branches automatically")),
                ("ghqCloneLayout", String(localized: "Clone into host folders"))
            ])),
            Section(String(localized: "Pull requests"), [
                choice(String(localized: "Merge method"), "pullRequestMergeMethod", [
                    (.null, String(localized: "Automatic")), ("merge", String(localized: "Merge")),
                    ("squash", String(localized: "Squash")), ("rebase", String(localized: "Rebase")),
                    ("fast-forward", String(localized: "Fast-forward"))
                ])
            ] + switches([("removeAgentCreditsOnMerge", String(localized: "Remove agent credits on merge"))]))
        ]
    }

    private func serverControls() -> [Section] {
        [
            Section(nil, switches([
                ("keepAwakeWhileAgentsWork", String(localized: "Keep server awake while agents work")),
                ("continueThreadsAfterServerUpdate", String(localized: "Continue threads after updates")),
                ("enableProviderUpdateChecks", String(localized: "Check for provider updates"))
            ])),
            Section(String(localized: "Access"), switches([
                ("requireConnectDeviceApproval", String(localized: "Require approval for new T3 Connect devices")),
                ("enableAgentBrowserAccess", String(localized: "Allow agents to use the browser")),
                ("guestSharingEnabled", String(localized: "Allow guest links"))
            ]))
        ].filter { !$0.rows.isEmpty }
    }

    private func switches(_ fields: [(String, String)]) -> [Row] {
        fields.compactMap { key, title in
            guard let enabled = settings[key].bool else { return nil }
            let change: (Bool) -> Void = { [weak self] value in
                guard let self else { return }
                let warning: String?
                switch (key, value) {
                case ("requireConnectDeviceApproval", false):
                    warning = String(localized: "New devices signed in to your T3 Connect account will be able to connect without asking.")
                case ("guestSharingEnabled", true):
                    warning = String(localized: "Existing guest links will work again. Anyone with a link can read its shared thread.")
                case ("enableAgentBrowserAccess", true):
                    warning = String(localized: "Agents can interact with the browser on this environment.")
                default: warning = nil
                }
                if let warning {
                    render()
                    confirm(title, message: warning, action: value ? String(localized: "Turn on") : String(localized: "Turn off")) {
                        self.save(key, .bool(value))
                    }
                } else {
                    save(key, .bool(value))
                }
            }
            let available = key != "guestSharingEnabled" || config["managedPolicy"]["limits"]["connect"].bool != false
            return Row(title, accessory: .toggle(enabled, editable(key) && available ? change : nil))
        }
    }

    func confirm(_ title: String, message: String? = nil, action: String, destructive: Bool = false, perform: @escaping () -> Void) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: action, style: destructive ? .destructive : .default) { _ in perform() })
        active.present(alert, animated: true)
    }

    private func choice(_ name: String, _ key: String, _ items: [(JSON, String)]) -> Row {
        let selected = settings[key]
        let label = items.first { $0.0 == selected }?.1 ?? selected.string ?? selected.int?.formatted() ?? "–"
        let actions = items.map { value, title in
            UIAction(title: title, state: selected == value ? .on : .off) { [weak self] _ in self?.save(key, value) }
        }
        return Row(name, accessory: .menu(label, editable(key) ? UIMenu(children: actions) : nil))
    }
}
