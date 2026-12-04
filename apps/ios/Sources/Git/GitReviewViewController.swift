import UIKit

/// Request paths and counts first. Fetch the patch only for the file the user opens.
final class GitReviewViewController: UITableViewController, UISearchResultsUpdating {
    enum Page: Sendable {
        case workingTree, branch, commits
        case commit(String)
    }

    private enum Row: Sendable {
        case file(GitReviewFile)
        case commit(String, String)
        case partial(String)

        func matches(_ query: String) -> Bool {
            switch self {
            case .file(let file):
                file.path.localizedStandardContains(query) || file.previousPath?.localizedStandardContains(query) == true
            case .commit(let sha, let subject):
                sha.localizedStandardContains(query) || subject.localizedStandardContains(query)
            case .partial: true
            }
        }
    }

    private let rpc: RPCClient
    private let cwd: String
    private let page: Page
    private let quote: ((String) -> Void)?
    var workspace: WorkspaceFiles?
    private var allRows: [Row] = []
    private var rows: [Row] = []
    private var task: Task<Void, Never>?

    init(rpc: RPCClient, cwd: String, page: Page, title: String, quote: ((String) -> Void)?) {
        self.rpc = rpc
        self.cwd = cwd
        self.page = page
        self.quote = quote
        super.init(style: .plain)
        self.title = title
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit { task?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        tableView.backgroundColor = .black
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "entry")
        tableView.keyboardDismissMode = .interactive
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(refresh), for: .valueChanged)
        refresh()
    }

    @objc private func refresh() {
        task?.cancel()
        if rows.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        task = Task { [weak self, rpc, cwd, page] in
            do {
                let entries = try await Self.entries(rpc: rpc, cwd: cwd, page: page)
                guard let self, !Task.isCancelled else { return }
                refreshControl?.endRefreshing()
                allRows = entries
                if entries.count > 1, navigationItem.searchController == nil {
                    let search = UISearchController()
                    search.obscuresBackgroundDuringPresentation = false
                    search.searchResultsUpdater = self
                    navigationItem.searchController = search
                }
                filter()
            } catch {
                guard let self, !Task.isCancelled else { return }
                refreshControl?.endRefreshing()
                allRows = []
                rows = []
                navigationItem.searchController = nil
                tableView.reloadData()
                var config = UIContentUnavailableConfiguration.empty()
                config.text = String(localized: "Could not load changes")
                config.secondaryText = error.localizedDescription
                config.button.title = String(localized: "Try again")
                config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.refresh() }
                contentUnavailableConfiguration = config
            }
        }
    }

    func updateSearchResults(for searchController: UISearchController) { filter() }

    private func filter() {
        let query = navigationItem.searchController?.searchBar.text ?? ""
        rows = query.isEmpty ? allRows : allRows.filter { $0.matches(query) }
        tableView.reloadData()
        var empty = UIContentUnavailableConfiguration.empty()
        empty.text = query.isEmpty ? String(localized: "No changes to show") : String(localized: "No matches")
        contentUnavailableConfiguration = rows.isEmpty ? empty : nil
    }

    private nonisolated static func entries(rpc: RPCClient, cwd: String, page: Page) async throws -> [Row] {
        var input: JSON = ["cwd": .string(cwd)]
        let kind: String
        switch page {
        case .commits:
            let result = try await rpc.call("review.getBranchCommits", input)
            return (result["commits"].array ?? []).compactMap {
                guard let sha = $0["sha"].string else { return nil }
                return .commit(sha, $0["subject"].string ?? sha)
            }
        case .commit(let sha):
            kind = "commit"
            input["commitSha"] = .string(sha)
        case .workingTree: kind = "working-tree"
        case .branch: kind = "branch-range"
        }
        if kind != "commit" { input["sourceKind"] = .string(kind) }
        input["metadataOnly"] = true
        let result = try await rpc.call("review.getDiffPreview", input)
        guard let source = result["sources"].array?.first(where: { $0["kind"].string == kind }) else { return [] }
        guard let files = source["files"].array else {
            return source["diff"].string.map { [.partial($0)] } ?? []
        }
        return files.compactMap { GitReviewFile(file: $0, source: source, cwd: cwd).map(Row.file) }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "entry", for: indexPath)
        cell.backgroundColor = .black
        cell.accessoryType = .disclosureIndicator
        var config = UIListContentConfiguration.subtitleCell()
        config.textProperties.numberOfLines = 1
        config.textProperties.lineBreakMode = .byTruncatingMiddle
        config.secondaryTextProperties.color = .secondaryLabel
        switch rows[indexPath.row] {
        case .file(let file):
            config.text = file.path
            let previous = file.previousPath.map { "\($0)  →  " } ?? ""
            config.secondaryText = previous + "+\(file.additions)  −\(file.deletions)"
        case .commit(let sha, let subject):
            config.text = subject
            config.secondaryText = String(sha.prefix(8))
        case .partial:
            config.text = String(localized: "View available changes")
            config.secondaryText = String(localized: "The server returned a partial diff.")
        }
        cell.contentConfiguration = config
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let diff: GitDiffViewController
        switch rows[indexPath.row] {
        case .commit(let sha, let subject):
            let page = GitReviewViewController(rpc: rpc, cwd: cwd, page: .commit(sha), title: subject, quote: quote)
            page.workspace = workspace
            navigationController?.pushViewController(page, animated: true)
            return
        case .partial(let text):
            diff = GitDiffViewController(title: title ?? "", diff: text)
        case .file(let file):
            diff = GitDiffViewController(title: (file.path as NSString).lastPathComponent) { [rpc] ignoreWhitespace in
                var request = file.request
                request["ignoreWhitespace"] = .bool(ignoreWhitespace)
                let result = try await rpc.call("review.getDiffPreview", request)
                return (result["sources"].array ?? []).flatMap { source in
                    var text = source["diff"].string ?? ""
                    if source["truncated"].bool == true { text += "\n[truncated]" }
                    return GitPatch.parse(text, fallback: file.path)
                }
            }
        }
        diff.onQuote = quote
        diff.workspace = workspace
        navigationController?.pushViewController(diff, animated: true)
    }
}
