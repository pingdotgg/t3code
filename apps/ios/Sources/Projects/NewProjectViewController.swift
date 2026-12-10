import UIKit

final class NewProjectViewController: UITableViewController, UITextFieldDelegate {
    private enum Mode: Int { case folder, new, clone }
    private enum Row: Equatable {
        case note(String, error: Bool = false)
        case folder(name: String, path: String, parent: Bool)
    }

    private let rpc: RPCClient
    private let projects: [Project]
    private let canBrowse: Bool
    private let canCreate: Bool
    private let choosingFolder: Bool
    private let onComplete: (String) -> Void
    private let modes: UISegmentedControl
    private let path = ProjectField()
    private let name = ProjectField()
    private let repository = ProjectField()
    private lazy var modeCell = ProjectFormCell(modes)
    private lazy var pathCell = ProjectFormCell(path)
    private lazy var nameCell = ProjectFormCell(name)
    private lazy var repositoryCell = ProjectFormCell(repository)
    private lazy var lookupButton: UIButton = {
        let button = UIButton(type: .system)
        button.setTitle(String(localized: "Look up repository"), for: .normal)
        button.contentHorizontalAlignment = .leading
        button.showsMenuAsPrimaryAction = true
        button.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
            Task { @MainActor in complete(await self?.providerActions() ?? []) }
        }])
        return button
    }()
    private lazy var lookupCell = ProjectFormCell(lookupButton)

    private var mode: Mode { Mode(rawValue: modes.selectedSegmentIndex) ?? .folder }
    private var folder: HostFolder? { HostFolder(path.text ?? "") }
    private var source: CloneSource? { CloneSource(repository.text ?? "") }
    private var query: String { (repository.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
    private var rows: [Row] = []
    private let newProjectsRoot: String?
    private let offeredProviders: [String: Bool]
    private var requestedDirectory: String?
    private var resolvedDirectory: String?
    private var entries: [HostFolder.Entry] = []
    private var browseError: String?
    private var browseTask: Task<Void, Never>?
    private var submission: Task<Void, Never>?
    private var cloneTask: Task<Void, Never>?
    private var clones: [ProjectClone] = []
    private var cloneError: String?
    private var cloneID: String?
    private let destination = UILabel()
    private lazy var destinationCell = ProjectFormCell(destination)
    private var submitting = false

    init(rpc: RPCClient, projects: [Project], permissions: Set<String>, catalog: ProviderCatalog? = nil,
         replacingFolder: (path: String, machine: String)? = nil, onComplete: @escaping (String) -> Void) {
        self.rpc = rpc
        self.projects = projects
        self.canBrowse = permissions.contains("filesystem:read")
        self.canCreate = permissions.contains("orchestration:operate")
        choosingFolder = replacingFolder != nil
        self.onComplete = onComplete
        newProjectsRoot = catalog?.newProjectsRoot
        offeredProviders = catalog?.offeredSourceControlProviders ?? [:]
        var choices = [String(localized: "Folder"), String(localized: "New")]
        if canCreate && permissions.contains("source-control:write") && permissions.contains("orchestration:read") {
            choices.append(String(localized: "Clone"))
        }
        modes = UISegmentedControl(items: choices)
        super.init(style: .plain)
        let base = catalog?.addProjectBaseDirectory ?? ""
        if let replacingFolder {
            navigationItem.setTitle(String(localized: "Choose folder"), machine: visibleApprovalText(replacingFolder.machine))
        } else { title = String(localized: "Add project") }
        path.text = replacingFolder.flatMap { HostFolder($0.path)?.parent } ?? HostFolder.asDirectory(HostFolder(base)?.path ?? "~/" + base)
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit {
        browseTask?.cancel()
        cloneTask?.cancel()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if navigationController?.isBeingDismissed == true || presentingViewController == nil {
            submission?.cancel()
            cloneTask?.cancel()
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.cancel()
        })
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: String(localized: "Add"), style: .done, target: self, action: #selector(submit))
        modes.selectedSegmentIndex = 0
        modes.addTarget(self, action: #selector(changeMode), for: .valueChanged)
        path.placeholder = String(localized: "Folder path")
        path.accessibilityLabel = path.placeholder
        name.placeholder = String(localized: "Project name")
        name.accessibilityLabel = name.placeholder
        repository.placeholder = String(localized: "Git URL or owner/repository")
        repository.accessibilityLabel = repository.placeholder
        repository.keyboardType = .URL
        repository.returnKeyType = .next
        for field in [path, name, repository] {
            field.delegate = self
            field.addTarget(self, action: #selector(edited), for: .editingChanged)
        }
        refresh(reloadForm: true)
    }

    private var form: [UITableViewCell] {
        switch mode {
        case .folder: choosingFolder ? [pathCell] : [modeCell, pathCell]
        case .new: [modeCell, nameCell]
        case .clone: [modeCell, repositoryCell, lookupCell, pathCell]
        }
    }

    @objc private func changeMode() {
        view.endEditing(true)
        path.accessibilityLabel = mode == .clone ? String(localized: "Parent folder") : path.placeholder
        cloneTask?.cancel()
        clones = []
        cloneError = nil
        if mode == .clone { observeClones() }
        refresh(reloadForm: true)
        if mode == .new { name.becomeFirstResponder() }
        if mode == .clone { repository.becomeFirstResponder() }
    }

    @objc private func edited() { refresh() }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === repository { path.becomeFirstResponder() }
        else if navigationItem.rightBarButtonItem?.isEnabled == true { submit() }
        return false
    }

    private func browse(_ directory: String?) {
        guard directory != requestedDirectory else { return }
        browseTask?.cancel()
        requestedDirectory = directory
        resolvedDirectory = nil
        browseError = nil
        entries = []
        guard let directory else { return }
        browseTask = Task { [weak self, rpc] in
            do {
                let reply = try await rpc.call("filesystem.browse", ["partialPath": .string(directory)])
                guard !Task.isCancelled, let self else { return }
                resolvedDirectory = reply["parentPath"].string
                entries = reply["entries"].array?.compactMap(HostFolder.Entry.init) ?? []
                refresh()
            } catch {
                guard !Task.isCancelled, let self else { return }
                browseError = error.localizedDescription
                refresh()
            }
        }
    }

    private var projectName: String {
        (name.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func refresh(reloadForm: Bool = false) {
        if cloneID != nil { return }
        let folder = self.folder
        let source = mode == .clone ? self.source : nil
        browse(canBrowse && mode != .new ? folder?.directory : nil)
        let button = navigationItem.rightBarButtonItem
        let previous = rows
        rows = []
        switch mode {
        case .new:
            button?.title = String(localized: "Create")
            button?.isEnabled = canCreate && !submitting && !projectName.isEmpty && projectName.utf16.count <= 200
            if let newProjectsRoot { rows.append(.note(String(localized: "Creates a project in \(newProjectsRoot)"))) }
        case .folder, .clone:
            if mode == .clone { lookupButton.isEnabled = !query.isEmpty }
            button?.title = choosingFolder ? String(localized: "Use folder") :
                mode == .clone ? String(localized: "Clone") : String(localized: "Add")
            button?.isEnabled = canCreate && !submitting && folder != nil && (mode != .clone || source != nil)
            if let folder {
                if let source {
                    rows.append(.note(HostFolder.asDirectory(folder.path) + source.name))
                }
                if let parent = folder.parent ?? resolvedDirectory.flatMap({ HostFolder(HostFolder.asDirectory($0))?.parent }) {
                    rows.append(.folder(name: String(localized: "Parent folder"), path: parent, parent: true))
                }
                if let browseError { rows.append(.note(browseError, error: true)) }
                else if !canBrowse { rows.append(.note(String(localized: "Enter a path on the host. This connection cannot list folders."))) }
                else if resolvedDirectory == nil { rows.append(.note(String(localized: "Loading folders…"))) }
                else {
                    let matches = folder.matches(in: entries)
                    if !choosingFolder, mode == .folder, !folder.filter.isEmpty, !matches.contains(where: { $0.name == folder.filter }) {
                        rows.append(.note(String(localized: "Adding this project creates the folder if needed.")))
                    }
                    rows += matches.map { .folder(name: $0.name, path: $0.path, parent: false) }
                }
            } else {
                rows.append(.note(String(localized: "Start with ~/ or enter an absolute path.")))
            }
        }
        if reloadForm { tableView.reloadData() }
        else if rows != previous {
            UIView.performWithoutAnimation { tableView.reloadSections(IndexSet(integer: 2), with: .none) }
        }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 3 }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        section == 1 && cloneID == nil && !clones.isEmpty ? String(localized: "Clones") : nil
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        section == 1 && cloneID == nil ? cloneError : nil
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        if cloneID != nil { return section == 0 ? 1 : 0 }
        return switch section {
        case 0: form.count
        case 1: clones.count
        default: rows.count
        }
    }

    private func configure(_ cell: UITableViewCell, clone: ProjectClone) {
        var content = cell.defaultContentConfiguration()
        content.text = clone.path
        content.textProperties.lineBreakMode = .byTruncatingMiddle
        content.secondaryText = clone.status
        content.secondaryTextProperties.numberOfLines = 1
        content.image = UIImage(systemName: clone.phase == .running ? "arrow.down.circle" : "arrow.clockwise")
        cell.contentConfiguration = content
        cell.backgroundColor = .black
        cell.accessibilityTraits = .button
        cell.accessibilityHint = clone.phase == .running ? String(localized: "Show clone progress") : String(localized: "Retry clone")
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        if cloneID != nil { return destinationCell }
        if indexPath.section == 0 { return form[indexPath.row] }
        if indexPath.section == 1 {
            let cell = tableView.dequeueReusableCell(withIdentifier: "clone") ?? UITableViewCell(style: .subtitle, reuseIdentifier: "clone")
            configure(cell, clone: clones[indexPath.row])
            return cell
        }
        let cell = tableView.dequeueReusableCell(withIdentifier: "folder") ?? UITableViewCell(style: .default, reuseIdentifier: "folder")
        var content = cell.defaultContentConfiguration()
        cell.backgroundColor = .black
        switch rows[indexPath.row] {
        case let .folder(name, _, parent):
            content.text = name
            content.image = UIImage(systemName: parent ? "arrow.turn.left.up" : "folder")
            content.imageProperties.tintColor = .secondaryLabel
            cell.accessoryType = .disclosureIndicator
            cell.selectionStyle = .default
            cell.accessibilityTraits = .button
        case let .note(text, error):
            content.text = text
            content.textProperties.font = .preferredFont(forTextStyle: .footnote)
            content.textProperties.color = error ? .systemRed : .secondaryLabel
            content.textProperties.numberOfLines = 0
            cell.accessoryType = .none
            cell.selectionStyle = .none
            cell.accessibilityTraits = .staticText
        }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        guard !submitting else { return }
        if indexPath.section == 1 {
            tableView.deselectRow(at: indexPath, animated: false)
            let clone = clones[indexPath.row]
            view.endEditing(true)
            if clone.phase == .running { followClone(clone.id, path: clone.path) }
            else { offerRetry(clone) }
            return
        }
        guard indexPath.section == 2, case let .folder(_, target, _) = rows[indexPath.row] else { return }
        path.text = HostFolder.asDirectory(target)
        refresh()
        tableView.scrollToRow(at: IndexPath(row: 0, section: 0), at: .top, animated: false)
    }

    private func setBusy(_ value: Bool) {
        submitting = value
        navigationController?.isModalInPresentation = value
        tableView.isUserInteractionEnabled = !value
        navigationItem.leftBarButtonItem?.isEnabled = !value
        navigationItem.rightBarButtonItem?.accessibilityHint = nil
        if mode == .clone { lookupButton.setTitle(String(localized: "Look up repository"), for: .normal) }
        navigationItem.title = String(localized: "Add project")
        let wasFollowing = cloneID != nil
        cloneID = nil
        refresh(reloadForm: wasFollowing)
    }

    private func providerActions() async -> [UIAction] {
        do {
            let result = try await rpc.call("server.discoverSourceControl")
            let actions = (result["sourceControlProviders"].array ?? []).compactMap { provider -> UIAction? in
                guard let host = SourceControlProvider(provider), host.offered(in: offeredProviders),
                      host.available, provider["auth"]["status"] != "unauthenticated" else { return nil }
                return UIAction(title: host.label) { [weak self] _ in self?.lookup(provider: host.kind) }
            }
            if !actions.isEmpty { return actions }
            return [UIAction(title: String(localized: "No providers available. Enter a Git URL."), attributes: .disabled) { _ in }]
        } catch {
            return [UIAction(title: error.localizedDescription, attributes: .disabled) { _ in }]
        }
    }

    private func lookup(provider: String) {
        guard mode == .clone, !submitting, !query.isEmpty else { return }
        view.endEditing(true)
        setBusy(true)
        navigationItem.leftBarButtonItem?.isEnabled = true
        lookupButton.setTitle(String(localized: "Looking up repository…"), for: .normal)
        submission = Task {
            do {
                let result = try await rpc.call("sourceControl.lookupRepository", [
                    "provider": .string(provider), "repository": .string(query)
                ])
                try Task.checkCancellation()
                setBusy(false)
                chooseCloneURL(result)
            } catch {
                guard !Task.isCancelled else { return }
                setBusy(false)
                reportFailure(error)
            }
        }
    }

    private func chooseCloneURL(_ result: JSON) {
        let alert = UIAlertController(title: result["nameWithOwner"].string,
                                      message: String(localized: "Choose a clone URL."), preferredStyle: .actionSheet)
        for url in CloneSource.urls(result) {
            alert.addAction(UIAlertAction(title: url, style: .default) { [weak self] _ in
                self?.repository.text = url
                self?.refresh()
            })
        }
        guard !alert.actions.isEmpty else {
            return reportFailure(RPCError(String(localized: "The provider returned no usable clone URL.")))
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.popoverPresentationController?.sourceView = lookupCell
        alert.popoverPresentationController?.sourceRect = lookupCell.bounds
        present(alert, animated: true)
    }

    @objc private func submit() {
        if cloneID != nil {
            cloneTask?.cancel()
            dismiss(animated: true)
            return
        }
        guard !submitting, navigationItem.rightBarButtonItem?.isEnabled == true else { return }
        view.endEditing(true)
        if choosingFolder {
            if let folder { finish(folder.path) }
            return
        }
        setBusy(true)
        submission = Task {
            do {
                switch mode {
                case .folder:
                    guard let folder else { return setBusy(false) }
                    if folder.path.hasPrefix("~/"), !projects.isEmpty {
                        await browseTask?.value
                        try Task.checkCancellation()
                    }
                    let resolved = resolvedDirectory.map { HostFolder.asDirectory($0) + folder.filter } ?? folder.path
                    if let key = HostFolder(resolved)?.comparablePath,
                       let project = projects.first(where: { HostFolder($0.workspaceRoot)?.comparablePath == key }) {
                        finish(project.id)
                    } else {
                        let id = try await ChatCommands(rpc: rpc).createProject(path: resolved)
                        finish(id)
                    }
                case .new:
                    let reply = try await rpc.call("projects.createNew", ["name": .string(projectName)])
                    guard let id = reply["projectId"].string else { throw CocoaError(.coderReadCorrupt) }
                    if let warning = reply["commitError"].string {
                        let alert = UIAlertController(title: String(localized: "Created without a first commit"), message: warning, preferredStyle: .alert)
                        alert.addAction(UIAlertAction(title: String(localized: "Continue"), style: .default) { _ in self.finish(id) })
                        present(alert, animated: true)
                    } else { finish(id) }
                case .clone:
                    guard let folder, let source else { return setBusy(false) }
                    try await clone(source, into: folder)
                }
            } catch {
                guard !Task.isCancelled else { return }
                setBusy(false)
                reportFailure(error)
            }
        }
    }

    private func clone(_ source: CloneSource, into folder: HostFolder) async throws {
        let reply = try await rpc.call("projectClone.start", [
            "projectId": .string(UUID().uuidString), "createdAt": .string(Date().ISO8601Format()),
            "title": .string(source.name), "remoteUrl": .string(source.remote),
            "destinationPath": .string(HostFolder.asDirectory(folder.path) + source.name)
        ])
        guard let id = reply["projectId"].string else { throw CocoaError(.coderReadCorrupt) }
        try Task.checkCancellation()
        followClone(id, path: reply["cwd"].string ?? source.name)
    }

    private func followClone(_ id: String, path: String) {
        setBusy(true)
        cloneID = id
        destination.text = String(localized: "Cloning…") + "\n" + path
        destination.numberOfLines = 0
        destination.font = .preferredFont(forTextStyle: .body)
        destination.adjustsFontForContentSizeCategory = true
        tableView.reloadData()
        navigationItem.title = String(localized: "Cloning…")
        navigationItem.leftBarButtonItem?.isEnabled = true
        navigationItem.rightBarButtonItem?.title = String(localized: "Hide")
        navigationItem.rightBarButtonItem?.isEnabled = true
        navigationItem.rightBarButtonItem?.accessibilityHint = String(localized: "Continue cloning on the host.")
        // The start or retry reply can arrive before or after its snapshot.
        observeClones()
    }

    private func observeClones() {
        cloneTask?.cancel()
        cloneTask = Task { [weak self, rpc] in
            do {
                for try await snapshot in try await rpc.stream("subscribeProjectClones", [:]) {
                    guard !Task.isCancelled else { return }
                    self?.receiveClones((snapshot.array ?? []).compactMap(ProjectClone.init))
                }
                throw URLError(.networkConnectionLost)
            } catch {
                guard let self, !Task.isCancelled else { return }
                clones = []
                cloneError = error.localizedDescription
                if cloneID != nil {
                    setBusy(false)
                    reportFailure(error)
                } else { tableView.reloadSections(IndexSet(integer: 1), with: .none) }
            }
        }
    }

    private func receiveClones(_ snapshot: [ProjectClone]) {
        let pending = snapshot.filter { $0.phase != .done }
        if pending != clones || cloneError != nil {
            let sameRows = cloneError == nil && pending.map(\.id) == clones.map(\.id)
            cloneError = nil
            clones = pending
            if cloneID == nil {
                if sameRows {
                    for index in tableView.indexPathsForVisibleRows ?? [] where index.section == 1 {
                        if let cell = tableView.cellForRow(at: index) { configure(cell, clone: clones[index.row]) }
                    }
                } else {
                    UIView.performWithoutAnimation { tableView.reloadSections(IndexSet(integer: 1), with: .none) }
                }
            }
        }
        guard let id = cloneID else { return }
        guard let clone = snapshot.first(where: { $0.id == id }) else {
            setBusy(false)
            return reportFailure(RPCError(String(localized: "The host no longer has progress for this clone. Check the project folder.")))
        }
        switch clone.phase {
        case .done:
            cloneTask?.cancel()
            finish(id)
        case .cancelled: setBusy(false)
        case .failed:
            setBusy(false)
            reportFailure(RPCError(clone.status))
        case .running: destination.text = clone.status + "\n" + clone.path
        }
    }

    private func offerRetry(_ clone: ProjectClone) {
        let warning = String(localized: "Retrying clears the unfinished checkout at \(clone.path).")
        let alert = UIAlertController(title: String(localized: "Retry clone?"), message: clone.status + "\n\n" + warning, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Retry"), style: .destructive) { [weak self] _ in
            self?.retryClone(clone)
        })
        present(alert, animated: true)
    }

    private func retryClone(_ clone: ProjectClone) {
        setBusy(true)
        submission = Task {
            do {
                let result = try await rpc.call("projectClone.retry", ["projectId": .string(clone.id)])
                try Task.checkCancellation()
                if result["applied"].bool == true { followClone(clone.id, path: clone.path) }
                else { setBusy(false) }
            } catch {
                guard !Task.isCancelled else { return }
                setBusy(false)
                reportFailure(error)
            }
        }
    }

    private func cancel() {
        guard let id = cloneID else {
            submission?.cancel()
            return dismiss(animated: true)
        }
        let alert = UIAlertController(title: String(localized: "Cancel clone?"),
                                      message: String(localized: "This removes the unfinished checkout on the host."), preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Keep cloning"), style: .cancel))
        alert.addAction(UIAlertAction(title: String(localized: "Cancel clone"), style: .destructive) { [weak self] _ in
            self?.cancelClone(id)
        })
        present(alert, animated: true)
    }

    private func cancelClone(_ id: String) {
        guard cloneID == id else { return }
        navigationItem.leftBarButtonItem?.isEnabled = false
        Task {
            do {
                _ = try await rpc.call("projectClone.cancel", ["projectId": .string(id)])
            } catch {
                guard cloneID == id else { return }
                navigationItem.leftBarButtonItem?.isEnabled = true
                reportFailure(error)
            }
        }
    }

    private func finish(_ value: String) {
        navigationController?.presentingViewController?.dismiss(animated: true) { [onComplete] in onComplete(value) }
    }
}

final class ProjectField: UITextField {
    init() {
        super.init(frame: .zero)
        font = .preferredFont(forTextStyle: .body)
        adjustsFontForContentSizeCategory = true
        autocapitalizationType = .none
        autocorrectionType = .no
        spellCheckingType = .no
        smartQuotesType = .no
        smartDashesType = .no
        smartInsertDeleteType = .no
        clearButtonMode = .whileEditing
        returnKeyType = .done
    }

    required init?(coder: NSCoder) { fatalError() }
}

final class ProjectFormCell: UITableViewCell {
    init(_ control: UIView) {
        super.init(style: .default, reuseIdentifier: nil)
        selectionStyle = .none
        backgroundColor = .black
        control.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(control)
        let margins = contentView.layoutMarginsGuide
        NSLayoutConstraint.activate([
            control.leadingAnchor.constraint(equalTo: margins.leadingAnchor),
            control.trailingAnchor.constraint(equalTo: margins.trailingAnchor),
            control.topAnchor.constraint(equalTo: margins.topAnchor),
            control.bottomAnchor.constraint(equalTo: margins.bottomAnchor),
            contentView.heightAnchor.constraint(greaterThanOrEqualToConstant: 48)
        ])
    }

    required init?(coder: NSCoder) { fatalError() }
}
