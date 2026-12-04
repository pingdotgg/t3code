import UIKit

final class ProjectSettingsViewController: UITableViewController {
    private let rpc: RPCClient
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
        row(String(localized: "New threads"), workspace),
        row(String(localized: "Pinned"), pin),
        row(String(localized: "Archived"), archive)
    ]

    init(rpc: RPCClient, project: Project, catalog: ProviderCatalog? = nil,
         permissions: Set<String> = ["orchestration:operate"]) {
        self.rpc = rpc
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
        super.init(style: .plain)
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
        if section == 0 { return project.workspaceRoot }
        if folderLoad != nil { return String(localized: "Loading folders…") }
        if folders.overLimit { return String(localized: "Select up to 128 additional folders.") }
        let hint = String(localized: "Agents can work in checked folders. Unchecking a folder keeps its files. Repositories inside the project are included automatically.")
        return [folderError, hint].compactMap { $0 }.joined(separator: "\n")
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if indexPath.section == 0 { return rows[indexPath.row] }
        let cell = tableView.dequeueReusableCell(withIdentifier: "repository") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "repository")
        cell.backgroundColor = .black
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
