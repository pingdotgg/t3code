import UIKit

struct ReviewChangesPage {
    struct File {
        let path: String
        let additions: Int
        let deletions: Int
        let patch: GitPatch?
    }

    let files: [File]
    let cursor: String?
    let truncated: Bool
    let canLoadOmitted: Bool

    static func load(environmentID: String, payload: JSON) async throws -> Self {
        let data = try await EnvironmentAuth.shared.data(
            for: environmentID, path: "/api/pull-requests/diff", method: "POST",
            body: JSONEncoder().encode(payload)
        )
        try Task.checkCancellation()
        let result = try JSON(data: data)
        let patches = GitPatch.parse(result["patch"].string ?? "").map {
            File(path: $0.path, additions: $0.additions, deletions: $0.deletions, patch: $0)
        }
        let omitted = (result["omittedFileStats"].array ?? []).compactMap { entry -> File? in
            guard let path = entry["path"].string else { return nil }
            return File(path: path, additions: entry["additions"].int ?? 0,
                        deletions: entry["deletions"].int ?? 0, patch: nil)
        }
        return Self(files: patches + omitted, cursor: result["nextCursor"].string,
                    truncated: result["truncated"].bool == true, canLoadOmitted: result["withheldFilesReadable"].bool == true)
    }
}

final class ReviewChangesViewController: UITableViewController, UISearchResultsUpdating {
    var onQuote: ((String) -> Void)?
    var onComment: ((UIViewController, GitPatch, Int) -> Void)?
    var comments: ReviewDiffComments?
    var onReview: (() -> Void)?
    private let environmentID: String
    private let rpc: RPCClient
    private let item: ReviewItem
    private let reference: JSON
    private var files: [ReviewChangesPage.File] = []
    private var visible: [ReviewChangesPage.File] = []
    private var viewed: ReviewViewedFiles?
    private var viewedTask: Task<Void, Never>?
    private var saving: Set<String> = []
    private var hideViewed = false
    private var updateDiffMark: (() -> Void)?
    private let filter = UIBarButtonItem()
    private let search = UISearchController(searchResultsController: nil)
    private var task: Task<Void, Never>?
    private var cursor: String?
    private var canLoadOmitted = false
    private var truncated = false
    private let more = UIButton(type: .system)

    init(environmentID: String, rpc: RPCClient, item: ReviewItem, commit: String?, access: ReviewAccess) {
        self.environmentID = environmentID
        self.rpc = rpc
        self.item = item
        viewed = ReviewViewedFiles(access: access, commit: commit)
        var reference = item.reference
        if let commit { reference["commit"] = .string(commit) }
        self.reference = reference
        super.init(style: .plain)
        title = commit.map { String($0.prefix(8)) } ?? String(localized: "Changed files")
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit {
        task?.cancel()
        viewedTask?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .onDrag
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "file")
        search.searchResultsUpdater = self
        search.obscuresBackgroundDuringPresentation = false
        search.searchBar.placeholder = String(localized: "Filter loaded files")
        search.searchBar.autocapitalizationType = .none
        search.searchBar.autocorrectionType = .no
        navigationItem.searchController = search
        definesPresentationContext = true
        if let url = item.url {
            navigationItem.rightBarButtonItem = UIBarButtonItem(image: UIImage(systemName: "safari"), primaryAction: UIAction { _ in
                UIApplication.shared.open(url)
            })
            navigationItem.rightBarButtonItem?.accessibilityLabel = String(localized: "Open in browser")
        }
        more.setTitle(String(localized: "Load more files"), for: .normal)
        if let onReview {
            let review = UIBarButtonItem(title: String(localized: "Review"), primaryAction: UIAction { _ in onReview() })
            navigationItem.rightBarButtonItems = [review] + (navigationItem.rightBarButtonItems ?? [])
        }
        more.frame.size.height = 52
        more.addAction(UIAction { [weak self] _ in self?.load() }, for: .touchUpInside)
        if viewed != nil {
            navigationItem.rightBarButtonItems = (navigationItem.rightBarButtonItems ?? []) + [filter]
            if viewed?.local == false {
                refreshControl = UIRefreshControl()
                refreshControl?.addAction(UIAction { [weak self] _ in self?.loadViewed() }, for: .valueChanged)
                loadViewed()
            }
        }
        load()
    }

