import UIKit

final class GitBranchViewController: UITableViewController, UISearchResultsUpdating {
    private let rpc: RPCClient
    private let cwd: String
    private let destination: String
    private let projectRoot: String?
    private let currentBranch: String?
    private let startingPoint: JSON?
    private let isRepo: Bool
    private let select: (GitBranchChoice) -> Void
    private var atRepositoryRoot = false
    private var refs: [JSON] = []
    private var nextCursor: Int?
    private var query = ""
    private var task: Task<Void, Never>?

    init(
        rpc: RPCClient, cwd: String, destination: String, projectRoot: String?, currentBranch: String?,
        startingPoint: JSON?, isRepo: Bool,
        select: @escaping (GitBranchChoice) -> Void
    ) {
        self.isRepo = isRepo
        self.projectRoot = projectRoot
        self.currentBranch = currentBranch
        self.startingPoint = startingPoint
        self.rpc = rpc
        self.cwd = cwd
        self.destination = destination
        self.select = select
        super.init(style: .plain)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Branches")
        navigationItem.setCheckoutSubtitle(destination)
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .cancel,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        let create = UIAction(title: String(localized: "New branch"), image: UIImage(systemName: "arrow.triangle.branch")) {
            [weak self] _ in
            self?.create(worktree: false)
        }
        if let projectRoot {
            title = String(localized: "Branches and worktrees")
            var options: [UIMenuElement] = isRepo ? [create] : []
            options.append(
                UIAction(title: String(localized: "New worktree"), image: UIImage(systemName: "folder.badge.plus")) {
                    [weak self] _ in
                    self?.create(worktree: true)
                })
            if cwd != projectRoot {
                options.append(
                    UIAction(title: String(localized: "Return to project folder"), image: UIImage(systemName: "folder")) {
                        [weak self] _ in
                        self?.confirmMove(.projectRoot, path: projectRoot)
                    })
            }
            navigationItem.rightBarButtonItem = UIBarButtonItem(
                image: UIImage(systemName: "plus"), menu: UIMenu(children: options))
            navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "Branch and worktree actions")
        } else {
            navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .add, primaryAction: create)
        }
        tableView.backgroundColor = .appBackground
        guard isRepo else {
            var config = UIContentUnavailableConfiguration.empty()
            config.text = String(localized: "This folder tracks separate repositories.")
            config.button.title = String(localized: "New worktree")
            config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.create(worktree: true) }
            contentUnavailableConfiguration = config
            return
        }
        let search = UISearchController()
        search.obscuresBackgroundDuringPresentation = false
        search.searchResultsUpdater = self
        search.searchBar.autocapitalizationType = .none
        search.searchBar.autocorrectionType = .no
        navigationItem.searchController = search
        navigationItem.hidesSearchBarWhenScrolling = false
        tableView.keyboardDismissMode = .interactive
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "ref")
        load()
    }

    func updateSearchResults(for searchController: UISearchController) {
        let text = searchController.searchBar.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard text != query else { return }
        query = text
        load(debounce: true)
    }

    private func load(cursor: Int = 0, debounce: Bool = false) {
        task?.cancel()
        if cursor == 0 {
            refs = []
            nextCursor = nil
            tableView.reloadData()
            contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading()
        }
        task = Task { [weak self, rpc, cwd, query] in
            do {
                if debounce { try await Task.sleep(for: .milliseconds(180)) }
                var input: JSON = ["cwd": .string(cwd), "cursor": .number(Double(cursor)), "limit": 100]
                if !query.isEmpty { input["query"] = .string(query) }
                let result = try await rpc.call("vcs.listRefs", input)
                guard let self, !Task.isCancelled else { return }
                atRepositoryRoot = result["isAtRepositoryRoot"].bool == true
                refs += result["refs"].array ?? []
                nextCursor = result["nextCursor"].int
                tableView.reloadData()
                var empty = UIContentUnavailableConfiguration.search()
                empty.text = String(localized: "No branches found")
                contentUnavailableConfiguration = refs.isEmpty ? empty : nil
            } catch {
                guard let self, !Task.isCancelled else { return }
                refs = []
                nextCursor = nil
                tableView.reloadData()
                var config = UIContentUnavailableConfiguration.empty()
                config.text = error.localizedDescription
                config.button.title = String(localized: "Try again")
                config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
                contentUnavailableConfiguration = config
            }
        }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        refs.count + (nextCursor == nil ? 0 : 1)
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "ref", for: indexPath)
        cell.backgroundColor = .appBackground
        cell.accessoryType = .none
        cell.selectionStyle = .default
        var config = UIListContentConfiguration.subtitleCell()
        if indexPath.row < refs.count {
            let ref = refs[indexPath.row]
            config.text = ref["name"].string
            config.secondaryText = ref["worktreePath"].string
            config.secondaryTextProperties.color = .secondaryLabel
            if ref["current"].bool == true {
                cell.accessoryType = .checkmark
            } else if ref["worktreePath"].string != nil {
                if choice(ref) == nil {
                    config.textProperties.color = .tertiaryLabel
                    config.secondaryText = String(localized: "In use in another worktree")
                    cell.selectionStyle = .none
                } else {
                    config.image = UIImage(systemName: "folder")
                }
            }
        } else {
            config.text = String(localized: "More branches")
        }
        cell.contentConfiguration = config
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        if indexPath.row == refs.count, let nextCursor {
            load(cursor: nextCursor)
            return
        }
        switch choice(refs[indexPath.row]) {
        case .checkout(let name): confirm(name)
        case .move(let branch, let path): confirmMove(.move(branch: branch, path: path), path: path)
        default: break
        }
    }

    private func choice(_ ref: JSON) -> GitBranchChoice? {
        GitBranchChoice.existing(ref, cwd: cwd, allowMove: projectRoot != nil && atRepositoryRoot)
    }

    private func finish(_ choice: GitBranchChoice) {
        navigationController?.presentingViewController?.dismiss(animated: true) { [select] in select(choice) }
    }

    private func confirmMove(_ choice: GitBranchChoice, path: String) {
        let message = String(localized: "Future messages will use \(visibleApprovalText(path)). Uncommitted files stay in their current folder.")
        let alert = paneConfirmation(title: [String(localized: "Move this thread?"), destination, message].joined(separator: "\n"))
        alert.addAction(UIAlertAction(title: String(localized: "Move"), style: .default) { [weak self] _ in self?.finish(choice) })
        present(alert, animated: true)
    }

    private var checkout: String {
        let name = currentBranch.map(visibleApprovalText) ?? String(localized: "Detached HEAD")
        if let revision = startingPoint?["head"].string { return name + " · " + revision.prefix(8) }
        if startingPoint != nil { return name }
        return name + "\n" + String(localized: "This host cannot check for a branch or commit change after confirmation.")
    }

    private func confirm(_ branch: String) {
        let prompt = String(localized: "Switch to \(visibleApprovalText(branch))?")
        let alert = paneConfirmation(title: [prompt, destination, checkout, visibleApprovalText(cwd)].joined(separator: "\n"))
        alert.addAction(UIAlertAction(title: String(localized: "Switch"), style: .default) { [weak self] _ in
            self?.finish(.checkout(branch))
        })
        present(alert, animated: true)
    }

    private func create(worktree: Bool) {
        let path = visibleApprovalText(worktree ? projectRoot ?? cwd : cwd)
        let location = [destination, worktree ? nil : checkout, path].compactMap { $0 }.joined(separator: "\n")
        let form = BranchForm(base: worktree ? currentBranch ?? "HEAD" : nil, name: worktree ? "" : query,
                              location: location) {
            [weak self] choice in self?.finish(choice)
        }
        navigationItem.searchController?.searchBar.resignFirstResponder()
        navigationController?.pushViewController(form, animated: true)
    }
}

