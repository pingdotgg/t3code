import UIKit

// The workspace already subscribes to machine settings. Keep only the defaults this page edits.
struct ProjectThreadDefaults: Equatable, Sendable {
    enum Field: String, CaseIterable, Sendable {
        case permissions = "defaultRuntimeMode"
        case workspace = "defaultThreadEnvMode"
        case replies = "responseStreamingMode"
        case remote = "newWorktreesStartFromOrigin"
        case submodules = "worktreeSubmodules"
        case autoPull = "defaultAutoPull"
        case browser = "enableAgentBrowserAccess"
        case settleDays = "sidebarAutoSettleAfterDays"
        case settleOnMerge = "sidebarAutoSettleOnMerge"
        case keepPullRequests = "sidebarAutoSettleKeepPullRequests"
        case resume = "continueThreadsAfterServerUpdate"
        case credits = "removeAgentCreditsOnMerge"
        case naming = "branchNamingMode"
        case prefix = "branchNamePrefix"
        case instructions = "branchNameInstructions"

        var title: String {
            switch self {
            case .permissions: String(localized: "Default permissions")
            case .workspace: String(localized: "Workspace")
            case .replies: String(localized: "Show replies")
            case .remote: String(localized: "Start worktrees from origin")
            case .submodules: String(localized: "Submodules")
            case .autoPull: String(localized: "Pull clean default branches automatically")
            case .browser: String(localized: "Allow agents to use the browser")
            case .settleDays: String(localized: "Settle inactive threads")
            case .settleOnMerge: String(localized: "Settle after merge")
            case .keepPullRequests: String(localized: "Keep threads with open pull requests")
            case .resume: String(localized: "Continue threads after updates")
            case .credits: String(localized: "Remove agent credits on merge")
            case .naming: String(localized: "Branch naming")
            case .prefix: String(localized: "Branch prefix")
            case .instructions: String(localized: "Branch naming instructions")
            }
        }

        var choices: [(JSON, String)] {
            switch self {
            case .permissions:
                [("approval-required", String(localized: "Supervised")), ("auto-accept-edits", String(localized: "Auto-accept edits")),
                 ("auto", String(localized: "Auto")), ("full-access", String(localized: "Full access"))]
            case .workspace:
                [("local", String(localized: "Current checkout")), ("worktree", String(localized: "New worktree"))]
            case .replies:
                [("paragraph", String(localized: "By paragraph")), ("turn", String(localized: "After each turn"))]
            case .remote, .autoPull, .browser, .settleOnMerge, .keepPullRequests, .resume, .credits:
                [(true, String(localized: "On")), (false, String(localized: "Off"))]
            case .settleDays:
                [(.null, String(localized: "Never")), (1, String(localized: "1 day"))] + [3, 7, 14, 30, 60, 90].map {
                    (.number(Double($0)), String(localized: "\($0) days"))
                }
            case .naming:
                [("static", String(localized: "Fixed prefix")), ("semantic", String(localized: "Semantic prefix")),
                 ("custom", String(localized: "Custom instructions"))]
            case .prefix, .instructions:
                []
            case .submodules:
                [("recursive", String(localized: "Recursive")), ("top-level", String(localized: "Top level")),
                 ("none", String(localized: "Skip"))]
            }
        }

        func label(_ value: JSON) -> String {
            if let label = choices.first(where: { $0.0 == value })?.1 { return label }
            if self == .settleDays, let days = value.int { return String(localized: "\(days) days") }
            if self == .prefix || self == .instructions {
                guard let text = value.string, !text.isEmpty else {
                    return self == .prefix ? String(localized: "No prefix") : String(localized: "No instructions")
                }
                return visibleApprovalText(String(text.prefix(100)))
            }
            return value.string ?? String(localized: "Automatic")
        }

        func accepts(_ value: JSON, allowedModes: Set<String>) -> Bool {
            switch self {
            case .prefix, .instructions: return value.string != nil
            case .settleDays: return value == .null || (1...90).contains(value.int ?? 0)
            case .permissions: guard allowedModes.contains(value.string ?? "") else { return false }
            default: break
            }
            return choices.contains { $0.0 == value }
        }
    }

    static var changed: RPCError {
        RPCError(String(localized: "Project settings changed. Reopen this page and try again."))
    }

    let machine: [Field: JSON]
    let policy: JSON
    let checked: Set<Field>