    private func load() {
        guard task == nil else { return }
        more.isEnabled = false
        if files.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        var payload = reference
        if let cursor { payload["cursor"] = .string(cursor) }
        task = Task { [weak self, environmentID] in
            defer {
                self?.task = nil
                self?.more.isEnabled = true
            }
            do {
                let page = try await ReviewChangesPage.load(environmentID: environmentID, payload: payload)
                guard let self else { return }
                files.append(contentsOf: page.files)
                cursor = cursor == page.cursor ? nil : page.cursor
                truncated = truncated || page.truncated
                canLoadOmitted = canLoadOmitted || page.canLoadOmitted
                tableView.tableFooterView = cursor == nil ? nil : more
                if files.isEmpty && cursor == nil {
                    var empty = UIContentUnavailableConfiguration.empty()
                    empty.text = truncated ? String(localized: "Open in browser to see changes") : String(localized: "No changes")
                    contentUnavailableConfiguration = empty
                } else {
                    contentUnavailableConfiguration = nil
                }
                displayFiles()
            } catch {
                guard let self else { return }
                if files.isEmpty {
                    var empty = UIContentUnavailableConfiguration.empty()
                    empty.text = String(localized: "Couldn’t load changes")
                    empty.secondaryText = error.localizedDescription
                    empty.button.title = String(localized: "Try again")
                    empty.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.load() }
                    contentUnavailableConfiguration = empty
                } else {
                    let alert = UIAlertController(title: String(localized: "Couldn’t load files"), message: error.localizedDescription, preferredStyle: .alert)
                    alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                    present(alert, animated: true)
                }
            }
        }
    }

    private func loadViewed() {
        guard viewedTask == nil, saving.isEmpty else {
            refreshControl?.endRefreshing()
            return
        }
        viewedTask = Task { [weak self, rpc, item] in
            defer {
                self?.viewedTask = nil
                self?.refreshControl?.endRefreshing()
                self?.displayFiles()
            }
            do {
                let result = try await rpc.call("pullRequests.filesViewed", item.reference)
                self?.viewed?.load(result)
            } catch {
                self?.showViewedError(error)
            }
        }
        displayFiles()
    }

    private func showViewedError(_ error: Error) {
        guard let presenter = navigationController?.topViewController else { return }
        let alert = UIAlertController(title: String(localized: "Couldn’t sync viewed files"),
                                      message: error.localizedDescription, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
        presenter.present(alert, animated: true)
    }

    func updateSearchResults(for searchController: UISearchController) { displayFiles() }

    private func displayFiles() {
        let query = search.searchBar.text ?? ""
        visible = !hideViewed && query.isEmpty ? files : files.filter { file in
            (!hideViewed || viewed?.paths?.contains(file.path) != true) &&
                (query.isEmpty || file.path.localizedCaseInsensitiveContains(query) ||
                    file.patch?.previousPath?.localizedCaseInsensitiveContains(query) == true)
        }
        filter.isHidden = !hideViewed && viewed?.paths?.isEmpty != false
        filter.image = UIImage(systemName: hideViewed ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
        let title = hideViewed ? String(localized: "Show viewed files") : String(localized: "Hide viewed files")
        filter.accessibilityLabel = title
        let toggle = UIAction(title: title) { [weak self] _ in
            self?.hideViewed.toggle()
            self?.displayFiles()
        }
        filter.menu = UIMenu(children: [toggle])
        if !files.isEmpty {
            if visible.isEmpty && cursor == nil {
                var empty = UIContentUnavailableConfiguration.empty()
                if !query.isEmpty { empty.text = String(localized: "No results") }
                if hideViewed {
                    empty.button.title = title
                    empty.buttonProperties.primaryAction = toggle
                }
                contentUnavailableConfiguration = empty
            } else {
                contentUnavailableConfiguration = nil
            }
        }
        updateDiffMark?()
        tableView.reloadData()
    }

    private func markAction(path: String) -> UIAction? {
        guard let viewed, let paths = viewed.paths, !path.isEmpty else { return nil }
        let marked = paths.contains(path)
        guard viewed.writable || marked else { return nil }
        let title = !viewed.writable ? String(localized: "Viewed") :
            (marked ? String(localized: "Mark as unviewed") : String(localized: "Mark as viewed"))
        let enabled = viewed.writable && viewedTask == nil && !saving.contains(path)
        return UIAction(title: title, image: UIImage(systemName: marked ? "checkmark.circle.fill" : "circle"),
                        attributes: enabled ? [] : .disabled) { [weak self] _ in
            self?.toggleViewed(path)
        }
    }

    private func toggleViewed(_ path: String) {
        guard let paths = viewed?.paths, viewed?.writable == true, viewedTask == nil, !saving.contains(path) else { return }
        let marked = !paths.contains(path)
        if viewed?.local == true {
            viewed?.set(path, viewed: marked)
            displayFiles()
            return
        }
        guard let payload = viewed?.request(item: item, path: path, viewed: marked) else { return }
        saving.insert(path)
        displayFiles()
        Task {
            do {
                _ = try await rpc.call("pullRequests.setFilesViewed", payload)
                viewed?.set(path, viewed: marked)
            } catch {
                showViewedError(error)
            }
            saving.remove(path)
            displayFiles()
        }
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        var lines: [String] = []
        if let paths = viewed?.paths, !files.isEmpty {
            let count = files.count { paths.contains($0.path) }
            lines.append(String(localized: "\(count) of \(files.count) viewed"))
            if viewed?.truncated == true { lines.append(String(localized: "Some viewed files may be missing.")) }
        }
        if truncated { lines.append(String(localized: "Some changes are only available in the browser.")) }
        if comments != nil || onComment != nil { lines.append(String(localized: "Tap a line in a file to add a review comment.")) }
        return lines.isEmpty ? nil : lines.joined(separator: "\n")
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { visible.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let file = visible[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "file", for: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.text = file.path
        config.textProperties.numberOfLines = 0
        config.secondaryText = "+\(file.additions)   −\(file.deletions)" +
            (file.patch == nil && !canLoadOmitted ? String(localized: "   Open in browser") : "")
        config.secondaryTextProperties.color = .secondaryLabel
        cell.contentConfiguration = config
        cell.backgroundColor = .black
        cell.accessoryType = .disclosureIndicator
        cell.accessoryView = markAction(path: file.path).map { action in
            let button = UIButton(type: .system, primaryAction: action)
            button.setTitle(nil, for: .normal)
            button.isEnabled = !action.attributes.contains(.disabled)
            button.accessibilityLabel = action.title
            button.frame.size = CGSize(width: 44, height: 44)
            return button
        }
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        let file = visible[indexPath.row]
        if file.patch == nil && !canLoadOmitted {
            if let url = item.url { UIApplication.shared.open(url) }
            return
        }
        let diff = GitDiffViewController(title: file.path) { [reference, environmentID] in
            if let patch = file.patch { return [patch] }
            var payload = reference
            payload["path"] = .string(file.path)
            return try await ReviewChangesPage.load(environmentID: environmentID, payload: payload).files.compactMap(\.patch)
        }
        diff.onQuote = onQuote
        if let comments {
            comments.attach(to: diff)
        } else if let onComment {
            diff.onComment = { [weak diff] file, row in
                if let diff { onComment(diff, file, row) }
            }
        }
        diff.navigationItem.leftItemsSupplementBackButton = true
        let controls = diff.navigationItem.leftBarButtonItems ?? []
        updateDiffMark = { [weak self, weak diff, path = file.path] in
            let mark = self?.markAction(path: path).map { action in
                let button = UIBarButtonItem(image: action.image, primaryAction: action)
                button.title = nil
                button.isEnabled = !action.attributes.contains(.disabled)
                button.accessibilityLabel = action.title
                return button
            }
            diff?.navigationItem.leftBarButtonItems = [mark].compactMap { $0 } + controls
        }
        updateDiffMark?()
        navigationController?.pushViewController(diff, animated: true)
    }
}