// Keep text input in the branch sheet. Alerts with text fields cannot be anchored to a Duo pane.
private final class BranchForm: UITableViewController {
    private let branch = ProjectField()
    private let base: ProjectField?
    private let location: String
    private let create: (GitBranchChoice) -> Void

    init(base: String?, name: String, location: String, create: @escaping (GitBranchChoice) -> Void) {
        self.base = base.map { _ in ProjectField() }
        self.location = location
        self.create = create
        super.init(style: .insetGrouped)
        self.base?.text = base
        branch.text = name
        title = base == nil ? String(localized: "New branch") : String(localized: "New worktree")
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .interactive
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.navigationController?.popViewController(animated: true)
        })
        let action = base == nil ? String(localized: "Switch") : String(localized: "Create and move")
        navigationItem.rightBarButtonItem = UIBarButtonItem(title: action, primaryAction: UIAction { [weak self] _ in
            guard let self, let choice else { return }
            create(choice)
        })
        base?.accessibilityLabel = String(localized: "Base branch")
        base?.returnKeyType = .next
        base?.addAction(UIAction { [weak self] _ in self?.branch.becomeFirstResponder() }, for: .editingDidEndOnExit)
        branch.accessibilityLabel = String(localized: "New branch name")
        for field in [base, branch].compactMap({ $0 }) {
            field.addAction(UIAction { [weak self] _ in self?.updateAction() }, for: .editingChanged)
        }
        updateAction()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        branch.becomeFirstResponder()
    }

    private var choice: GitBranchChoice? {
        guard let name = branch.text?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
        guard let base else { return .create(name) }
        guard let start = base.text?.trimmingCharacters(in: .whitespacesAndNewlines), !start.isEmpty else { return nil }
        return .worktree(base: start, branch: name)
    }

    private func updateAction() { navigationItem.rightBarButtonItem?.isEnabled = choice != nil }

    override func numberOfSections(in tableView: UITableView) -> Int { base == nil ? 1 : 2 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { 1 }

    private func field(_ section: Int) -> ProjectField { section == 0 ? base ?? branch : branch }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        field(section).accessibilityLabel
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        guard field(section) === branch else { return nil }
        let detail = base == nil ? String(localized: "Create and switch to a new branch?")
            : String(localized: "Move this thread to the new worktree. Uncommitted files stay here.")
        return location + "\n\n" + detail
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = ProjectFormCell(field(indexPath.section))
        cell.backgroundColor = .secondarySystemGroupedBackground
        return cell
    }
}