    init?(config: JSON) {
        let settings = config["settings"]
        guard config["environment"]["capabilities"]["projectSettingsOverrides"] == true,
              settings["projectSettingsFolded"] == true else { return nil }
        let capabilities = config["environment"]["capabilities"]
        if capabilities["projectSettingsPrecondition"] != true {
            checked = []
        } else if let keys = capabilities["projectSettingsPreconditionKeys"].array {
            checked = Set(keys.compactMap { $0.string.flatMap(Field.init(rawValue:)) })
        } else {
            checked = [.permissions, .workspace, .replies, .remote, .submodules, .autoPull]
        }
        let managed = config["managedPolicy"]
        policy = ["organization": managed["organization"], "lockedSettings": managed["lockedSettings"],
                  "maxRuntimeMode": managed["limits"]["maxRuntimeMode"]]
        machine = Dictionary(uniqueKeysWithValues: Field.allCases.map { ($0, settings[$0.rawValue]) })
    }

    func allows(_ field: Field, projectID: String, permissions: Set<String>, entry: JSON) -> Bool {
        let rules = ServerPreferences(permissions: permissions, config: ["managedPolicy": policy])
        guard checked.contains(field), rules.allows(field.rawValue), rules.allows("projectSettingsOverrides." + projectID + "." + field.rawValue),
              permissions.contains("orchestration:operate") else { return false }
        // A project server with a transport carries a command, even when echoed unchanged.
        return permissions.contains("providers:manage") ||
            entry["mcpServers"].object?.values.contains(where: { $0["transport"] != .null }) != true
    }

    // Merge unrelated changes from the latest read. The host checks that snapshot before replacing the entry.
    func patch(projectID: String, original: JSON, edits: [Field: JSON?], settings: JSON,
               permissions: Set<String>, allowedModes: Set<String>) throws -> JSON? {
        guard settings["projectSettingsFolded"] == true,
              let entries = settings["projectSettingsOverrides"].object else { throw Self.changed }
        let live = entries[projectID] ?? [:]
        guard var next = live.object else { throw Self.changed }
        var inherited: [String: JSON] = [:]
        func checkDefault(_ field: Field) throws {
            let key = field.rawValue
            guard checked.contains(field), settings[key] == machine[field] else { throw Self.changed }
            inherited[key] = settings[key]
        }
        for (field, value) in edits {
            let key = field.rawValue
            guard allows(field, projectID: projectID, permissions: permissions, entry: live),
                  value.map({ field.accepts($0, allowedModes: allowedModes) }) ?? true,
                  next[key] == original.object?[key] || next[key] == value else { throw Self.changed }
            if value == nil || next[key] == nil { try checkDefault(field) }
            next[key] = value
        }
        // The mode and the text it activates form one naming rule.
        if edits.keys.contains(where: { $0 == .naming || $0 == .prefix || $0 == .instructions }) {
            var rule: [Field] = [.naming]
            switch next[Field.naming.rawValue] ?? machine[.naming] {
            case "static": rule.append(.prefix)
            case "custom": rule.append(.instructions)
            default: break
            }
            for field in rule where !edits.keys.contains(field) {
                guard next[field.rawValue] == original.object?[field.rawValue] else { throw Self.changed }
                if next[field.rawValue] == nil { try checkDefault(field) }
            }
        }
        guard next != live.object else { return nil }
        let replacement: JSON = next.isEmpty ? .null : .object(next)
        return ["patch": ["projectSettingsOverrides": .object([projectID: replacement])],
                "expectedProjectSettings": ["projectId": .string(projectID), "overrides": entries[projectID] ?? .null,
                                            "inherited": .object(inherited)]]
    }
}

final class ProjectDefaultsPage: SettingsList {
    private typealias Field = ProjectThreadDefaults.Field
    private weak var owner: WorkspaceController?
    private let project: Project
    private let machine: String
    private let subscription: RPCSubscription
    private let defaults: ProjectThreadDefaults
    private let original: JSON
    // An absent edit leaves the value alone. A nil edit inherits. JSON null means Never.
    private var edits: [Field: JSON?] = [:]
    private var saving = false

    init?(owner: WorkspaceController, project: Project, machine: String) {
        guard let configuration = owner.configuration, let defaults = configuration.projectDefaults else { return nil }
        self.owner = owner
        self.project = project
        self.machine = machine
        self.subscription = configuration.subscription
        self.defaults = defaults
        original = configuration.catalog.overrides[project.id] ?? [:]
        super.init(style: .insetGrouped)
        guard current != nil else { return nil }
    }

    required init?(coder: NSCoder) { fatalError() }

