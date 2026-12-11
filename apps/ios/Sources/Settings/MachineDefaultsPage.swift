import UIKit

// Use the same live subscriptions as the inbox. A confirmation refers to the
// exact machines, connections and old values visible when the menu opened.
final class MachineDefaultsPage: SettingsList {
    private typealias Field = ProjectThreadDefaults.Field
    private weak var sessions: WorkspaceSessions?
    private var selected: Set<String>
    private var results: [String: String] = [:]
    private var saving = false

    private struct Target: Equatable {
        let id, name: String
        let subscription: RPCSubscription
        let before: JSON
    }

    init(sessions: WorkspaceSessions, selected: String) {
        self.sessions = sessions
        self.selected = [selected]
        super.init(style: .insetGrouped)
        title = String(localized: "Compare machine defaults")
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        NotificationCenter.default.addObserver(self, selector: #selector(refresh),
                                               name: ProjectThreadDefaults.didChange, object: nil)
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(refresh), for: .valueChanged)
        refresh()
    }

    private var machines: [WorkspaceController] { sessions?.machines ?? [] }

    private func name(_ owner: WorkspaceController) -> String {
        visibleApprovalText(MachineInbox.name(owner.environment, among: machines.map(\.environment)))
    }

    private func targets(_ field: Field) -> [Target] {
        machines.compactMap { machine in
            let id = machine.environment.id
            guard selected.contains(id), machine.catalogReady, let config = machine.configuration,
                  let before = config.projectDefaults?.machine[field] else { return nil }
            return Target(id: id, name: name(machine), subscription: config.subscription, before: before)
        }
    }

    private func canWrite(_ field: Field, to item: Target) -> Bool {
        guard let machine = sessions?.machine(item.id), machine.catalogReady,
              let config = machine.configuration, config.subscription == item.subscription,
              let defaults = config.projectDefaults, defaults.checksMachineDefaults,
              defaults.checked.contains(field), defaults.machine[field] == item.before else { return false }
        let rules = ServerPreferences(permissions: machine.environment.permissions, config: ["managedPolicy": defaults.policy])
        return rules.allows(field.rawValue)
    }

    @objc private func refresh() {
        refreshControl?.endRefreshing()
        guard !saving else { return }
        selected.formIntersection(machines.map { $0.environment.id })
        let hosts = machines.map { owner in
            let id = owner.environment.id
            let available = owner.catalogReady && owner.configuration?.projectDefaults != nil
            let detail: String?
            if !available { detail = owner.connected ? String(localized: "Unavailable") : String(localized: "Offline") }
            else if let result = results[id] { detail = result }
            else if owner.configuration?.projectDefaults?.checksMachineDefaults != true ||
                    !owner.environment.permissions.contains("settings:write") { detail = String(localized: "Read only") }
            else { detail = nil }
            let toggle: (Bool) -> Void = { [weak self] enabled in
                guard let self, !saving else { return }
                if enabled { selected.insert(id) } else { selected.remove(id) }
                results.removeAll()
                refresh()
            }
            return Row(name(owner), detail: detail, accessory: .toggle(selected.contains(id),
                available || selected.contains(id) ? toggle : nil))
        }
        var content = [Section(String(localized: "Machines"), hosts)]
        if !selected.isEmpty {
            content.append(Section(String(localized: "Threads"), [.workspace, .permissions, .replies, .browser, .resume].map(setting)))
            content.append(Section(String(localized: "Thread list"), [.settleDays, .settleOnMerge, .keepPullRequests].map(setting)))
            var worktrees: [Field] = [.remote, .submodules, .naming]
            let modes = targets(.naming).map(\.before)
            if modes.contains("static") { worktrees.append(.prefix) }
            if modes.contains("custom") { worktrees.append(.instructions) }
            content.append(Section(String(localized: "Worktrees"), worktrees.map(setting)))
            content.append(Section("Git", [.autoPull, .credits].map(setting)))
        }
        sections = content
    }

    private func label(_ field: Field, _ value: JSON) -> String {
        if value == .null && (field == .workspace || field == .submodules) {
            return String(localized: "Use project default")
        }
        return field.label(value)
    }

    private func setting(_ field: Field) -> Row {
        let group = targets(field)
        guard group.count == selected.count, let first = group.first else {
            return Row(field.title, detail: String(localized: "Unavailable"), color: .secondaryLabel)
        }
        let mixed = group.contains { $0.before != first.before }
        let detail = mixed ? group.map { $0.name + " · " + label(field, $0.before) }.joined(separator: "\n") : nil
        let value = mixed ? String(localized: "Mixed") : label(field, first.before)
        guard group.allSatisfy({ canWrite(field, to: $0) }) else {
            return Row(field.title, detail: detail ?? String(localized: "Read only"), accessory: .menu(value, nil))
        }
        var choices = field.choices
        if field == .submodules || field == .workspace {
            choices.insert((.null, label(field, .null)), at: 0)
        }
        if field == .permissions {
            choices.removeAll { entry in
                group.contains { item in
                    sessions?.machine(item.id)?.catalog?.providers.contains { $0.runtimeModes.contains(entry.0.string ?? "") } != true
                }
            }
        }
        let choose: (JSON) -> Void = { [weak self] value in self?.confirm(field, value, group) }
        var actions = choices.map { option, label in
            UIAction(title: label, state: !mixed && option == first.before ? .on : .off) { _ in choose(option) }
        }
        if field == .settleDays {
            actions.append(UIAction(title: String(localized: "Custom…")) { [weak self] _ in
                self?.editSettleDays(mixed ? nil : first.before.int) { choose(.number(Double($0))) }
            })
        } else if field == .prefix || field == .instructions {
            actions.append(UIAction(title: String(localized: "Edit")) { [weak self] _ in
                self?.editBranchSetting(field, value: mixed ? "" : first.before.string ?? "") { choose(.string($0)) }
            })
        }
        return Row(field.title, detail: detail, accessory: .menu(value, actions.isEmpty ? nil : UIMenu(children: actions)))
    }

    private func confirm(_ field: Field, _ value: JSON, _ group: [Target]) {
        guard !saving, targets(field) == group else { return changed() }
        let edits = group.filter { $0.before != value }
        guard !edits.isEmpty else { return }
        let newValue = (field == .prefix || field == .instructions) && value.string?.isEmpty == false
            ? visibleApprovalText(value.string ?? "") : label(field, value)
        var lines = edits.map { $0.name + " · " + label(field, $0.before) + " → " + newValue }
        if field == .browser && value == true {
            lines.append(String(localized: "Agents can interact with the browser on this environment."))
        }
        let alert = paneConfirmation(title: field.title, message: lines.joined(separator: "\n\n"))
        alert.addAction(UIAlertAction(title: String(localized: "Save"), style: .default) { [weak self] _ in
            guard let self, !saving else { return }
            guard targets(field) == group, group.allSatisfy({ self.canWrite(field, to: $0) }) else { return changed() }
            save(field, value, edits)
        })
        present(alert, animated: true)
    }

    private func changed() {
        refresh()
        failure(String(localized: "Settings changed. Review the current values and try again."))
    }

    private func save(_ field: Field, _ value: JSON, _ edits: [Target]) {
        saving = true
        results.removeAll()
        navigationItem.hidesBackButton = true
        navigationController?.isModalInPresentation = true
        tableView.isUserInteractionEnabled = false
        title = String(localized: "Saving…")
        Task {
            defer {
                saving = false
                navigationItem.hidesBackButton = false
                navigationController?.isModalInPresentation = false
                tableView.isUserInteractionEnabled = true
                title = String(localized: "Compare machine defaults")
                refresh()
            }
            let key = field.rawValue
            for item in edits {
                do {
                    guard canWrite(field, to: item), let owner = sessions?.machine(item.id) else { throw RPCSubscription.changed }
                    let response = try await owner.rpc.call("server.updateSettings", [
                        "patch": .object([key: value]),
                        "expectedMachineDefaults": .object([key: item.before]),
                    ], whileActive: item.subscription)
                    guard response[key] == value else { throw RPCSubscription.changed }
                    results[item.id] = String(localized: "Saved")
                } catch {
                    results[item.id] = String(localized: "Could not confirm the change. Refresh and check access.")
                }
            }
            tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
        }
    }
}
