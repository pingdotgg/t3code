import UIKit

final class ProjectSettingsViewController: UITableViewController {
    private weak var owner: WorkspaceController?
    private let rpc: RPCClient
    private let machine: String
    private let showsDefaults: Bool
    private let showsTrackers: Bool
    private let project: Project
    private let name = ProjectField()
    private let pin = UISwitch()
    private let archive = UISwitch()
    private let model = UIButton(type: .system)
    private let workspace = UIButton(type: .system)
    private let providers: [ChatProvider]
    private let originalModel: JSON
    private let originalWorkspace: JSON
    private var selectedModel: JSON
    private var selectedWorkspace: JSON
    private let canEdit: Bool
    private let canBrowse: Bool
    private var folders: ProjectFolders
    private var folderLoad: Task<Void, Never>?
    private var folderError: String?
    private var saving = false
    private lazy var rows = [
        ProjectFormCell(name),
        row(String(localized: "Default model"), model),
        newThreadsCell(),
        row(String(localized: "Pinned"), pin),
        row(String(localized: "Archived"), archive)
    ] + (showsTrackers ? [disclosure(String(localized: "Issue trackers"))] : [])

    init(owner: WorkspaceController, project: Project) {
        self.owner = owner
        let permissions = owner.environment.permissions
        let catalog = owner.catalog
        rpc = owner.rpc
        machine = MachineInbox.name(owner.environment, among: owner.sessions?.machines.map(\.environment) ?? [])
        showsDefaults = owner.configuration?.projectDefaults != nil && !project.isScratch(root: catalog?.scratchWorkspaceRoot)
        showsTrackers = catalog?.supportsIssueTrackers == true && permissions.contains("orchestration:read") &&
            project.raw["archivedAt"] == .null && !project.isScratch(root: catalog?.scratchWorkspaceRoot)
        self.project = project
        canEdit = permissions.contains("orchestration:operate")
        canBrowse = permissions.contains("filesystem:read")
        folders = ProjectFolders(tracked: project.raw["trackedFolders"].array ?? [])
        let overrides = catalog?.overrides[project.id]?.object
        let legacy = catalog?.projectSettingsFolded == true ? JSON.null : project.raw
        originalModel = overrides?["defaultModelSelection"] ?? legacy["defaultModelSelection"]
        originalWorkspace = overrides?["defaultThreadEnvMode"] ?? legacy["defaultThreadEnvMode"]
        selectedModel = originalModel
        selectedWorkspace = originalWorkspace
        providers = catalog?.forProject(project.id).providers ?? []
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { folderLoad?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Project settings")
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Save"), style: .done, target: self, action: #selector(save))
        name.text = project.title
        name.placeholder = String(localized: "Project name")
        name.accessibilityLabel = name.placeholder
        name.addTarget(self, action: #selector(updateSave), for: .editingChanged)
        name.addTarget(self, action: #selector(endEditing), for: .editingDidEndOnExit)
        pin.isOn = project.raw["pinnedAt"].string != nil
        archive.isOn = project.raw["archivedAt"].string != nil
        for control in [name, pin, archive, model, workspace] { control.isEnabled = canEdit }
        for toggle in [pin, archive] { toggle.addTarget(self, action: #selector(updateSave), for: .valueChanged) }
        for button in [model, workspace] {
            button.showsMenuAsPrimaryAction = true
            button.titleLabel?.font = .preferredFont(forTextStyle: .body)
            button.titleLabel?.adjustsFontForContentSizeCategory = true
            button.titleLabel?.lineBreakMode = .byTruncatingMiddle
            button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        updateMenus()
        if canBrowse { loadFolders() }
    }

    private func loadFolders() {
        folderLoad = Task { [weak self, rpc, project] in
            async let listed = rpc.call("workspace.listFolders", ["projectId": .string(project.id)])
            async let scanned = rpc.call("workspace.scanFolders", ["workspaceRoot": .string(project.workspaceRoot)])
            var tracked = project.raw["trackedFolders"].array ?? []
            var suggestions: [JSON] = []
            var failure: String?
            do { tracked = try await listed["folders"].array ?? tracked }
            catch { failure = error.localizedDescription }
            do { suggestions = try await scanned["folders"].array ?? [] }
            catch { failure = failure ?? error.localizedDescription }
            guard let self, !Task.isCancelled else { return }
            folders = ProjectFolders(tracked: tracked, scanned: suggestions)
            folderError = failure
            folderLoad = nil
            refreshFolders()
        }
    }

    private func newThreadsCell() -> UITableViewCell {
        let title = String(localized: "New threads")
        guard showsDefaults else { return row(title, workspace) }
        return disclosure(title, detail: String(localized: "Permissions and workspace"))
    }

    private func disclosure(_ title: String, detail: String? = nil) -> UITableViewCell {
        let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
        var content = cell.defaultContentConfiguration()
        content.text = title
        content.secondaryText = detail
        content.secondaryTextProperties.numberOfLines = 0
        cell.contentConfiguration = content
        cell.accessoryType = .disclosureIndicator
        cell.accessibilityTraits = .button
        return cell
    }

    private func row(_ title: String, _ control: UIControl) -> UITableViewCell {
        let label = UILabel()
        label.text = title
        label.font = .preferredFont(forTextStyle: .body)
        label.adjustsFontForContentSizeCategory = true
        label.numberOfLines = 0
        control.accessibilityLabel = title
        let stack = UIStackView(arrangedSubviews: [label, control])
        stack.spacing = 12
        stack.alignment = .center
        return ProjectFormCell(stack)
    }

    private func updateMenus() {
        let inherit = String(localized: "Use default")
        let modes: [(String, JSON)] = [(inherit, .null), (String(localized: "Local"), "local"), (String(localized: "Worktree"), "worktree")]
        workspace.setTitle(modes.first { $0.1 == selectedWorkspace }?.0 ?? inherit, for: .normal)
        workspace.menu = UIMenu(children: modes.map { title, value in
            UIAction(title: title, state: selectedWorkspace == value ? .on : .off) { [weak self] _ in
                self?.selectedWorkspace = value
                self?.updateMenus()
            }
        })
        workspace.accessibilityValue = workspace.currentTitle

        let clear = UIAction(title: inherit, state: selectedModel == .null ? .on : .off) { [weak self] _ in
            self?.selectedModel = .null
            self?.updateMenus()
        }
        var current = selectedModel["model"].string ?? inherit
        let choices = providers.map { provider in
            UIMenu(title: provider.name, children: provider.models.map { item in
                let matches = selectedModel["instanceId"].string == provider.id && selectedModel["model"].string == item.id
                if matches { current = item.name }
                return UIAction(title: item.name, state: matches ? .on : .off) { [weak self] _ in
                    guard !matches else { return }
                    self?.selectedModel = ["instanceId": .string(provider.id), "model": .string(item.id)]
                    self?.updateMenus()
                }
            })
        }
        model.setTitle(current, for: .normal)
        model.menu = UIMenu(children: [clear] + choices)
        model.accessibilityValue = current
        updateSave()
    }

    private var trimmedName: String {
        (name.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // Only send edited fields so another device can update the others while this sheet is open.
    private var changes: [String: JSON] {
        var changes = folders.changes
        if trimmedName != project.title { changes["title"] = .string(trimmedName) }
        if pin.isOn != (project.raw["pinnedAt"].string != nil) { changes["pinned"] = .bool(pin.isOn) }
        if archive.isOn != (project.raw["archivedAt"].string != nil) { changes["archived"] = .bool(archive.isOn) }
        if selectedModel != originalModel { changes["defaultModelSelection"] = selectedModel }
        if selectedWorkspace != originalWorkspace { changes["defaultThreadEnvMode"] = selectedWorkspace }
        return changes
    }

    @objc private func endEditing() { name.resignFirstResponder() }

    @objc private func updateSave() {
        navigationItem.rightBarButtonItem?.isEnabled = canEdit && !saving && !trimmedName.isEmpty && !folders.overLimit && !changes.isEmpty
    }

    private func setSaving(_ value: Bool) {
        saving = value
        navigationController?.isModalInPresentation = value
        navigationItem.leftBarButtonItem?.isEnabled = !value
        tableView.isUserInteractionEnabled = !value
        updateSave()
    }

    @objc private func save() {
        guard navigationItem.rightBarButtonItem?.isEnabled == true else { return }
        endEditing()
        setSaving(true)
        var mutation = JSON.object(changes)
        mutation["type"] = "project.update"
        mutation["projectId"] = .string(project.id)
        mutation["commandId"] = .string(UUID().uuidString)
        Task {
            do {
                _ = try await rpc.call("projects.mutate", mutation)
                dismiss(animated: true)
            } catch {
                setSaving(false)
                reportFailure(error)
            }
        }
    }

    private func refreshFolders() {
        updateSave()
        tableView.reloadSections(IndexSet(integer: 1), with: .none)
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? rows.count : folders.items.count + (canEdit && folderLoad == nil ? 1 : 0)
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        section == 1 ? String(localized: "Repositories") : nil
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        if section == 0 { return visibleApprovalText(machine + "\n" + project.workspaceRoot) }
        if folderLoad != nil { return String(localized: "Loading folders…") }
        if folders.overLimit { return String(localized: "Select up to 128 additional folders.") }
        let hint = String(localized: "Agents can work in checked folders. Unchecking a folder keeps its files. Repositories inside the project are included automatically.")
        return [folderError, hint].compactMap { $0 }.joined(separator: "\n")
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if indexPath.section == 0 {
            let cell = rows[indexPath.row]
            cell.backgroundColor = .secondarySystemGroupedBackground
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "repository") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "repository")
        cell.backgroundColor = .secondarySystemGroupedBackground
        var content = cell.defaultContentConfiguration()
        if indexPath.row == folders.items.count {
            content.text = String(localized: "Add folder by path")
            content.image = UIImage(systemName: "plus")
            content.textProperties.color = .tintColor
            cell.selectionStyle = .default
            cell.accessibilityTraits = .button
        } else {
            let item = folders.items[indexPath.row]
            let editable = canEdit && !item.discovered && folderLoad == nil
            content.text = item.name
            content.image = UIImage(systemName: item.selected ? "checkmark.circle.fill" : "circle")
            content.imageProperties.tintColor = editable ? .tintColor : .secondaryLabel
            var details: [String] = []
            if item.discovered { details.append(String(localized: "Included automatically")) }
            if item.state == "missing" { details.append(String(localized: "Missing folder")) }
            details.append(item.path)
            content.secondaryText = details.joined(separator: " · ")
            content.secondaryTextProperties.numberOfLines = 0
            content.secondaryTextProperties.color = item.state == "missing" ? .systemOrange : .secondaryLabel
            cell.selectionStyle = editable ? .default : .none
            cell.accessibilityTraits = editable ? .button : .staticText
            if item.selected { cell.accessibilityTraits.insert(.selected) }
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: false)
        if indexPath.section == 0, indexPath.row == 2, showsDefaults, !saving {
            guard let owner, let page = ProjectDefaultsPage(owner: owner, project: project, machine: machine) else {
                return reportFailure(ProjectThreadDefaults.changed)
            }
            navigationController?.pushViewController(page, animated: true)
            return
        }
        if indexPath.section == 0, showsTrackers, indexPath.row == rows.count - 1, !saving {
            guard let owner, let page = ProjectTrackersPage(owner: owner, project: project, machine: machine) else {
                return reportFailure(ProjectThreadDefaults.changed)
            }
            navigationController?.pushViewController(page, animated: true)
            return
        }
        guard indexPath.section == 1, canEdit, !saving, folderLoad == nil else { return }
        if indexPath.row < folders.items.count {
            folders.toggle(indexPath.row)
            refreshFolders()
            return
        }
        let alert = UIAlertController(title: String(localized: "Add folder by path"),
                                      message: String(localized: "Enter the absolute path of a folder on the host."), preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = String(localized: "Folder path")
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.smartQuotesType = .no
            field.smartDashesType = .no
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Add"), style: .default) { [weak self, weak alert] _ in
            guard let self, let path = alert?.textFields?.first?.text else { return }
            guard folders.include(path: path) else {
                return reportFailure(RPCError(String(localized: "Enter an absolute folder path.")))
            }
            refreshFolders()
        })
        present(alert, animated: true)
    }
}

// The workspace already subscribes to machine settings. Keep only the defaults this page edits.
struct ProjectThreadDefaults: Equatable, Sendable {
    enum Field: String, CaseIterable, Sendable {
        case permissions = "defaultRuntimeMode"
        case workspace = "defaultThreadEnvMode"
        case replies = "responseStreamingMode"
        case remote = "newWorktreesStartFromOrigin"
        case submodules = "worktreeSubmodules"
        case autoPull = "defaultAutoPull"

        var title: String {
            switch self {
            case .permissions: String(localized: "Default permissions")
            case .workspace: String(localized: "Workspace")
            case .replies: String(localized: "Show replies")
            case .remote: String(localized: "Start worktrees from origin")
            case .submodules: String(localized: "Submodules")
            case .autoPull: String(localized: "Pull clean default branches automatically")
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
            case .remote, .autoPull:
                [(true, String(localized: "On")), (false, String(localized: "Off"))]
            case .submodules:
                [("recursive", String(localized: "Recursive")), ("top-level", String(localized: "Top level")),
                 ("none", String(localized: "Skip"))]
            }
        }

        func label(_ value: JSON) -> String {
            choices.first { $0.0 == value }?.1 ?? value.string ?? String(localized: "Use project default")
        }
    }

    static var changed: RPCError {
        RPCError(String(localized: "Project settings changed. Reopen this page and try again."))
    }

    let machine: [Field: JSON]
    let policy: JSON
    let canCheckChanges: Bool

    init?(config: JSON) {
        let settings = config["settings"]
        guard config["environment"]["capabilities"]["projectSettingsOverrides"] == true,
              settings["projectSettingsFolded"] == true else { return nil }
        canCheckChanges = config["environment"]["capabilities"]["projectSettingsPrecondition"] == true
        let managed = config["managedPolicy"]
        policy = ["organization": managed["organization"], "lockedSettings": managed["lockedSettings"],
                  "maxRuntimeMode": managed["limits"]["maxRuntimeMode"]]
        machine = Dictionary(uniqueKeysWithValues: Field.allCases.map { ($0, settings[$0.rawValue]) })
    }

    func allows(_ field: Field, projectID: String, permissions: Set<String>, entry: JSON) -> Bool {
        let rules = ServerPreferences(permissions: permissions, config: ["managedPolicy": policy])
        guard canCheckChanges, rules.allows(field.rawValue), rules.allows("projectSettingsOverrides." + projectID + "." + field.rawValue),
              permissions.contains("orchestration:operate") else { return false }
        // A project server with a transport carries a command, even when echoed unchanged.
        return permissions.contains("providers:manage") ||
            entry["mcpServers"].object?.values.contains(where: { $0["transport"] != .null }) != true
    }

    // Merge unrelated changes from the latest read. The host checks that snapshot before replacing the entry.
    func patch(projectID: String, original: JSON, edits: [Field: JSON], settings: JSON,
               permissions: Set<String>, allowedModes: Set<String>) throws -> JSON? {
        guard settings["projectSettingsFolded"] == true,
              let entries = settings["projectSettingsOverrides"].object else { throw Self.changed }
        let live = entries[projectID] ?? [:]
        guard var next = live.object else { throw Self.changed }
        var inherited: [String: JSON] = [:]
        for (field, value) in edits {
            let key = field.rawValue
            guard allows(field, projectID: projectID, permissions: permissions, entry: live),
                  value == .null || field.choices.contains(where: { $0.0 == value }),
                  field != .permissions || value == .null || allowedModes.contains(value.string ?? ""),
                  live[key] == original[key] || live[key] == value else { throw Self.changed }
            if value == .null || live[key] == .null {
                guard settings[key] == machine[field] else { throw Self.changed }
                inherited[key] = settings[key]
            }
            next[key] = value == .null ? nil : value
        }
        guard next != live.object else { return nil }
        let replacement: JSON = next.isEmpty ? .null : .object(next)
        return ["patch": ["projectSettingsOverrides": .object([projectID: replacement])],
                "expectedProjectSettings": ["projectId": .string(projectID), "overrides": entries[projectID] ?? .null,
                                            "inherited": .object(inherited)]]
    }
}

private final class ProjectDefaultsPage: SettingsList {
    private typealias Field = ProjectThreadDefaults.Field
    private weak var owner: WorkspaceController?
    private let project: Project
    private let machine: String
    private let subscription: RPCSubscription
    private let defaults: ProjectThreadDefaults
    private let original: JSON
    private var edits: [Field: JSON] = [:]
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
              owner.configuration?.projectDefaults?.canCheckChanges == defaults.canCheckChanges,
              owner.sessions == nil || owner.sessions?.active === owner,
              let live = owner.project(project.id), live.workspaceRoot.utf8.elementsEqual(project.workspaceRoot.utf8),
              live.raw["archivedAt"] == project.raw["archivedAt"] else { return nil }
        return owner
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "New threads")
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Save"), style: .done, target: self, action: #selector(save))
        render()
    }

    private func modes(_ owner: WorkspaceController) -> Set<String> {
        Set(owner.catalog?.forProject(project).providers.flatMap(\.runtimeModes) ?? [])
    }

    private func choose(_ value: JSON, for field: Field) {
        guard !saving, let owner = current,
              defaults.allows(field, projectID: project.id, permissions: owner.environment.permissions, entry: original),
              field != .permissions || value == .null || modes(owner).contains(value.string ?? "") else {
            return failure(ProjectThreadDefaults.changed.localizedDescription)
        }
        edits[field] = original[field.rawValue] == value ? nil : value
        render()
    }

    private func row(_ field: Field) -> Row {
        let picked = edits[field] ?? original[field.rawValue]
        let inherited = defaults.machine[field] ?? .null
        let value = picked == .null ? inherited : picked
        let label = value == .null ? String(localized: "Automatic") : field.label(value)
        let source = picked == .null ? String(localized: "Machine default") : String(localized: "This project only")
        guard let owner = current, defaults.allows(field, projectID: project.id, permissions: owner.environment.permissions, entry: original) else {
            return Row(field.title, detail: source, accessory: .menu(label, nil))
        }
        let inherit = UIAction(title: String(localized: "Use default"), subtitle: field.label(inherited),
                               state: picked == .null ? .on : .off) { [weak self] _ in self?.choose(.null, for: field) }
        let allowed = modes(owner)
        let choices = field.choices.filter { field != .permissions || allowed.contains($0.0.string ?? "") }
        let actions = choices.map { value, title in
            UIAction(title: title, state: picked == value ? .on : .off) { [weak self] _ in self?.choose(value, for: field) }
        }
        return Row(field.title, detail: source, accessory: .menu(label, UIMenu(children: [inherit] + actions)))
    }

    private func render() {
        let name = visibleApprovalText(project.title)
        let location = visibleApprovalText(machine + "\n" + project.workspaceRoot)
        let managed: String?
        if owner?.environment.permissions.contains("settings:write") != true {
            managed = String(localized: "Read only")
        } else if !defaults.canCheckChanges {
            managed = String(localized: "Update T3 Code on \(visibleApprovalText(machine)) to edit project defaults.")
        } else {
            managed = defaults.policy["organization"].string.map { String(localized: "Some settings are managed by \($0).") }
        }
        sections = [Section(nil, [Row(name, detail: location, symbol: "folder")]),
                    Section(nil, [row(.permissions), row(.workspace), row(.replies)], footer: managed),
                    Section(String(localized: "Worktrees"), [row(.remote), row(.submodules), row(.autoPull)])]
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
                    guard saved["projectSettingsOverrides"].object != nil, edits.allSatisfy({ entry[$0.key.rawValue] == $0.value }) else { throw ProjectThreadDefaults.changed }
                }
                if navigationController?.topViewController === self { navigationController?.popViewController(animated: true) }
            } catch let error as RPCError where error.detail["operation"] == "project-settings-changed" {
                failure(ProjectThreadDefaults.changed.localizedDescription)
            } catch { failure(error.localizedDescription) }
        }
    }
}

// The first account of each tracker has no ID. A project can use only one account at a time.
struct ProjectTrackers {
    struct Key: Hashable {
        let tracker: String
        let accountID: String?

