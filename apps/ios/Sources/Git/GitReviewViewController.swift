import UIKit

/// Request paths and counts first. Fetch the patch only for the file the user opens.
final class GitReviewViewController: UITableViewController, UISearchResultsUpdating {
    enum Page: Codable, Sendable, Equatable {
        case workingTree, staged, branch, commits
        case commit(String)

        var live: Bool { self == .workingTree || self == .staged }
    }

    private enum Row: Sendable {
        case file(GitReviewFile)
        case commit(String, String, Date?)
        case partial(String)

        func matches(_ query: String) -> Bool {
            switch self {
            case .file(let file):
                file.path.localizedStandardContains(query) || file.previousPath?.localizedStandardContains(query) == true
            case .commit(let sha, let subject, _):
                sha.localizedStandardContains(query) || subject.localizedStandardContains(query)
            case .partial: true
            }
        }
    }

    typealias Call = @Sendable (String, JSON) async throws -> JSON
    private let call: Call
    private let cwd: String
    private let page: Page
    private let quote: DiffReview.Checkout?
    private let branch: String?
    var workspace: WorkspaceFiles?
    var openStaged: (() -> Void)?
    private var hasStagedChanges = false
    private var allRows: [Row] = []
    private var rows: [Row] = []
    private(set) var task: Task<Void, Never>?
    private var subscription: Task<Void, Never>?
    private var needsRefresh = false
    private typealias Listing = (rows: [Row], note: String?)
    private var pendingRows: Listing?
    private var historyNote: String?
    private(set) var folder: String?
    private var visible = false
    private var firstOpen = true
    var isWorkingTree: Bool { page == .workingTree }

