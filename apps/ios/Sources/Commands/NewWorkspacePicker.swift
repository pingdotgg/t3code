import UIKit

final class NewWorkspacePicker: UITableViewController, UISearchBarDelegate {
    private let rpc: RPCClient
    private let project: Project
    private let selection: JSON
    private let pinCurrentBranch: Bool
    private let onSelect: (JSON) -> Void
    private let search = UISearchBar()
    private var request: Task<Void, Never>?
    private var currentBranch: String?
    private var hasRemote = false
    private var checkouts: [JSON] = []
    private var branches: [JSON] = []
    private var cursor: Int?
    private var error: String?
    private var loading = false

    init(rpc: RPCClient, project: Project, selection: JSON = ["type": "root"], pinCurrentBranch: Bool = false,
         onSelect: @escaping (JSON) -> Void) {
        self.rpc = rpc
        self.project = project
        self.selection = selection
        self.pinCurrentBranch = pinCurrentBranch
        self.onSelect = onSelect
        super.init(style: .insetGrouped)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit { request?.cancel() }

    static func title(for workspace: JSON) -> String {
        switch workspace["type"].string {
        case "pull_request": return workspace["branch"].string ?? String(localized: "Pull request")
        case "existing_worktree": return workspace["branch"].string ?? String(localized: "Existing worktree")
        case "worktree":
            let base = workspace["baseRef"].string ?? "HEAD"
            return workspace["branch"].string ?? String(localized: "New from \(base)")
        default: return workspace["expectedBranch"].string ?? String(localized: "Current checkout")
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        title = String(localized: "Workspace")
        navigationItem.leftBarButtonItem = UIBarButtonItem(systemItem: .cancel, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
        search.delegate = self
        search.placeholder = String(localized: "Find a branch")
        search.searchBarStyle = .minimal
        search.autocapitalizationType = .none
        search.autocorrectionType = .no
        search.sizeToFit()
        tableView.tableHeaderView = search
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        load()
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        load(debounce: true)
    }

    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
        searchBar.resignFirstResponder()
    }

    private func load(more: Bool = false, debounce: Bool = false) {
        request?.cancel()
        let query = search.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        var input: JSON = ["cwd": .string(project.workspaceRoot), "includeMatchingRemoteRefs": true]
        if !query.isEmpty { input["query"] = .string(query) }
        if more, let cursor {
            input["cursor"] = .number(Double(cursor))
        } else {
            cursor = nil
            branches.removeAll()
            checkouts.removeAll()
        }
        loading = true
        error = nil
        tableView.reloadData()
        request = Task { [weak self, rpc] in
            do {
                if debounce { try await Task.sleep(for: .milliseconds(180)) }
                let page = try await rpc.call("vcs.listRefs", input)
                guard let self, !Task.isCancelled else { return }
                hasRemote = page["hasPrimaryRemote"].bool == true
                for ref in page["refs"].array ?? [] where ref["name"].string != nil {
                    branches.append(ref)
                    if ref["current"].bool == true {
                        currentBranch = ref["name"].string
                    } else if page["isAtRepositoryRoot"].bool == true, let path = ref["worktreePath"].string,
                              path != project.workspaceRoot {
                        checkouts.append(ref)
                    }
                }
                cursor = page["nextCursor"].int
            } catch {
                guard !Task.isCancelled else { return }
                self?.error = error.localizedDescription
            }
            self?.loading = false
            self?.tableView.reloadData()
        }
    }

    override func numberOfSections(in tableView: UITableView) -> Int { 3 }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        switch section {
        case 0: return 1 + checkouts.count
        case 1: return branches.count
        default: return error != nil || loading || cursor != nil || branches.isEmpty ? 1 : 0
        }
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        if section == 1 && !branches.isEmpty { return String(localized: "Start a new worktree from") }
        return nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        var content = UIListContentConfiguration.subtitleCell()
        cell.accessoryType = .none
        cell.selectionStyle = .default
        cell.accessibilityTraits = .button
        switch indexPath.section {
        case 0 where indexPath.row == 0:
            content.text = String(localized: "Current checkout")
            content.secondaryText = currentBranch ?? project.workspaceRoot
            content.image = UIImage(systemName: "folder")
            if selection["type"] == "root",
               selection["expectedBranch"].string.map({ currentBranch?.utf8.elementsEqual($0.utf8) == true }) ?? true {
                cell.accessoryType = .checkmark
            }
        case 0:
            let ref = checkouts[indexPath.row - 1]
            content.text = ref["name"].string
            content.secondaryText = ref["worktreePath"].string
            content.secondaryTextProperties.numberOfLines = 1
            content.secondaryTextProperties.lineBreakMode = .byTruncatingMiddle
            content.image = UIImage(systemName: "folder")
            if selection["worktreePath"] == ref["worktreePath"] { cell.accessoryType = .checkmark }
        case 1:
            let ref = branches[indexPath.row]
            content.text = ref["name"].string
            content.image = UIImage(systemName: ref["isRemote"].bool == true ? "cloud" : "arrow.triangle.branch")
            if selection["baseRef"] == ref["name"] { cell.accessoryType = .checkmark }
        default:
            if let error {
                content.text = String(localized: "Try again")
                content.secondaryText = error
                content.secondaryTextProperties.numberOfLines = 0
            } else if !loading, cursor != nil {
                content.text = String(localized: "More branches")
            } else {
                content.text = loading ? String(localized: "Loading branches…") : String(localized: "No branches found")
                content.textProperties.color = .secondaryLabel
                cell.selectionStyle = .none
                cell.accessibilityTraits = .staticText
            }
        }
        if cell.accessoryType == .checkmark { cell.accessibilityTraits.insert(.selected) }
        cell.contentConfiguration = content
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch indexPath.section {
        case 0 where indexPath.row == 0:
            var checkout: JSON = ["type": "root"]
            if pinCurrentBranch, let currentBranch { checkout["expectedBranch"] = .string(currentBranch) }
            choose(checkout)
        case 0:
            let ref = checkouts[indexPath.row - 1]
            choose(["type": "existing_worktree", "worktreePath": ref["worktreePath"], "branch": ref["name"]])
        case 1:
            nameBranch(from: branches[indexPath.row])
        default:
            if !loading, error != nil || cursor != nil { load(more: cursor != nil) }
        }
    }

    private func nameBranch(from ref: JSON) {
        guard let base = ref["name"].string else { return }
        let alert = UIAlertController(title: String(localized: "New worktree from \(base)"), message: nil, preferredStyle: .alert)
        let previous = selection["baseRef"] == ref["name"] ? selection["branch"].string : nil
        alert.addTextField { field in
            field.placeholder = String(localized: "Automatic branch name")
            field.accessibilityLabel = String(localized: "New branch name")
            field.autocapitalizationType = .none
            field.autocorrectionType = .no
            field.smartDashesType = .no
            field.smartQuotesType = .no
            field.text = previous
        }
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        let field = alert.textFields?.first
        func action(_ title: String, fetch: Bool) -> UIAlertAction {
            UIAlertAction(title: title, style: .default) { [weak self] _ in
                var workspace: JSON = ["type": "worktree", "baseRef": .string(base), "startFromOrigin": .bool(fetch)]
                if let name = field?.text?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
                    workspace["branch"] = .string(name)
                }
                self?.choose(workspace)
            }
        }
        let chooseBase = hasRemote && ref["isRemote"].bool != true
        let use = action(chooseBase ? String(localized: "Use local branch") : String(localized: "Use worktree"),
                         fetch: ref["isRemote"].bool == true)
        alert.addAction(use)
        alert.preferredAction = use
        if chooseBase {
            let remote = action(String(localized: "Fetch latest from remote"), fetch: true)
            alert.addAction(remote)
            if selection["baseRef"] == ref["name"], selection["startFromOrigin"].bool == true {
                alert.preferredAction = remote
            }
        }
        present(alert, animated: true)
    }

    private func choose(_ workspace: JSON) {
        onSelect(workspace)
        navigationController?.presentingViewController?.dismiss(animated: true)
    }
}