        init(_ row: JSON, added: Bool) throws {
            guard let tracker = row["tracker"].string, !tracker.isEmpty,
                  added ? row["accountId"].string?.isEmpty == false : row["accountId"] == .null else {
                throw ProjectThreadDefaults.changed
            }
            self.tracker = tracker
            accountID = row["accountId"].string
        }
    }

    struct Link: Equatable {
        let account: Key
        var scopes: [String]

        init(_ binding: JSON, added: Bool) throws {
            account = try Key(binding, added: added)
            let additional = binding["additionalScopes"]
            guard let primary = binding["scope"].string, !primary.isEmpty,
                  additional == .null || additional.array != nil else { throw ProjectThreadDefaults.changed }
            scopes = [primary] + (additional.array ?? []).compactMap(\.string)
            guard scopes.count == 1 + (additional.array?.count ?? 0), !scopes.contains(""),
                  scopes.count <= 251, Set(scopes).count == scopes.count else { throw ProjectThreadDefaults.changed }
        }

        init(account: Key, scopes: [String]) {
            self.account = account
            self.scopes = scopes
        }
    }

    let revision: String?
    let multiple: Bool
    let entries: [Account]
    let bindings: [String: Link]
    let saved: Link?
    var pick: Link?

    init(_ list: JSON, projectID: String? = nil, multiple: Bool) throws {
        guard let first = list["trackers"].array, let links = list["bindings"].object,
              list["accounts"] == .null || list["accounts"].array != nil,
              list["accountBindings"] == .null || list["accountBindings"].object != nil,
              list["revision"] == .null || list["revision"].string?.isEmpty == false else { throw ProjectThreadDefaults.changed }
        self.multiple = multiple
        revision = list["revision"].string
        var bound = try links.mapValues { try Link($0, added: false) }
        for (id, binding) in list["accountBindings"].object ?? [:] {
            guard multiple, bound[id] == nil else { throw ProjectThreadDefaults.changed }
            bound[id] = try Link(binding, added: true)
        }
        bindings = bound
        saved = projectID.flatMap { bound[$0] }
        pick = saved
        let others = multiple ? list["accounts"].array ?? [] : []
        entries = try first.map { try Account($0, added: false) } + others.map { try Account($0, added: true) }
        guard Set(entries.map(\.key)).count == entries.count else { throw ProjectThreadDefaults.changed }
    }