    private var current: WorkspaceController? {
        guard let owner, owner.canOperate, owner.catalogReady, owner.configuration?.subscription == subscription,
              owner.configuration?.projectDefaults?.policy == defaults.policy,
              owner.configuration?.projectDefaults?.checked == defaults.checked,
              owner.sessions == nil || owner.sessions?.active === owner,
              let live = owner.project(project.id), live.workspaceRoot.utf8.elementsEqual(project.workspaceRoot.utf8),
              live.raw["archivedAt"] == project.raw["archivedAt"] else { return nil }
        return owner
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Project defaults")
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Save"), style: .done, target: self, action: #selector(save))
        render()
    }

    // Reloading the menu must not replace the measured heights above it with estimates.
    private var measured: [IndexPath: (title: String, width: CGFloat, size: UIContentSizeCategory, height: CGFloat)] = [:]

    override func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        let row = sections[indexPath.section].rows[indexPath.row]
        measured[indexPath] = (row.title, tableView.bounds.width, traitCollection.preferredContentSizeCategory, cell.bounds.height)
    }

    override func tableView(_ tableView: UITableView, estimatedHeightForRowAt indexPath: IndexPath) -> CGFloat {
        guard let row = measured[indexPath], row.width == tableView.bounds.width,
              row.size == traitCollection.preferredContentSizeCategory,
              row.title == sections[indexPath.section].rows[indexPath.row].title else { return tableView.estimatedRowHeight }
        return row.height
    }

    private func modes(_ owner: WorkspaceController) -> Set<String> {
        Set(owner.catalog?.forProject(project).providers.flatMap(\.runtimeModes) ?? [])
    }

    private func choose(_ value: JSON?, for field: Field) {
        guard !saving, let owner = current,
              defaults.allows(field, projectID: project.id, permissions: owner.environment.permissions, entry: original),
              value.map({ field.accepts($0, allowedModes: modes(owner)) }) ?? true else {
            return failure(ProjectThreadDefaults.changed.localizedDescription)
        }
        if original.object?[field.rawValue] == value { edits.removeValue(forKey: field) }
        else { edits.updateValue(value, forKey: field) }
        render()
    }

    private func selected(_ field: Field) -> JSON? {
        edits[field] ?? original.object?[field.rawValue]
    }

    private func effective(_ field: Field) -> JSON {
        selected(field) ?? defaults.machine[field] ?? .null
    }

    private func row(_ field: Field) -> Row {
        let picked = selected(field)
        let inherited = defaults.machine[field] ?? .null
        let value = picked ?? inherited
        let label = field.label(value)
        let source = picked == nil ? String(localized: "Machine default") : String(localized: "This project only")
        guard let owner = current, defaults.allows(field, projectID: project.id, permissions: owner.environment.permissions, entry: original) else {
            return Row(field.title, detail: source, accessory: .menu(label, nil))
        }
        let inherit = UIAction(title: String(localized: "Use default"), subtitle: field.label(inherited),
                               state: picked == nil ? .on : .off) { [weak self] _ in self?.request(nil, for: field) }
        let allowed = field == .permissions ? modes(owner) : []
        let choices = field.choices.filter { field != .permissions || allowed.contains($0.0.string ?? "") }
        var actions = choices.map { value, title in
            UIAction(title: title, state: picked == value ? .on : .off) { [weak self] _ in self?.request(value, for: field) }
        }
        if field == .prefix || field == .instructions {
            actions.append(UIAction(title: String(localized: "Edit"), image: UIImage(systemName: "pencil")) { [weak self] _ in
                self?.editBranchSetting(field, value: value.string ?? "") { [weak self] text in
                    self?.choose(.string(text), for: field)
                }
            })
        } else if field == .settleDays {
            actions.append(UIAction(title: String(localized: "Custom…")) { [weak self] _ in
                self?.editSettleDays(value.int) { [weak self] days in self?.choose(.number(Double(days)), for: field) }
            })
        }
        return Row(field.title, detail: source, accessory: .menu(label, UIMenu(children: [inherit] + actions)))
    }

    private func request(_ value: JSON?, for field: Field) {
        guard field == .browser, effective(field) != true, (value ?? defaults.machine[field]) == true else {
            return choose(value, for: field)
        }
        let message = visibleApprovalText(project.title + " · " + machine) + "\n\n"
            + String(localized: "Agents can interact with the browser on this environment.")
        let alert = UIAlertController(title: field.title, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Turn on"), style: .default) { [weak self] _ in
            self?.choose(value, for: field)
        })
        present(alert, animated: true)
    }

    private func render() {
        let name = visibleApprovalText(project.title)
        let location = visibleApprovalText(machine + "\n" + project.workspaceRoot)
        let managed: String?
        if owner?.environment.permissions.contains("settings:write") != true {
            managed = String(localized: "Read only")
        } else if defaults.checked.count < Field.allCases.count {
            managed = String(localized: "Update T3 Code on \(visibleApprovalText(machine)) to edit project defaults.")
        } else {
            managed = defaults.policy["organization"].string.map { String(localized: "Some settings are managed by \($0).") }
        }
        var worktrees = [row(.remote), row(.submodules), row(.naming)]
        let mode = effective(.naming)
        if mode == "static" || edits.keys.contains(.prefix) { worktrees.append(row(.prefix)) }
        if mode == "custom" || edits.keys.contains(.instructions) { worktrees.append(row(.instructions)) }
        sections = [Section(nil, [Row(name, detail: location, symbol: "folder")]),
                    Section(String(localized: "Threads"), [row(.permissions), row(.workspace), row(.replies),
                                                          row(.browser), row(.resume)], footer: managed),
                    Section(String(localized: "Thread list"), [row(.settleDays), row(.keepPullRequests), row(.settleOnMerge)]),
                    Section(String(localized: "Worktrees"), worktrees),
                    Section("Git", [row(.autoPull), row(.credits)])]
        navigationItem.rightBarButtonItem?.isEnabled = !saving && !edits.isEmpty
    }

    @objc private func save() {
        guard !saving, !edits.isEmpty, let owner = current else { return failure(ProjectThreadDefaults.changed.localizedDescription) }
        saving = true
        navigationItem.rightBarButtonItem?.isEnabled = false
        navigationItem.hidesBackButton = true
        navigationController?.isModalInPresentation = true
        tableView.isUserInteractionEnabled = false
        Task {
            defer {
                saving = false
                navigationItem.hidesBackButton = false
                navigationController?.isModalInPresentation = false
                tableView.isUserInteractionEnabled = true
                render()
            }
            do {
                let settings = try await owner.rpc.call("server.getSettings", [:], whileActive: subscription)
                guard current === owner, navigationController?.topViewController === self else {
                    throw ProjectThreadDefaults.changed
                }
                if let input = try defaults.patch(projectID: project.id, original: original, edits: edits, settings: settings,
                                                  permissions: owner.environment.permissions, allowedModes: modes(owner)) {
                    let saved = try await owner.rpc.call("server.updateSettings", input, whileActive: subscription)
                    let entry = saved["projectSettingsOverrides"][project.id]
                    guard saved["projectSettingsOverrides"].object != nil,
                          edits.allSatisfy({ entry.object?[$0.key.rawValue] == $0.value }) else { throw ProjectThreadDefaults.changed }
                }
                if navigationController?.topViewController === self { navigationController?.popViewController(animated: true) }
            } catch let error as RPCError where error.detail["operation"] == "project-settings-changed" {
                failure(ProjectThreadDefaults.changed.localizedDescription)
            } catch { failure(error.localizedDescription) }
        }
    }
}