    init(call: @escaping Call, cwd: String, page: Page, title: String, quote: DiffReview.Checkout?, branch: String? = nil) {
        self.call = call
        self.cwd = cwd
        self.page = page
        self.quote = quote
        self.branch = branch
        super.init(style: .plain)
        self.title = title
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit {
        task?.cancel()
        subscription?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "entry")
        tableView.keyboardDismissMode = .interactive
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(refresh), for: .valueChanged)
        if !page.live { refresh() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        guard page.live else { return }
        guard let workspace else { refresh(); return }
        if allRows.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        subscription?.cancel()
        subscription = workspace.observeWorkingTree(in: cwd) { [weak self] staged, _ in
            self?.hasStagedChanges = staged
            self?.needsRefresh = true
            self?.refreshIfNeeded()
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        visible = true
        if task == nil, !allRows.isEmpty { openOnlyFile() }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        subscription?.cancel()
        subscription = nil
        if page.live {
            task?.cancel()
            task = nil
            pendingRows = nil
            needsRefresh = false
        }
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { refreshIfNeeded() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { refreshIfNeeded() }

    private func refreshIfNeeded() {
        guard task == nil, !tableView.isDragging, !tableView.isDecelerating else { return }
        if let pendingRows { display(pendingRows) }
        if needsRefresh { refresh() }
    }

    @objc func refresh() {
        task?.cancel()
        pendingRows = nil
        needsRefresh = false
        if allRows.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        let call: Call = self.call
        task = Task { [weak self, cwd, page, folder] in
            defer { if !Task.isCancelled { self?.refreshIfNeeded() } }
            do {
                let listing: Listing
                if page == .commits {
                    listing = try await Self.history(call: call, cwd: cwd)
                } else {
                    listing = (try await Self.entries(call: call, cwd: cwd, page: page, folder: folder), nil)
                }
                guard let self, !Task.isCancelled else { return }
                task = nil
                refreshControl?.endRefreshing()
                pendingRows = listing
            } catch {
                guard let self, !Task.isCancelled else { return }
                task = nil
                refreshControl?.endRefreshing()
                allRows = []
                rows = []
                historyNote = nil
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

    private func display(_ listing: Listing) {
        pendingRows = nil
        allRows = listing.rows
        historyNote = listing.note
        if openOnlyFile() { return }
        if allRows.count > 1, navigationItem.searchController == nil {
            let search = UISearchController()
            search.obscuresBackgroundDuringPresentation = false
            search.searchResultsUpdater = self
            navigationItem.searchController = search
        }
        filter(keepingPosition: true)
    }

    @discardableResult
    private func openOnlyFile() -> Bool {
        guard page.live, firstOpen else { return false }
        guard allRows.count == 1, case .file(let file) = allRows.first else {
            firstOpen = false
            return false
        }
        guard visible, let nav = navigationController, nav.topViewController === self else { return true }
        firstOpen = false
        nav.setViewControllers(nav.viewControllers.dropLast() + [diff(for: file)], animated: false)
        return true
    }

    func updateSearchResults(for searchController: UISearchController) { filter() }

    private func filter(keepingPosition: Bool = false) {
        let query = navigationItem.searchController?.searchBar.text ?? ""
        let anchor = tableView.readingRow.flatMap { index, y -> (String, CGFloat)? in
            guard keepingPosition, rows.indices.contains(index.row), case .file(let file) = rows[index.row] else { return nil }
            return (file.path, y)
        }
        rows = query.isEmpty ? allRows : allRows.filter { $0.matches(query) }
        tableView.reloadData()
        if let (path, y) = anchor, let index = rows.firstIndex(where: {
            if case .file(let file) = $0 { return file.path.utf8.elementsEqual(path.utf8) }
            return false
        }) {
            tableView.restoreReadingRow(IndexPath(row: index, section: 0), at: y)
        }
        var empty = UIContentUnavailableConfiguration.empty()
        if !query.isEmpty { empty.text = String(localized: "No matches") }
        else if page == .commits { empty.text = String(localized: "No commits to show") }
        else { empty.text = page == .staged ? String(localized: "No staged changes") : String(localized: "No changes to show") }
        empty.secondaryText = historyNote
        if rows.isEmpty, query.isEmpty, folder == nil, hasStagedChanges, let openStaged {
            empty.button.title = String(localized: "Staged changes")
            empty.buttonProperties.primaryAction = UIAction { _ in openStaged() }
        }
        contentUnavailableConfiguration = rows.isEmpty ? empty : nil
    }

    private nonisolated static func history(call: Call, cwd: String) async throws -> Listing {
        let result = try await call("review.getBranchCommits", ["cwd": .string(cwd), "includeBaseHistory": true])
        let commits: [Row] = (result["commits"].array ?? []).compactMap {
            guard let sha = $0["sha"].string else { return nil }
            return .commit(sha, $0["subject"].string ?? sha, $0["committedAt"].workspaceDate)
        }
        if result["truncated"] == true {
            return (commits, String(localized: "Showing the latest \(commits.count) commits."))
        }
        let legacy = result["includesBaseHistory"] != true
        return (commits, legacy ? String(localized: "Update the host to include earlier commits.") : nil)
    }

    private nonisolated static func entries(call: (String, JSON) async throws -> JSON, cwd: String, page: Page,
                                            folder: String? = nil) async throws -> [Row] {
        guard let source = try await metadata(call: call, cwd: cwd, page: page) else { return [] }
        if folder != nil, source["truncated"] == true || source["files"].array == nil {
            throw RPCError(String(localized: "Couldn’t list all files. Refresh Changes and try again."))
        }
        guard let files = source["files"].array else {
            return source["diff"].string.map { [.partial($0)] } ?? []
        }
        return files.compactMap { file in
            if let folder, file["path"].string?.utf8.starts(with: folder.utf8) != true { return nil }
            return GitReviewFile(file: file, source: source, cwd: cwd).map(Row.file)
        }
    }

    private nonisolated static func metadata(call: (String, JSON) async throws -> JSON, cwd: String, page: Page) async throws -> JSON? {
        var input: JSON = ["cwd": .string(cwd), "metadataOnly": true]
        let kind: String
        switch page {
        case .commits: return nil
        case .commit(let sha):
            kind = "commit"
            input["commitSha"] = .string(sha)
        case .workingTree: kind = "working-tree"
        case .staged:
            kind = "working-tree"
            input["stagedOnly"] = true
        case .branch: kind = "branch-range"
        }
        if kind != "commit" { input["sourceKind"] = .string(kind) }
        let result = try await call("review.getDiffPreview", input)
        if let directory = result["cwd"].string, !directory.utf8.elementsEqual(cwd.utf8) { return nil }
        let sources = result["sources"].array?.filter { $0["kind"].string == kind } ?? []
        if page == .staged { try checkStagedSource(sources) }
        return sources.count == 1 ? sources.first : nil
    }

    // Older hosts ignore the selector and return a working copy with the same kind.
    private nonisolated static func checkStagedSource(_ sources: [JSON]) throws {
        guard sources.count == 1, sources.first?["id"] == "staged", sources.first?["kind"] == "working-tree" else {
            throw RPCError(String(localized: "Update the host to review staged changes."))
        }
    }

    // Git status can collapse a new directory to one row. Never send that directory as
    // a pathspec. A file created inside it after confirmation would also be staged.
    nonisolated static func commitPaths(_ paths: [String], cwd: String, call: Call) async throws -> [String] {
        let directories = Set(paths.filter { $0.hasSuffix("/") }.map { Data($0.utf8) })
        guard !directories.isEmpty else { return paths }
        let incomplete = RPCError(String(localized: "Couldn’t list all files. Refresh Changes and try again."))
        guard let source = try await metadata(call: call, cwd: cwd, page: .workingTree),
              source["truncated"] != true, let files = source["files"].array else { throw incomplete }
        var expanded = Set<Data>()
        var result = paths.filter { !$0.hasSuffix("/") }
        for file in files {
            guard let path = file["path"].string, !path.hasSuffix("/") else { throw incomplete }
            for slash in path.utf8.indices where path.utf8[slash] == UInt8(ascii: "/") {
                let folder = Data(path.utf8[...slash])
                if directories.contains(folder) {
                    expanded.insert(folder)
                    result.append(path)
                    break
                }
            }
        }
        guard expanded == directories else { throw incomplete }
        return result
    }

    // Resolve the name against fresh metadata. A rename or a changed comparison
    // base must not silently turn the bookmarked review into a different one.
    nonisolated static func restoredFile(_ saved: GitDiffBookmark, call: Call) async throws -> GitReviewFile? {
        guard saved.page != .commits, !saved.branch.isEmpty, !saved.path.isEmpty else { return nil }
        let status = try await call("vcs.refreshStatus", ["cwd": .string(saved.directory), "localOnly": true])
        guard status["isRepo"] == true, status["refName"].string?.utf8.elementsEqual(saved.branch.utf8) == true,
              status["workingTree"]["rootPath"].string?.utf8.elementsEqual(saved.repository.utf8) == true else { return nil }
        try Task.checkCancellation()
        guard let source = try await metadata(call: call, cwd: saved.directory, page: saved.page),
              source["truncated"] != true, let files = source["files"].array else { return nil }
        switch saved.page {
        case .workingTree, .staged: break
        case .branch:
            guard let base = saved.baseRef, source["baseRef"].string?.utf8.elementsEqual(base.utf8) == true,
                  source["headRef"].string?.utf8.elementsEqual(saved.branch.utf8) == true else { return nil }
        case .commit(let sha):
            guard source["headRef"].string == sha else { return nil }
        case .commits: return nil
        }
        let matches = files.filter { $0["path"].string?.utf8.elementsEqual(saved.path.utf8) == true }
        guard matches.count == 1, let file = matches.first else { return nil }
        return GitReviewFile(file: file, source: source, cwd: saved.directory)
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        rows.isEmpty ? nil : historyNote
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "entry", for: indexPath)
        cell.backgroundColor = .appBackground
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
        case .commit(let sha, let subject, let date):
            config.text = subject
            config.textProperties.numberOfLines = 2
            config.textProperties.lineBreakMode = .byTruncatingTail
            let time = date?.formatted(date: .abbreviated, time: .shortened)
            config.secondaryText = [String(sha.prefix(8)), time].compactMap { $0 }.joined(separator: " · ")
        case .partial:
            config.text = String(localized: "View available changes")
            config.secondaryText = String(localized: "The server returned a partial diff.")
        }
        cell.contentConfiguration = config
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        switch rows[indexPath.row] {
        case .commit(let sha, let subject, _):
            let page = GitReviewViewController(call: call, cwd: cwd, page: .commit(sha), title: subject, quote: quote, branch: branch)
            page.workspace = workspace
            navigationController?.pushViewController(page, animated: true)
        case .partial(let text):
            let diff = GitDiffViewController(title: title ?? "") { [call, cwd, page] in
                guard page.live else { return GitPatch.parse(text, partial: true) }
                let entries = try await Self.entries(call: call, cwd: cwd, page: page)
                guard case .partial(let current) = entries.first else { return [] }
                return GitPatch.parse(current, partial: true)
            }
            configure(diff)
            navigationController?.pushViewController(diff, animated: true)
        case .file(let file):
            navigationController?.pushViewController(diff(for: file), animated: true)
        }
    }

    func destination(for path: String?, scoped: Bool = true) -> UIViewController {
        guard let path else { return self }
        guard path.hasSuffix("/") else { return workingTreeFile(path) }
        if scoped {
            folder = path
            title = path
        }
        return self
    }

    // Push the named diff immediately. Resolve renames while it slides into view.
    func workingTreeFile(_ path: String) -> GitDiffViewController {
        diff(path: path) { [call, cwd, page] in
            // Staging lists a rename as two paths. No repository-wide lookup is needed.
            if page == .staged {
                return ["cwd": .string(cwd), "file": ["path": .string(path), "previousPath": .null, "sourceKind": "working-tree"]]
            }
            let entries = try await Self.entries(call: call, cwd: cwd, page: page)
            var renamed: GitReviewFile?
            for case .file(let file) in entries {
                if file.path.utf8.elementsEqual(path.utf8) { return file.request }
                if file.previousPath?.utf8.elementsEqual(path.utf8) == true { renamed = file }
            }
            return renamed?.request
        }
    }

    func diff(for file: GitReviewFile, restoring saved: GitDiffBookmark? = nil) -> GitDiffViewController {
        let reader = diff(path: file.path, baseRef: file.request["baseRef"].string, restoring: saved) { file.request }
        if case .commit(let sha) = page {
            reader.versions = GitFileVersion.versions(file, commit: sha) { [call] in try await call($0, $1) }
        }
        return reader
    }

    private func diff(path: String, baseRef: String? = nil, restoring saved: GitDiffBookmark? = nil,
                      resolve: @escaping @Sendable () async throws -> JSON?) -> GitDiffViewController {
        let diff = GitDiffViewController(title: (path as NSString).lastPathComponent) { [call, page] filter in
            guard var request = try await resolve(), let filePath = request["file"]["path"].string else { return [] }
            try Task.checkCancellation()
            if page == .staged { request["stagedOnly"] = true }
            request["ignoreWhitespace"] = .bool(filter.ignoreWhitespace)
            if filter.expanded { request["file"]["expandPatch"] = true }
            let result = try await call("review.getDiffPreview", request)
            if page == .staged { try Self.checkStagedSource(result["sources"].array ?? []) }
            if let saved {
                let sources = result["sources"].array?.filter { $0["kind"] == request["file"]["sourceKind"] } ?? []
                guard sources.count == 1, let source = sources.first, source["truncated"] != true,
                      result["cwd"].string?.utf8.elementsEqual(saved.directory.utf8) == true,
                      let entries = source["files"].array, entries.count == 1,
                      entries[0]["path"].string?.utf8.elementsEqual(saved.path.utf8) == true else { return [] }
                let patches = GitPatch.parse(source["diff"].string ?? "", fallback: filePath)
                guard patches.count == 1, patches[0].path.utf8.elementsEqual(saved.path.utf8) else { return [] }
                return patches
            }
            return (result["sources"].array ?? []).flatMap { source in
                let text = source["diff"].string ?? ""
                let patches = GitPatch.parse(text, fallback: filePath, partial: source["truncated"] == true,
                                             canExpand: !filter.expanded && source["canExpandPatch"] == true)
                // A staged deletion can coexist with new files under a folder of the same name.
                return page == .staged ? patches.filter { $0.path.utf8.elementsEqual(path.utf8) } : patches
            }
        }
        configure(diff)
        if let saved {
            diff.setBookmark(saved)
        } else if let branch, let workspace, page != .branch || baseRef != nil {
            diff.setBookmark(GitDiffBookmark(directory: cwd, repository: workspace.cwd, branch: branch,
                                             page: page, path: path, baseRef: baseRef))
        }
        return diff
    }

    private func configure(_ diff: GitDiffViewController) {
        if page.live { diff.liveSource = (cwd, page == .staged) }
        diff.openStaged = openStaged
        diff.workspace = workspace
        switch page {
        case .workingTree: diff.revisionLabel = String(localized: "Uncommitted")
        case .staged: diff.revisionLabel = String(localized: "Staged changes")
        case .branch: diff.revisionLabel = title
        case .commit(let sha): diff.revisionLabel = String(sha.prefix(8))
        case .commits: break
        }
        guard let quote else { return }
        let sectionID: String
        switch page {
        case .workingTree: sectionID = "git:working-tree"
        case .branch: sectionID = "git:branch-range"
        case .commit(let sha): sectionID = "git:commit:\(sha)"
        case .commits, .staged: return
        }
        diff.review = DiffReview(checkout: quote, sectionID: sectionID, title: title ?? "")
    }
}

extension WorkspaceFiles {
    @MainActor func observeWorkingFile(_ path: String, refresh: @escaping @MainActor () -> Void) -> Task<Void, Never> {
        Task { [rpc, cwd] in
            let input: JSON = ["cwd": .string(cwd), "relativePath": .string(path)]
            var previous: JSON?
            do {
                for try await version in try await rpc.stream("subscribeProjectFile", input) {
                    guard !Task.isCancelled else { return }
                    if let previous, previous != version { refresh() }
                    previous = version
                }
            } catch { /* The Git subscription and pull to refresh are independent. */ }
        }
    }

    // Start the preview after the snapshot so a commit cannot slip between reading and subscribing.
    // Reconnect sends another snapshot, even if the line counts are unchanged.
    @MainActor func observeWorkingTree(in directory: String, refresh: @escaping @MainActor (Bool, String?) -> Void) -> Task<Void, Never> {
        Task { [rpc] in
            if await rpc.connectedSocketID == nil, !Task.isCancelled { refresh(false, nil) }
            do {
                let input: JSON = ["cwd": .string(directory), "includeRemote": false, "omitWorkingTreeFiles": true]
                let updates = try await rpc.stream("subscribeVcsStatus", input)
                var previous: JSON?
                for try await event in updates {
                    guard !Task.isCancelled else { return }
                    let snapshot = event["_tag"] == "snapshot"
                    guard snapshot || event["_tag"] == "localUpdated" else { continue }
                    let local = event["local"]
                    let state: JSON = [local["isRepo"], local["refName"], local["workingTree"]]
                    guard snapshot || previous != state else { continue }
                    previous = state
                    refresh(local["workingTree"]["stagedDigest"].string != nil, local["refName"].string)
                }
            } catch {
                // Older hosts and restricted connections can still serve a one-shot preview.
                if !Task.isCancelled { refresh(false, nil) }
            }
        }
    }
}