    var accounts: [Account] { entries.filter(\.usable) }

    func account(_ key: Key) -> Account? { entries.first { $0.key == key && $0.usable } }

    func label(_ account: Account) -> String {
        guard entries.contains(where: { $0.title == account.title && $0.key != account.key }) else { return account.title }
        return account.title + " · " + (account.key.accountID ?? String(localized: "Default"))
    }

    func bound(_ key: Key) -> [String] { pick?.account == key ? pick?.scopes ?? [] : [] }

    mutating func toggle(_ key: Key, scope: String) {
        var keys = bound(key)
        if let index = keys.firstIndex(of: scope) { keys.remove(at: index) }
        else {
            guard keys.count < 251, account(key)?.scopes[scope] != nil else { return }
            keys.append(scope)
        }
        pick = keys.isEmpty ? nil : Link(account: key, scopes: keys)
    }

    var removed: [String] {
        guard let saved else { return [] }
        let kept = Set(bound(saved.account))
        return saved.scopes.filter { !kept.contains($0) }
    }

    // Older hosts have no revision. Keep the binding and account checks on both paths.
    func request(projectID: String, checking live: Self) throws -> JSON {
        guard saved != pick, live.saved == saved, live.revision == revision else { throw ProjectThreadDefaults.changed }
        for key in [saved?.account, pick?.account].compactMap({ $0 }) {
            guard let previous = account(key), previous == live.account(key) else { throw ProjectThreadDefaults.changed }
        }
        var request: JSON = ["projectId": .string(projectID), "binding": .null]
        if let revision { request["expectedRevision"] = .string(revision) }
        if let pick {
            let original = saved?.account == pick.account ? saved?.scopes ?? [] : []
            guard let first = pick.scopes.first, let target = account(pick.account), pick.scopes.count <= 251,
                  Set(pick.scopes).count == pick.scopes.count,
                  pick.scopes.allSatisfy({ target.scopes[$0] != nil || original.contains($0) }) else { throw ProjectThreadDefaults.changed }
            var binding: JSON = ["tracker": .string(pick.account.tracker), "scope": .string(first)]
            if let id = pick.account.accountID { binding["accountId"] = .string(id) }
            if pick.scopes.count > 1 { binding["additionalScopes"] = .array(pick.scopes.dropFirst().map(JSON.string)) }
            request["binding"] = binding
        } else if let id = saved?.account.accountID { request["accountId"] = .string(id) }
        return request
    }
}

final class ProjectTrackersPage: SettingsList {
    private var access: IssueTrackerAccess
    private let project: Project
    private let machine: String
    private let manageAccounts: Bool
    private var reloadAccounts = false
    private var directory: ProjectTrackers?
    private var busy = false