extension SettingsList {
    func editSettleDays(_ days: Int?, apply: @escaping (Int) -> Void) {
        let alert = UIAlertController(title: ProjectThreadDefaults.Field.settleDays.title,
                                      message: String(localized: "Enter a number from 1 to 90."), preferredStyle: .alert)
        alert.addTextField { field in
            field.keyboardType = .numberPad
            field.text = days.map(String.init)
            field.accessibilityLabel = alert.title
        }
        let done = UIAlertAction(title: String(localized: "Done"), style: .default) { [weak alert] _ in
            if let number = Int(alert?.textFields?.first?.text ?? ""), (1...90).contains(number) { apply(number) }
        }
        done.isEnabled = (1...90).contains(days ?? 0)
        alert.textFields?.first?.addAction(UIAction { action in
            done.isEnabled = (1...90).contains(Int((action.sender as? UITextField)?.text ?? "") ?? 0)
        }, for: .editingChanged)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(done)
        present(alert, animated: true)
    }

    func editBranchSetting(_ field: ProjectThreadDefaults.Field, value: String, apply: @escaping (String) -> Void) {
        if field == .prefix {
            let alert = UIAlertController(title: field.title, message: nil, preferredStyle: .alert)
            alert.addTextField { input in
                input.autocapitalizationType = .none
                input.autocorrectionType = .no
                input.smartDashesType = .no
                input.smartQuotesType = .no
                input.placeholder = String(localized: "No prefix")
                input.text = value
                input.accessibilityLabel = field.title
            }
            alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
            alert.addAction(UIAlertAction(title: String(localized: "Done"), style: .default) { [weak alert] _ in
                apply(alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            })
            present(alert, animated: true)
            return
        }
        editMultiline(field.title, value: value) { apply($0.trimmingCharacters(in: .whitespacesAndNewlines)) }
    }
}
