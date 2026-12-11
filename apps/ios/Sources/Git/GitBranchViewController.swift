import UIKit

final class GitBranchViewController: UITableViewController, UISearchResultsUpdating {
    private let rpc: RPCClient
    private let cwd: String
    private let destination: String
    private let projectRoot: String?
    private let currentBranch: String?
    private let isRepo: Bool
    private let select: (GitBranchChoice) -> Void
    private var atRepositoryRoot = false
    private var refs: [JSON] = []
    private var nextCursor: Int?
    private var query = ""
    private var task: Task<Void, Never>?

    init(
        rpc: RPCClient, cwd: String, destination: String, projectRoot: String?, currentBranch: String?, isRepo: Bool,
        select: @escaping (GitBranchChoice) -> Void
    ) {
        self.isRepo = isRepo
        self.projectRoot = projectRoot
        self.currentBranch = currentBranch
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
        if #available(iOS 26, *) { navigationItem.subtitle = destination }
        else { navigationItem.prompt = destination }
        navigationItem.leftBarButtonItem = UIBarButtonItem(
            systemItem: .cancel,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            })
        let create = UIAction(title: String(localized: "New branch"), image: UIImage(systemName: "arrow.triangle.branch")) {
            [weak self] _ in
            self?.confirm(nil)
        }
        if let projectRoot {
            title = String(localized: "Branches and worktrees")
            var options: [UIMenuElement] = isRepo ? [create] : []
            options.append(
                UIAction(title: String(localized: "New worktree"), image: UIImage(systemName: "folder.badge.plus")) {
                    [weak self] _ in
                    self?.newWorktree()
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
        tableView.backgroundColor = .black
        guard isRepo else {
            var config = UIContentUnavailableConfiguration.empty()
            config.text = String(localized: "This folder tracks separate repositories.")
            config.button.title = String(localized: "New worktree")
            config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.newWorktree() }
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
        cell.backgroundColor = .black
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
        let alert = UIAlertController(
            title: String(localized: "Move this thread?"),
            message: destination + "\n" + String(localized: "Future messages will use \(path). Uncommitted files stay in their current folder."),
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(
            UIAlertAction(title: String(localized: "Move"), style: .default) { [weak self] _ in self?.finish(choice) })
        present(alert, animated: true)
    }

    private func newWorktree() {
        let alert = UIAlertController(
            title: String(localized: "New worktree"),
            message: destination + "\n" + String(localized: "Move this thread to the new worktree. Uncommitted files stay here."),
            preferredStyle: .alert)
        alert.addTextField { [currentBranch] field in
            field.placeholder = String(localized: "Base branch")
            field.accessibilityLabel = field.placeholder
            field.text = currentBranch ?? "HEAD"
        }
        alert.addTextField { field in
            field.placeholder = String(localized: "New branch name")
            field.accessibilityLabel = field.placeholder
        }
        for field in alert.textFields ?? [] {
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.smartDashesType = .no
            field.smartQuotesType = .no
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let create = UIAlertAction(title: String(localized: "Create and move"), style: .default) {
            [weak self, weak alert] _ in
            guard let fields = alert?.textFields,
                let base = fields[0].text?.trimmingCharacters(in: .whitespacesAndNewlines), !base.isEmpty,
                let branch = fields[1].text?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty
            else { return }
            self?.finish(.worktree(base: base, branch: branch))
        }
        create.isEnabled = false
        for field in alert.textFields ?? [] {
            field.addAction(
                UIAction { [weak alert] _ in
                    create.isEnabled =
                        alert?.textFields?.allSatisfy {
                            !($0.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        } == true
                }, for: .editingChanged)
        }
        alert.addAction(create)
        present(alert, animated: true)
    }

    private func confirm(_ branch: String?) {
        let title =
            branch.map { String(localized: "Switch to \($0)?") } ?? String(localized: "Create and switch to a new branch?")
        let alert = UIAlertController(title: title, message: destination + "\n" + cwd, preferredStyle: .alert)
        if branch == nil {
            alert.addTextField { [query] field in
                field.text = query
                field.placeholder = String(localized: "Branch name")
                field.autocapitalizationType = .none
                field.autocorrectionType = .no
            }
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        alert.addAction(
            UIAlertAction(title: String(localized: "Switch"), style: .default) { [weak self, weak alert] _ in
                guard let self,
                    let name = branch ?? alert?.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !name.isEmpty
                else { return }
                finish(branch == nil ? .create(name) : .checkout(name))
            })
        present(alert, animated: true)
    }
}