    init?(owner: WorkspaceController, project: Project, machine: String, manageAccounts: Bool = true) {
        guard let access = IssueTrackerAccess(owner, project: project) else { return nil }
        self.access = access
        self.project = project
        self.machine = machine
        self.manageAccounts = manageAccounts
        super.init(style: .insetGrouped)
    }

    required init?(coder: NSCoder) { fatalError() }

    private var writable: Bool { access.writable }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Issue trackers")
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Save"), style: .done, target: self, action: #selector(save))
        refresh()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard reloadAccounts else { return }
        reloadAccounts = false
        directory = nil
        refresh()
    }

    private func render() {
        let header = Row(visibleApprovalText(project.title), detail: visibleApprovalText(machine + "\n" + project.workspaceRoot), symbol: "folder")
        var result = [Section(nil, [header])]
        navigationItem.rightBarButtonItem?.isEnabled = false
        guard let directory else {
            let retry = Row(String(localized: "Try again"), symbol: "arrow.clockwise", color: .tintColor) { [weak self] in self?.refresh() }
            sections = result + [Section(nil, [busy ? Row(String(localized: "Loading…")) : retry])]
            return
        }
        let available = directory.saved.map { directory.account($0.account) != nil } ?? true
        let edit = writable && available && !busy
        navigationItem.rightBarButtonItem?.isEnabled = edit && directory.pick != directory.saved
        let note = !available ? String(localized: "No longer available") : !writable ? String(localized: "Read only")
            : String(localized: "Choose one account. New issues go to the first team or project you select.")
        let accounts = directory.accounts
        let footer = accounts.isEmpty && edit ? nil : note
        result[0] = Section(nil, [header], footer: footer)
        if manageAccounts {
            let enabled = !busy && directory.saved == directory.pick
            result.append(Section(nil, [Row(String(localized: "Manage accounts"), symbol: "person.crop.circle",
                color: enabled ? .label : .secondaryLabel, accessory: .disclosure, action: enabled ? { [weak self] in
                guard let self, !busy, let directory = self.directory, directory.saved == directory.pick,
                      let owner = access.current, let page = IssueTrackerAccountsPage(owner: owner, project: project) else { return }
                reloadAccounts = true
                navigationController?.pushViewController(page, animated: true)
            } : nil)]))
        } else if accounts.isEmpty { result.append(Section(nil, [Row(String(localized: "No results"))])) }
        for account in accounts {
            let keys = directory.bound(account.key)
            let selected = Set(keys)
            let visible = account.scopes.keys.sorted() + keys.filter { account.scopes[$0] == nil }
            let rows = visible.map { key in
                let allowed = edit && (selected.contains(key) || keys.count < 251)
                let name = account.scopes[key] ?? String(localized: "No longer available")
                let detail = key == keys.first ? key + " · " + String(localized: "Default") : key
                return Row(visibleApprovalText(name), detail: visibleApprovalText(detail),
                           symbol: selected.contains(key) ? "checkmark.circle.fill" : "circle",
                           color: allowed ? .label : .secondaryLabel, action: allowed ? { [weak self, id = account.key] in
                    guard let self, !busy, writable else { return }
                    self.directory?.toggle(id, scope: key)
                    render()
                } : nil)
            }
            result.append(Section(directory.label(account), rows.isEmpty ? [Row(String(localized: "No results"))] : rows))
        }
        if edit, directory.pick != nil {
            result.append(Section(nil, [Row(String(localized: "Remove link"), symbol: "link.badge.minus", color: .systemRed) { [weak self] in
                guard let self, !busy, writable else { return }
                self.directory?.pick = nil
                render()
            }]))
        }
        sections = result
    }

