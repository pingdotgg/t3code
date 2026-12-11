import UIKit

final class ServerSettingsViewController: SettingsList {
    let rpc: RPCClient
    private let environment: SavedEnvironment
    private weak var workspace: WorkspaceController?
    private let providerID: String?
    private var subscription: Task<Void, Never>?
    private(set) var config: JSON = .null
    private var providers: [ChatProvider] = []
    private var failureMessage: String?
    private(set) var updateSource: RPCSubscription?
    private var checkedRelease: (host: ServerUpgrade, target: String)?
    private var serverNotice: String?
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

    init(rpc: RPCClient, environment: SavedEnvironment, providerID: String? = nil, workspace: WorkspaceController? = nil) {
        self.rpc = rpc
        self.environment = environment
        self.workspace = workspace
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
        updateSource = nil
        checkedRelease = nil
        failureMessage = nil
        render()
        guard environment.permissions.contains("orchestration:read") else { return }
        subscription = Task { [weak self, rpc] in
            do {
                let events = try await rpc.stream("subscribeServerConfig", [
                    "omitKeybindings": true, "usageLimitSources": true,
                    "workspaceSnapshotsOnDemand": true, "providerCatalogsOnDemand": true,
                    "providerCatalogDigests": true
                ]) { ($0, $1) }
                var current = ServerConfiguration()
                for try await (event, source) in events {
                    guard !Task.isCancelled, let self else { return }
                    guard current.apply(event, from: source) else { continue }
                    config = current.value
                    updateSource = config["environment"]["environmentId"].string == environment.id ? source : nil
                    if let checkedRelease, checkedRelease.host != serverUpgrade { self.checkedRelease = nil }
                    if event["type"].string != "usageLimitSourcesUpdated" {
                        let next = await Self.readProviders(config)
                        guard !Task.isCancelled else { return }
                        providers = next
                    }
                    render()
                }
            } catch {
                guard !Task.isCancelled else { return }
                self?.updateSource = nil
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
                let access = DeviceAccessViewController(rpc: rpc, environment: environment) { [weak self] in
                    guard let self else { return false }
                    // Access-only sessions cannot subscribe to server config.
                    return config == .null || (config["environment"]["capabilities"]["peerLinks"] == true &&
                        config["settings"]["linkedEnvironmentsEnabled"] == true)
                }
                navigationController?.pushViewController(access, animated: true)
            })
        }
        if environment.permissions.contains("diagnostics:read") {
            links.append(Row(String(localized: "Token usage and cost"), symbol: "chart.bar", accessory: .disclosure) { [weak self] in
                guard let self else { return }
                let usage = TokenUsageViewController(machines: [
                    .init(environment: environment, name: environment.name, rpc: rpc,
                          labels: Dictionary(providers.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first }))
                ])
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
            var controls = [
                page(String(localized: "Providers and limits"), "cpu") { [weak self] _ in self?.providerSections() ?? [] },
                page(String(localized: "Threads"), "bubble.left.and.bubble.right") { [weak self] _ in self?.threads() ?? [] },
                page(String(localized: "Worktrees and Git"), "arrow.triangle.branch") { [weak self] _ in self?.worktrees() ?? [] },
                Row(String(localized: "Source control providers"), symbol: "externaldrive.connected.to.line.below", accessory: .disclosure) { [weak self] in
                    guard let self else { return }
                    navigationController?.pushViewController(SourceControlSettings(self), animated: true)
                },
                page(String(localized: "Server controls"), "server.rack") { [weak self] _ in self?.serverControls() ?? [] }
            ]
            if workspace != nil, environment.permissions.contains("orchestration:read"),
               config["environment"]["capabilities"]["issues"] == true {
                controls.insert(Row(String(localized: "Issue trackers"), symbol: "checklist", accessory: .disclosure) { [weak self] in
                    guard let self, let workspace, workspace.rpc === rpc, workspace.environment.id == environment.id,
                          updateSource != nil, let page = IssueTrackerAccountsPage(owner: workspace) else {
                        self?.failure(String(localized: "No longer available"))
                        return
                    }
                    navigationController?.pushViewController(page, animated: true)
                }, at: 3)
            }
            if let sessions = workspace?.sessions, sessions.machines.count > 1 {
                controls.append(Row(String(localized: "Compare machine defaults"), symbol: "slider.horizontal.3",
                                    accessory: .disclosure) { [weak self, weak sessions] in
                    guard let self, let sessions else { return }
                    let page = MachineDefaultsPage(sessions: sessions, selected: environment.id)
                    navigationController?.pushViewController(page, animated: true)
                })
            }
            let managed = config["managedPolicy"]["organization"].string.map { String(localized: "Some settings are managed by \($0).") }
            result.append(Section(nil, controls, footer: managed))
        }
        if result.isEmpty {
            result.append(Section(nil, [Row(String(localized: "This connection has no server settings access."))]))
        }
        sections = result
        (active as? SettingsPane)?.rebuild()
        (active as? SourceControlSettings)?.render()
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

    func write(_ input: JSON?, whileActive source: RPCSubscription? = nil, onSuccess: (() -> Void)? = nil) {
        guard writable, let input else { render(); return }
        saving = true
        if pending != nil || source != nil { render() }
        Task {
            defer { saving = false; pending = nil; render() }
            do {
                let result = try await rpc.call("server.updateSettings", input, whileActive: source)
                if let source, updateSource != source { throw RPCSubscription.changed }
                config["settings"] = result
                onSuccess?()
            } catch {
                let message = source == nil ? error.localizedDescription : String(localized: "Could not confirm the change. Refresh and check access.")
                (active as? SettingsList)?.failure(message)
            }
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
        let modes = ProjectThreadDefaults.Field.permissions.choices
        let allowed = Set(providers.flatMap(\.runtimeModes))
        let days = ProjectThreadDefaults.Field.settleDays
        let custom = UIAction(title: String(localized: "Custom…")) { [weak self] _ in
            guard let self, let page = active as? SettingsList else { return }
            page.editSettleDays(settings[days.rawValue].int) { [weak self] value in self?.save(days.rawValue, .number(Double(value))) }
        }
        var defaults = [
            modelRow(String(localized: "Default model"), key: "defaultModelSelection"),
            modelRow(String(localized: "Fallback model"), key: "fallbackModelSelection")
        ]
        if !allowed.isEmpty {
            defaults.append(choice(String(localized: "Default permissions"), "defaultRuntimeMode",
                                   modes.filter { allowed.contains($0.0.string ?? "") }))
        }
        let replies = ProjectThreadDefaults.Field.replies
        defaults.append(choice(replies.title, replies.rawValue, replies.choices))
        return [
            Section(String(localized: "New threads"), defaults),
            Section(String(localized: "Thread list"), [choice(days.title, days.rawValue, days.choices, extra: [custom])] + switches([
                ("sidebarAutoSettleKeepPullRequests", String(localized: "Keep threads with open pull requests")),
                ("sidebarAutoSettleOnMerge", String(localized: "Settle after merge")),
                ("snoozeLimitedThreads", String(localized: "Snooze rate-limited threads")),
                ("autoResumeLimitedThreads", String(localized: "Resume when limits reset"))
            ]))
        ]
    }

    private func worktrees() -> [Section] {
        let inherit = String(localized: "Use project default")
        let naming = ProjectThreadDefaults.Field.naming
        var branches = [choice(naming.title, naming.rawValue, naming.choices)]
        let mode = settings[naming.rawValue]
        if mode == "static" || mode == "custom" {
            let field: ProjectThreadDefaults.Field = mode == "static" ? .prefix : .instructions
            let key = field.rawValue
            let value = settings[key]
            let canEdit = editable(key)
            branches.append(Row(field.title, detail: field.label(value), accessory: canEdit ? .disclosure : .none,
                                action: canEdit ? { [weak self] in
                (self?.active as? SettingsList)?.editBranchSetting(field, value: value.string ?? "") { [weak self] text in
                    guard let self, let page = active as? SettingsList else { return }
                    guard settings[key] == value, settings[naming.rawValue] == mode else {
                        return page.failure(ProjectThreadDefaults.changed.localizedDescription)
                    }
                    save(key, .string(text))
                }
            } : nil))
        }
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
            Section(nil, settings[naming.rawValue] == .null ? [] : branches),
            Section(String(localized: "Pull requests"), [
                choice(String(localized: "Merge method"), "pullRequestMergeMethod", [
                    (.null, String(localized: "Automatic")), ("merge", String(localized: "Merge")),
                    ("squash", String(localized: "Squash")), ("rebase", String(localized: "Rebase")),
                    ("fast-forward", String(localized: "Fast-forward"))
                ])
            ] + switches([("removeAgentCreditsOnMerge", String(localized: "Remove agent credits on merge"))]))
        ]
    }

    var updateMachine: String { visibleApprovalText(environment.name + " · " + environment.address) }

    private var serverUpgrade: ServerUpgrade? {
        guard let updateSource, config["providers"].array?.contains(where: ProviderUpgrade.busy) != true else { return nil }
        return ServerUpgrade(preferences, source: updateSource, machine: environment.id)
    }

    private func updateRows() -> [Row] {
        guard let version = config["environment"]["serverVersion"].string else { return [] }
        var rows = [Row("T3 Code " + version, detail: updateMachine, symbol: "server.rack")]
        if let serverNotice { rows.append(Row(serverNotice)) }
        guard let host = serverUpgrade else {
            let policy = config["managedPolicy"]
            let reason: String
            let updates = policy["limits"]["updates"]
            if let organization = policy["organization"].string,
               updates["mode"] == "off" || (updates["allowNightly"] == false && ServerUpgrade.track(version) == "nightly") {
                reason = String(localized: "\(organization) manages T3 Code updates.")
            } else if !environment.permissions.contains("environment:maintain") {
                reason = String(localized: "This connection cannot update T3 Code.")
            } else if config["providers"].array?.contains(where: ProviderUpgrade.busy) == true {
                reason = String(localized: "A provider update is in progress.")
            } else {
                reason = String(localized: "Update T3 Code on this machine.")
            }
            rows.append(Row(reason, color: .secondaryLabel))
            return rows
        }
        guard writable else { return rows }
        rows.append(Row(String(localized: "Check for updates"), symbol: "arrow.clockwise", color: .systemBlue) { [weak self] in
            self?.checkRelease(host)
        })
        if let checkedRelease, checkedRelease.host == host {
            let target = checkedRelease.target
            rows.append(Row(String(localized: "Update to \(target)"), symbol: "arrow.up.circle", color: .systemBlue) { [weak self] in
                self?.confirmUpdate(host, target: target)
            })
        }
        return rows
    }

    private func checkRelease(_ host: ServerUpgrade) {
        guard writable, host == serverUpgrade else { return }
        checkedRelease = nil
        saving = true
        serverNotice = String(localized: "Checking for updates…")
        render()
        Task {
            defer { saving = false; render() }
            do {
                guard host == serverUpgrade else { throw updateChanged }
                let reply = try await rpc.call("server.getNpmRelease", ["spec": .string(host.spec)], whileActive: host.source)
                guard host == serverUpgrade, let version = reply["version"].string,
                      ServerUpgrade.track(version) == host.spec else { throw updateChanged }
                if host.newer(version) {
                    checkedRelease = (host, version)
                    serverNotice = nil
                } else { serverNotice = String(localized: "No newer version found.") }
            } catch { serverNotice = updateFailure(error) }
        }
    }

    var updateChanged: RPCError { RPCError(String(localized: "Update details changed. Check again.")) }

    func updateFailure(_ error: Error) -> String {
        guard let failure = error as? RPCError else { return error.localizedDescription }
        if failure.message == RPCSubscription.changed.message { return updateChanged.message }
        return failure.detail["reason"].string ?? failure.message
    }

    private func confirmUpdate(_ host: ServerUpgrade, target: String) {
        let warning = host.method == "desktop-managed"
            ? String(localized: "The desktop app will close and reopen. Running threads may be interrupted.")
            : String(localized: "The server will restart. Running threads may be interrupted.")
        confirm(String(localized: "Update T3 Code to \(target)?"), message: updateMachine + "\n\n" + warning,
                action: String(localized: "Update")) { [weak self] in
            self?.install(host, target: target)
        }
    }

    private func install(_ host: ServerUpgrade, target: String) {
        guard writable, serverUpgrade == host, checkedRelease?.host == host, checkedRelease?.target == target else {
            (active as? SettingsList)?.failure(updateChanged.localizedDescription)
            return
        }
        checkedRelease = nil
        saving = true
        serverNotice = String(localized: "Updating…")
        render()
        Task {
            defer { saving = false; render() }
            var accepted = false
            do {
                guard serverUpgrade == host else { throw updateChanged }
                let reply = try await rpc.call("server.updateServer", ["targetVersion": .string(target)], whileActive: host.source)
                accepted = true
                let desktop = host.method == "desktop-managed"
                guard reply["targetVersion"].string == target,
                      reply["method"].string == (desktop ? "desktop-app" : host.method) else { throw updateChanged }
                if desktop {
                    guard await rpc.connectedSocketID == host.source.socketID, serverUpgrade == host,
                          let token = reply["desktopUpdateToken"].string, !token.isEmpty else {
                        throw updateChanged
                    }
                    do {
                        _ = try await rpc.call("server.commitDesktopUpdate", ["requestId": .string(token)], whileActive: host.source)
                    } catch {
                        // Installing closes the desktop socket before the commit can reply.
                        guard let failure = error as? RPCError, failure.detail == .null,
                              failure.message != RPCSubscription.changed.message,
                              await rpc.connectedSocketID != host.source.socketID else { throw error }
                    }
                }
                serverNotice = String(localized: "Waiting for the server to restart…")
                render()
                try await host.waitForRestart(rpc, target: target, id: reply["updateId"].string)
                serverNotice = String(localized: "Updated to \(target).")
            } catch {
                if !accepted, await rpc.connectedSocketID != host.source.socketID {
                    serverNotice = String(localized: "Couldn’t verify the update. Check the installed version.")
                } else { serverNotice = updateFailure(error) }
            }
        }
    }

    private func serverControls() -> [Section] {
        [
            Section(nil, updateRows()),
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
        let alert = active.paneConfirmation(title: title, message: message)
        alert.addAction(UIAlertAction(title: action, style: destructive ? .destructive : .default) { _ in perform() })
        active.present(alert, animated: true)
    }

    private func choice(_ name: String, _ key: String, _ items: [(JSON, String)], extra: [UIAction] = []) -> Row {
        let selected = settings[key]
        let label = items.first { $0.0 == selected }?.1 ?? selected.string ?? selected.int?.formatted() ?? "–"
        let actions = items.map { value, title in
            UIAction(title: title, state: selected == value ? .on : .off) { [weak self] _ in self?.save(key, value) }
        }
        return Row(name, accessory: .menu(label, editable(key) ? UIMenu(children: actions + extra) : nil))
    }
}

private extension ServerUpgrade {
    // Acceptance starts the handoff. Only the new process can confirm the installation.
    func waitForRestart(_ rpc: RPCClient, target: String, id: String?) async throws {
        let unknown = RPCError(String(localized: "Couldn’t verify the update. Check the installed version."))
        try await withThrowingTaskGroup(of: Void.self) { group in
            group.addTask {
                let events = try await rpc.stream("subscribeServerLifecycle", [:]) { ($0, $1) }
                for try await (event, origin) in events where event["type"] == "ready" && origin.socketID != source.socketID {
                    guard await rpc.connectedSocketID == origin.socketID else { continue }
                    let ready = event["payload"]
                    guard committed(ready, target: target, id: id) else {
                        let outcome = ready["updateOutcome"]
                        if let id, outcome["id"].string == id, outcome["status"] == "rolled-back" {
                            throw RPCError(String(localized: "The server rolled back the update."))
                        }
                        throw unknown
                    }
                    return
                }
                throw unknown
            }
            group.addTask {
                try await Task.sleep(for: .seconds(120))
                throw unknown
            }
            defer { group.cancelAll() }
            _ = try await group.next()
        }
    }
}