    @objc private func save() {
        guard !busy, let directory, directory.saved != directory.pick else { return }
        guard writable else { return failure(ProjectThreadDefaults.changed.localizedDescription) }
        guard let saved = directory.saved, !directory.removed.isEmpty else { refresh(saving: true); return }
        let old = directory.account(saved.account).map(directory.label) ?? saved.account.tracker
        let removal = visibleApprovalText(old + " · " + directory.removed.joined(separator: ", "))
        let target = directory.pick.map { link in
            let name = directory.account(link.account).map(directory.label) ?? link.account.tracker
            return "→ " + name + " · " + link.scopes.joined(separator: ", ")
        }
        let detail = [machine, project.title, project.workspaceRoot, target].compactMap { $0 }.joined(separator: "\n")
        let alert = UIAlertController(title: String(localized: "Remove link to \(removal)?"),
                                      message: visibleApprovalText(detail), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let action = directory.pick == nil ? String(localized: "Remove link") : String(localized: "Save")
        alert.addAction(UIAlertAction(title: action, style: .destructive) { [weak self] _ in
            guard let self, self.directory?.pick == directory.pick, self.directory?.saved == saved else { return }
            refresh(saving: true)
        })
        present(alert, animated: true)
    }

    private func refresh(saving: Bool = false) {
        guard !busy else { return }
        if !saving, let refreshed = access.refreshed() { access = refreshed }
        guard let owner = access.current, !saving || writable else { return failure(ProjectThreadDefaults.changed.localizedDescription) }
        let change = saving ? directory : nil
        busy = true
        navigationItem.hidesBackButton = saving
        navigationController?.isModalInPresentation = saving
        tableView.isUserInteractionEnabled = false
        render()
        Task {
            defer {
                busy = false
                navigationItem.hidesBackButton = false
                navigationController?.isModalInPresentation = false
                tableView.isUserInteractionEnabled = true
                render()
            }
            do {
                directory = try await sync(owner, change: change)
            } catch {
                directory = nil
                guard navigationController?.topViewController === self else { return }
                failure(saving ? String(localized: "Could not confirm the change. Refresh and check access.") : String(localized: "The request failed."))
            }
        }
    }

    private func sync(_ owner: WorkspaceController, change: ProjectTrackers?) async throws -> ProjectTrackers {
        func read() async throws -> ProjectTrackers {
            guard navigationController?.topViewController === self else { throw ProjectThreadDefaults.changed }
            let list = try await access.read(owner)
            guard navigationController?.topViewController === self else { throw ProjectThreadDefaults.changed }
            return list
        }
        let live = try await read()
        guard let change else { return live }
        let input = try change.request(projectID: project.id, checking: live)
        guard writable else { throw ProjectThreadDefaults.changed }
        _ = try await owner.rpc.call("issueTrackers.bindProject", input, whileActive: access.subscription)
        let result = try await read()
        guard result.saved == change.pick,
              change.revision == nil || (result.revision != nil && result.revision != change.revision) else {
            throw ProjectThreadDefaults.changed
        }
        if let key = result.saved?.account, result.account(key) != change.account(key) { throw ProjectThreadDefaults.changed }
        return result
    }
}
