import UIKit

final class GitViewController: UITableViewController {
    private let rpc: RPCClient
    private var cwd: String
    private let project: Project?
    private var reviewProjectID: String?
    private var threadID: String?
    private let environment: SavedEnvironment
    private var permissions: Set<String> { environment.permissions }
    private var turns: [GitTurn] = []
    private var changedTurns: [GitTurn] = []
    private var showAllTurns = false
    private var visibleTurns: [GitTurn] { showAllTurns ? turns : changedTurns }
    private var local: JSON = .null {
        didSet {
            guard let actionSheet, !actionSheet.isBeingDismissed, oldValue["refName"] != local["refName"] else { return }
            actionSheet.dismiss(animated: true)
        }
    }
    private var remote: JSON = .null
    private var subscription: Task<Void, Never>?
    private var folderRequest: Task<Void, Never>?
    private var taskFolder: JSON = .null
    private var statusError: String?
    private var activity: String?
    private var result: String?
    private var failedCommit: (branch: String?, draft: GitCommitDraft)?
    private var summary: [Row] = []
    private var showAllFiles = false
    private var fileRows = 0..<0
    private var pendingWorkingTree = false {
        didSet {
            guard oldValue != pendingWorkingTree, isViewLoaded else { return }
            contentUnavailableConfiguration = pendingWorkingTree ? UIContentUnavailableConfiguration.loading() : nil
            tableView.reloadData()
        }
    }
    private var visible = false

    private struct Row {
        enum Style { case standard, path, toggle }

        var title: String
        var detail: String?
        var symbol: String
        var style: Style = .standard
        var action: (() -> Void)?
    }

    init(
        rpc: RPCClient, environment: SavedEnvironment, cwd: String, threadID: String? = nil,
        checkpoints: [JSON] = [], project: Project? = nil
    ) {
        self.rpc = rpc
        self.cwd = cwd
        self.project = project
        reviewProjectID = project?.id
        self.threadID = threadID
        self.environment = environment
        super.init(style: .plain)
        update(checkpoints: checkpoints)
        title = String(localized: "Changes")
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit {
        subscription?.cancel()
        folderRequest?.cancel()
    }

    func promote(to thread: ThreadSummary) {
        guard threadID == nil else { return }
        threadID = thread.id
        if isViewLoaded { render() }
    }

    func update(cwd: String) {
        guard !self.cwd.utf8.elementsEqual(cwd.utf8) else { return }
        self.cwd = cwd
        subscription?.cancel()
        folderRequest?.cancel()
        taskFolder = .null
        local = .null
        remote = .null
        showAllFiles = false
        statusError = nil
        result = nil
        failedCommit = nil
        if isViewLoaded {
            render()
            if view.window != nil { observe() }
        }
    }

    func update(checkpoints: [JSON]) {
        let next = GitTurn.summaries(checkpoints)
        guard next != turns else { return }
        turns = next
        changedTurns = next.filter(\.hasFiles)
        if isViewLoaded { tableView.reloadData() }
    }

    override func loadView() { tableView = AlertPresentingTable(frame: .zero, style: .plain) }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(refresh), for: .valueChanged)
        if pendingWorkingTree { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        render()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        observe()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        visible = true
        refreshAgentActivity()
        openPendingWorkingTree()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        visible = false
        pendingWorkingTree = false
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        subscription?.cancel()
        subscription = nil
        folderRequest?.cancel()
    }

    private func observe() {
        loadTaskFolder()
        subscription?.cancel()
        subscription = Task { [weak self, rpc, cwd] in
            do {
                let updates = try await rpc.stream("subscribeVcsStatus", ["cwd": .string(cwd)])
                for try await event in updates {
                    guard let self, !Task.isCancelled else { return }
                    switch event["_tag"].string {
                    case "snapshot":
                        local = event["local"]
                        remote = event["remote"]
                    case "localUpdated": local = event["local"]
                    case "remoteUpdated": remote = event["remote"]
                    default: continue
                    }
                    statusError = nil
                    render()
                    openPendingWorkingTree()
                }
                guard !Task.isCancelled else { return }
                throw RPCError(String(localized: "Git updates stopped."))
            } catch {
                guard let self, !Task.isCancelled else { return }
                statusError = error.localizedDescription
                pendingWorkingTree = false
                render()
            }
        }
    }

    private var trackedFolders: [JSON] { project?.raw["trackedFolders"].array ?? [] }

    private func loadTaskFolder() {
        folderRequest?.cancel()
        guard let project, cwd != project.workspaceRoot,
            permissions.contains("filesystem:read")
        else { return }
        folderRequest = Task { [weak self, rpc, cwd] in
            do {
                let response = try await rpc.call("workspace.taskFolder", ["worktreePath": .string(cwd)])
                guard let self, !Task.isCancelled else { return }
                let folder = response["taskFolder"]
                taskFolder = folder["projectId"].string == project.id &&
                    folder["projectPath"].string?.utf8.elementsEqual(cwd.utf8) == true ? folder : .null
                render()
            } catch {
                guard let self, !Task.isCancelled else { return }
                taskFolder = .null
                result = error.localizedDescription
                render()
            }
        }
    }

    @objc private func refresh() {
        if statusError != nil { observe() } else { loadTaskFolder() }
        Task { [cwd] in
            defer { refreshControl?.endRefreshing() }
            do {
                // The subscription also receives the refresh. Do not overwrite newer events.
                _ = try await rpc.call("vcs.refreshStatus", ["cwd": .string(cwd)])
            } catch {
                guard self.cwd == cwd else { return }
                statusError = error.localizedDescription
                render()
            }
        }
    }

    private var branch: String? { local["refName"].string }
    var repositoryName: String {
        guard let tools = navigationController as? ThreadTools, let project, project.id == tools.source?.project.id
        else { return CheckoutPath.folderName(cwd) }
        return tools.checkoutName(rpc: rpc, directory: cwd)
    }

    private var destination: String {
        let machine = (navigationController as? ThreadTools)?.machineName(for: environment) ?? environment.name
        return visibleApprovalText("\(machine) · \(repositoryName)")
    }

    private var canWrite: Bool { permissions.contains("source-control:write") }

    private enum BranchAccess: Equatable {
        case unavailable, working, allowed(Int)

        var socket: Int? {
            if case .allowed(let socket) = self { return socket }
            return nil
        }

        var error: RPCError? {
            switch self {
            case .working: RPCError(String(localized: "An agent is working in this checkout."))
            case .unavailable: RPCSubscription.changed
            case .allowed: nil
            }
        }
    }

    // A full-screen tool can outlive the conversation stream. Consult the
    // current machine at confirmation too, including for nested repositories.
    private var branchAccess: BranchAccess {
        guard canWrite, threadID == nil || permissions.contains("orchestration:operate"),
              let chat = (navigationController as? ThreadTools)?.activeSource, chat.rpc === rpc,
              let workspace = chat.workspace, workspace.shellReady, let socket = workspace.socketID,
              project == nil || (threadID == chat.threadID && cwd.utf8.elementsEqual(chat.cwd.utf8)),
              chat.threadID == nil || (chat.checkoutSocket == socket && workspace.changingWorkspace != chat.threadID)
        else { return .unavailable }
        let directory = local["workingTree"]["rootPath"].string ?? cwd
        return workspace.isWorking(in: directory) ? .working : .allowed(socket)
    }

    private var displayedAccess = BranchAccess.unavailable
    private weak var actionSheet: UIAlertController?
    private weak var workingAction: UIAlertAction?
    private weak var branchAction: UIAlertAction?
    private weak var requestAction: UIAlertAction?
    private weak var pullAction: UIAlertAction?

    func refreshAgentActivity() {
        if isViewLoaded, displayedAccess != branchAccess { render() }
    }

    private func updateActions(_ access: BranchAccess) {
        guard let sheet = actionSheet, !sheet.isBeingDismissed else { return }
        let hasFiles = local["workingTree"]["files"].array?.isEmpty == false
        guard statusError == nil, hasFiles == (workingAction != nil) else {
            sheet.dismiss(animated: true)
            return
        }
        let canSwitch = access.socket != nil
        branchAction?.isEnabled = canSwitch
        pullAction?.isEnabled = canSwitch
        requestAction?.isEnabled = local["isDefaultRef"].bool != true || canSwitch
        // Adding lines to an open popover clips the last action on iPhone.
        let state = switch access {
        case .allowed: String(localized: "No active agents")
        case .working: String(localized: "Agent") + " · " + String(localized: "Working")
        case .unavailable: String(localized: "Branch") + " · " + String(localized: "Unavailable")
        }
        let agent = branchAction == nil ? nil : state
        let ref = branch.map(visibleApprovalText) ?? String(localized: "Detached HEAD")
        let heading = [ref, destination, agent].compactMap { $0 }.joined(separator: "\n")
        if sheet.title != heading { sheet.title = heading }
    }

    private func render() {
        displayedAccess = branchAccess
        let canSwitch = displayedAccess.socket != nil
        updateActions(displayedAccess)
        summary = []
        fileRows = 0..<0
        if let statusError {
            summary.append(
                Row(
                    title: String(localized: "Retry"), detail: statusError, symbol: "arrow.clockwise",
                    action: { [weak self] in self?.refresh() }))
        } else if local == .null {
            summary.append(Row(title: String(localized: "Reading repository…"), symbol: "t3-folder"))
        } else if local["isRepo"].bool != true {
            let isTask = taskFolder != .null
            if !isTask {
                summary.append(Row(title: String(localized: "No repository"), detail: cwd, symbol: "t3-folder"))
            }
            if (isTask || !trackedFolders.isEmpty), threadID != nil, canSwitch {
                summary.append(
                    Row(
                        title: String(localized: "Worktrees"), detail: result, symbol: "t3-folder",
                        action: activity == nil ? { [weak self] in self?.chooseBranch() } : nil))
            } else if canWrite && trackedFolders.isEmpty && (project == nil || project?.workspaceRoot == cwd) {
                summary.append(
                    Row(
                        title: activity ?? String(localized: "Initialize Git repository"), detail: result,
                        symbol: "plus", action: activity == nil ? { [weak self] in self?.initializeRepository() } : nil))
            }
        } else {
            let canRead = permissions.contains("filesystem:read")
            var branchRow = Row(title: branch ?? String(localized: "Detached HEAD"),
                                detail: trackingStatus, symbol: "t3-git-branch")
            if canSwitch && activity == nil { branchRow.action = { [weak self] in self?.chooseBranch() } }
            summary.append(branchRow)
            if canWrite {
                summary.append(
                    Row(
                        title: activity ?? String(localized: "Git actions"), detail: result,
                        symbol: "ellipsis.circle", action: activity == nil ? { [weak self] in self?.showActions() } : nil))
            }
            if canRead { addWorkingTree() }
            let request = remote["pr"]
            if let url = ReviewItem.webURL(request["url"]), let title = request["title"].string {
                let item = reviewProjectID.flatMap { GitRepository.review(request, url: url, projectID: $0) }
                    .flatMap { ReviewItem($0, kind: .pullRequest) }
                summary.append(
                    Row(
                        title: title, detail: request["state"].string,
                        symbol: item == nil ? "arrow.up.right.square" : "t3-git-pull-request",
                        action: { [weak self] in
                            guard let self else { return }
                            guard let item else {
                                UIApplication.shared.open(url)
                                return
                            }
                            let detail = ReviewDetailViewController(rpc: rpc, environment: environment, item: item)
                            detail.onChange = { [weak self] in self?.refresh() }
                            navigationController?.pushViewController(detail, animated: true)
                        }))
            }
            if permissions.contains("filesystem:read") {
                let changes = local["branchChanges"]
                let title =
                    changes["baseRef"].string.map { String(localized: "Changes since \($0)") }
                    ?? String(localized: "Branch changes")
                summary.append(review(.branch, title, "t3-git-compare-arrows", changes == .null ? nil : counts(changes)))
                summary.append(review(.commits, String(localized: "Branch commits"), "t3-history"))
            } else {
                summary.append(
                    Row(title: String(localized: "File access is required to review the working tree."), symbol: "lock"))
            }
        }
        if let project, permissions.contains("filesystem:read") {
            let repositories = GitRepository.tracked(
                trackedFolders, inWorktree: cwd != project.workspaceRoot, taskFolder: taskFolder)
            for repository in repositories where repository.path != cwd {
                summary.append(
                    Row(
                        title: repository.name, detail: repository.path, symbol: "t3-folder",
                        action: { [weak self] in
                            guard let self else { return }
                            navigationController?.pushViewController(repositoryPage(repository), animated: true)
                        }))
            }
            if taskFolder != .null, threadID != nil, canWrite {
                summary.append(Row(
                    title: String(localized: "Add repository"),
                    symbol: "folder.badge.plus",
                    action: activity == nil ? { [weak self] in self?.chooseRepository() } : nil))
            }
        }
        tableView.reloadData()
    }

    private func chooseRepository() {
        guard let project, let threadID, let target = repositoryTarget else {
            reportFailure(RPCSubscription.changed)
            return
        }
        let picker = GitRepositoryPicker(rpc: rpc, socket: target, projectID: project.id, cwd: cwd) { [weak self, cwd] repository in
            guard let self, self.cwd.utf8.elementsEqual(cwd.utf8), self.threadID == threadID,
                  repositoryTarget == target else { throw RPCSubscription.changed }
            let input: JSON = ["threadId": .string(threadID), "repositoryPath": .string(repository.path)]
            let updated = try await rpc.call("workspace.addTaskFolderRepository", input, on: target)
            guard self.cwd.utf8.elementsEqual(cwd.utf8), self.threadID == threadID else { return }
            folderRequest?.cancel()
            taskFolder = updated
            render()
        }
        navigationController?.pushViewController(picker, animated: true)
    }

    private var repositoryTarget: Int? {
        guard canWrite, permissions.contains("filesystem:read"), activity == nil,
              let chat = (navigationController as? ThreadTools)?.activeSource,
              chat.rpc === rpc, chat.threadID == threadID, chat.thread?.projectId == project?.id,
              chat.thread?.worktreePath?.utf8.elementsEqual(cwd.utf8) == true,
              chat.workspace?.changingWorkspace != threadID else { return nil }
        return chat.checkoutSocket
    }

    private func addWorkingTree() {
        let tree = local["workingTree"]
        let files = tree["files"].array ?? []
        let title = String(localized: "Uncommitted")
        if files.count != 1 {
            // Git's numstat omits untracked files until they enter the index.
            let lines = counts(tree).map { String(localized: "Tracked lines") + "   " + $0 }
            summary.append(review(.workingTree, title, "t3-files", lines))
        }
        var count = files.count
        if count > 4 {
            let label = showAllFiles ? String(localized: "Show less") : String(localized: "Show all") + " (\(count.formatted()))"
            summary.append(Row(title: label, symbol: showAllFiles ? "chevron.up" : "chevron.down", style: .toggle) { [weak self] in
                self?.showAllFiles.toggle()
                self?.render()
            })
            if !showAllFiles { count = 3 }
        }
        // Only visible paths need a row and a navigation action.
        fileRows = summary.count..<(summary.count + count)
    }

    private func fileRow(_ index: Int) -> Row {
        let file = local["workingTree"]["files"][index]
        guard let path = file["path"].string else { return Row(title: String(localized: "Unavailable"), symbol: "t3-file") }
        let heading = String(localized: "Uncommitted")
        let detail = [fileRows.count == 1 ? heading : nil, counts(file)].compactMap { $0 }.joined(separator: "   ")
        let symbol = path.hasSuffix("/") ? "t3-folder" : "t3-file"
        // Status lacks rename metadata. Resolve the exact path in the fresh preview before opening it.
        return Row(title: visibleApprovalText(path), detail: detail.isEmpty ? nil : detail, symbol: symbol, style: .path,
                   action: { [weak self] in self?.openReview(.workingTree, heading, path: path) })
    }

    private func counts(_ value: JSON) -> String? {
        let added = value["insertions"].int ?? 0
        let removed = value["deletions"].int ?? 0
        return added == 0 && removed == 0 ? nil : "+\(added.formatted())  −\(removed.formatted())"
    }

    private var trackingStatus: String? {
        guard remote != .null else { return nil }
        guard remote["hasUpstream"].bool == true else { return String(localized: "No upstream") }
        let ahead = remote["aheadCount"].int ?? 0
        let behind = remote["behindCount"].int ?? 0
        return ahead == 0 && behind == 0
            ? String(localized: "Up to date") : String(localized: "\(ahead) ahead, \(behind) behind")
    }

    private func review(_ page: GitReviewViewController.Page, _ title: String, _ symbol: String, _ detail: String? = nil)
        -> Row
    {
        Row(title: title, detail: detail, symbol: symbol, action: { [weak self] in self?.openReview(page, title) })
    }

    private func repositoryPage(_ repository: GitRepository) -> GitViewController {
        let child = GitViewController(rpc: rpc, environment: environment, cwd: repository.path)
        child.title = repository.name
        child.reviewProjectID = reviewProjectID
        return child
    }

    private func reviewCheckout(_ repository: String, branch: String?) -> DiffReview.Checkout? {
        guard let chat = (navigationController as? ThreadTools)?.activeSource, chat.canCompose, chat.rpc === rpc,
              chat.thread?.archivedAt == nil else { return nil }
        return DiffReview.Checkout(machine: environment.id, directory: chat.cwd, threadBranch: chat.thread?.branch,
                                   repository: repository, branch: branch)
    }

    private func reviewList(_ page: GitReviewViewController.Page, _ title: String,
                            directory: String, root: String, branch: String?) -> GitReviewViewController {
        let list = GitReviewViewController(call: { [rpc] in try await rpc.call($0, $1) },
                                           cwd: directory, page: page, title: title,
                                           quote: reviewCheckout(root, branch: branch), branch: branch)
        list.workspace = WorkspaceFiles(rpc: rpc, environment: environment, cwd: root)
        return list
    }

    private func openReview(_ page: GitReviewViewController.Page, _ title: String, path: String? = nil) {
        let root = local["workingTree"]["rootPath"].string ?? cwd
        let list = reviewList(page, title, directory: cwd, root: root, branch: branch)
        let files = local["workingTree"]["files"].array
        let onlyFile = page == .workingTree && files?.count == 1 ? files?.first?["path"].string : nil
        let destination = list.destination(for: path ?? onlyFile, scoped: path != nil)
        navigationController?.pushViewController(destination, animated: !pendingWorkingTree && UIView.areAnimationsEnabled)
    }

    func restoreDiff(_ saved: GitDiffBookmark, file: GitReviewFile, sibling: GitRepository?) {
        guard let nav = navigationController as? ThreadTools, nav.topViewController === self,
              nav.activeSource?.git === self, (sibling?.path ?? cwd).utf8.elementsEqual(saved.directory.utf8) else { return }
        let title: String
        switch saved.page {
        case .workingTree: title = String(localized: "Uncommitted")
        case .branch:
            title = saved.baseRef.map { String(localized: "Changes since \($0)") } ?? String(localized: "Branch changes")
        case .commit(let sha): title = String(sha.prefix(8))
        case .commits: return
        }
        let list = reviewList(saved.page, title, directory: saved.directory, root: saved.repository, branch: saved.branch)
        var patch = saved
        if saved.version != nil {
            patch.version = nil
            patch.position = nil
            patch.text = nil
            patch.horizontalOffset = nil
        }
        let diff = list.diff(for: file, restoring: patch)
        var pages: [UIViewController] = [self]
        if let sibling { pages.append(repositoryPage(sibling)) }
        if !saved.page.live { pages.append(list) }
        pages.append(diff)
        if let version = saved.version {
            guard let source = diff.versions.first(where: {
                $0.sha == version.sha && $0.path.utf8.elementsEqual(version.path.utf8)
            }) else { return }
            let page = source.reader(at: nil)
            page.workspace = diff.workspace
            page.setBookmark(saved)
            pages.append(page)
        }
        nav.setViewControllers(pages, animated: false)
    }

    func openWorkingTree() {
        guard permissions.contains("filesystem:read") else { return }
        if let nav = navigationController, nav.topViewController !== self {
            // Keep the reader's place, but never reuse a tracked subrepository's patch.
            let pages = nav.viewControllers.drop(while: { $0 !== self }).dropFirst().prefix { !($0 is GitViewController) }
            for page in pages.reversed() {
                if let diff = page as? GitDiffViewController, diff.isWorkingTree {
                    if diff.viewIfLoaded?.window != nil, diff.task == nil { diff.fetch() }
                } else if let list = page as? GitReviewViewController, list.isWorkingTree, list.folder == nil {
                    if list.viewIfLoaded?.window != nil, list.task == nil { list.refresh() }
                } else { continue }
                if nav.topViewController !== page { nav.popToViewController(page, animated: false) }
                return
            }
            nav.popToViewController(self, animated: false)
        }
        pendingWorkingTree = true
        if visible, statusError != nil { observe() }
        openPendingWorkingTree()
    }

    private func openPendingWorkingTree() {
        guard pendingWorkingTree, visible, local != .null, navigationController?.topViewController === self else { return }
        defer { pendingWorkingTree = false }
        guard local["isRepo"].bool == true else { return }
        openReview(.workingTree, String(localized: "Uncommitted"))
    }

    private func checkpoint(_ threadID: String, _ turn: Int, full: Bool) -> Row {
        let title = full ? String(localized: "All changes") : String(localized: "Turn \(turn)")
        return Row(
            title: title, symbol: full ? "text.bubble" : "clock",
            action: { [weak self] in
                guard let self else { return }
                let diff = GitDiffViewController(title: title) { [rpc] filter in
                    var input: JSON = [
                        "threadId": .string(threadID), "toTurnCount": .number(Double(turn)),
                        "ignoreWhitespace": .bool(filter.ignoreWhitespace),
                    ]
                    if !full { input["fromTurnCount"] = .number(Double(turn - 1)) }
                    let method = full ? "orchestration.getFullThreadDiff" : "orchestration.getTurnDiff"
                    let result = try await rpc.call(method, input)
                    var patches = GitPatch.parse(result["diff"].string ?? "")
                    for repo in result["repositories"].array ?? [] {
                        patches += GitPatch.parse(repo["diff"].string ?? "", folder: repo["relativePath"].string ?? "")
                    }
                    return patches
                }
                if let checkout = reviewCheckout(cwd, branch: branch) {
                    diff.review = DiffReview(checkout: checkout, sectionID: full ? "thread:\(turn)" : "turn:\(turn)", title: title)
                }
                if permissions.contains("filesystem:read") {
                    diff.workspace = WorkspaceFiles(rpc: rpc, environment: environment, cwd: cwd)
                }
                navigationController?.pushViewController(diff, animated: true)
            })
    }

    override func numberOfSections(in tableView: UITableView) -> Int {
        if pendingWorkingTree { return 0 }
        return threadID == nil || turns.isEmpty ? 1 : 2
    }
    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        section == 0 ? nil : String(localized: "Thread")
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        section == 0 ? summary.count + fileRows.count : visibleTurns.count + 1 + (changedTurns.count < turns.count ? 1 : 0)
    }

    private func row(at indexPath: IndexPath) -> Row {
        guard indexPath.section > 0, let threadID else {
            if fileRows.contains(indexPath.row) { return fileRow(indexPath.row - fileRows.lowerBound) }
            return summary[indexPath.row < fileRows.lowerBound ? indexPath.row : indexPath.row - fileRows.count]
        }
        if indexPath.row == 0 { return checkpoint(threadID, turns[0].ordinal, full: true) }
        if indexPath.row > visibleTurns.count {
            return Row(title: showAllTurns ? String(localized: "Show less") : String(localized: "Show all"),
                       symbol: showAllTurns ? "chevron.up" : "chevron.down", style: .toggle,
                       action: { [weak self] in
                           self?.showAllTurns.toggle()
                           self?.tableView.reloadData()
                       })
        }
        let turn = visibleTurns[indexPath.row - 1]
        var item = checkpoint(threadID, turn.ordinal, full: false)
        if turn.additions > 0 || turn.deletions > 0 {
            item.detail = "+\(turn.additions.formatted())  −\(turn.deletions.formatted())"
        }
        return item
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "row", for: indexPath)
        let row = row(at: indexPath)
        var config = UIListContentConfiguration.subtitleCell()
        config.image = UIImage.workspaceIcon(row.symbol)
        config.imageProperties.tintColor = .secondaryLabel
        config.imageProperties.reservedLayoutSize = CGSize(width: 26, height: 0)
        config.text = row.title
        if row.style == .path {
            config.textProperties.numberOfLines = 1
            config.textProperties.lineBreakMode = .byTruncatingMiddle
        }
        config.secondaryText = row.detail
        config.secondaryTextProperties.numberOfLines = 0
        config.secondaryTextProperties.color = .secondaryLabel
        cell.backgroundColor = .appBackground
        cell.contentConfiguration = config
        cell.selectionStyle = row.action == nil ? .none : .default
        cell.accessoryView = nil
        cell.accessoryType = row.action == nil || row.style == .toggle ? .none : .disclosureIndicator
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        row(at: indexPath).action?()
        tableView.deselectRow(at: indexPath, animated: true)
    }
}

extension GitViewController {
}

extension GitViewController {
    private func initializeRepository() {
        confirm(String(localized: "Initialize Git here?"), cwd) {
            self.run(String(localized: "Initializing…")) {
                _ = try await self.rpc.call("vcs.init", ["cwd": .string(self.cwd), "kind": "git"])
                return String(localized: "Repository initialized")
            }
        }
    }

    private func showActions() {
        guard canWrite, activity == nil else { return }
        let access = branchAccess
        let sheet = UIAlertController(title: nil, message: nil, preferredStyle: .actionSheet)
        actionSheet = sheet
        workingAction = nil
        branchAction = nil
        requestAction = nil
        pullAction = nil
        @discardableResult
        func add(_ title: String, _ run: @escaping () -> Void) -> UIAlertAction {
            let action = UIAlertAction(title: title, style: .default) { [weak self, cwd, branch] _ in
                if let self, self.cwd.utf8.elementsEqual(cwd.utf8), self.branch == branch { run() }
            }
            sheet.addAction(action)
            return action
        }
        if !(local["workingTree"]["files"].array ?? []).isEmpty {
            @discardableResult
            func addCommit(_ operation: GitCommitOperation) -> UIAlertAction {
                add(operation.title + "…") { self.chooseFiles(operation) }
            }
            workingAction = addCommit(.commit)
            if branch != nil, local["hasPrimaryRemote"].bool == true {
                addCommit(.push)
                if remote["pr"]["state"].string != "open", local["isDefaultRef"].bool != true || access != .unavailable {
                    requestAction = addCommit(.request)
                }
            }
        }
        if let branch, local["hasPrimaryRemote"].bool == true {
            pullAction = add(String(localized: "Pull…")) {
                guard let socket = self.branchAccess.socket else {
                    self.reportFailure(self.branchAccess.error ?? RPCSubscription.changed)
                    return
                }
                self.confirm(String(localized: "Pull into \(visibleApprovalText(branch))?"), self.cwd,
                             button: String(localized: "Pull")) { [cwd = self.cwd] in
                    self.run(String(localized: "Pulling…")) {
                        guard self.branch == branch, self.branchAccess.socket == socket else {
                            throw self.branchAccess.error ?? RPCSubscription.changed
                        }
                        let response = try await self.rpc.call("vcs.pull", ["cwd": .string(cwd)], on: socket)
                        return response["status"].string == "pulled"
                            ? String(localized: "Pulled changes") : String(localized: "Up to date")
                    }
                }
            }
            add(String(localized: "Push…")) { self.confirmPush("push", branch: branch) }
            if local["isDefaultRef"].bool != true && remote["pr"]["state"].string != "open" {
                add(String(localized: "Create pull request…")) { self.confirmPush("create_pr", branch: branch) }
            }
        }
        if access != .unavailable {
            branchAction = add(String(localized: "Branches and worktrees…")) { self.chooseBranch() }
        }
        updateActions(access)
        sheet.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        if let popover = sheet.popoverPresentationController {
            // Using the whole table as the source leaves no room for actions on the cover.
            popover.sourceView = tableView
            popover.sourceRect = tableView.indexPathForSelectedRow.map(tableView.rectForRow(at:))
                ?? CGRect(x: tableView.bounds.midX, y: tableView.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = [.up, .down]
        }
        present(sheet, animated: true)
    }

    private func confirmPush(_ action: String, branch: String) {
        let request = action == "create_pr"
        let title = request ? String(localized: "Create a pull request for \(branch)?") : String(localized: "Push \(branch)?")
        let detail = request ? String(localized: "T3 Code will push the branch if needed and generate the description.") : ""
        confirm(title, detail, button: request ? String(localized: "Create pull request") : String(localized: "Push")) {
            self.runGitAction(action, branch: branch)
        }
    }

    private func confirm(_ title: String, _ message: String, button: String = String(localized: "Continue"), action: @escaping () -> Void) {
        let alert = paneConfirmation(title: [title, destination, visibleApprovalText(message)].joined(separator: "\n"))
        alert.addAction(
            UIAlertAction(title: button, style: .default) { [weak self, cwd] _ in
                if self?.cwd == cwd { action() }
            })
        present(alert, animated: true)
    }

    private func chooseBranch() {
        guard activity == nil, let socket = branchAccess.socket else { return }
        let picker = GitBranchViewController(
            rpc: rpc, cwd: cwd, destination: destination, projectRoot: threadID == nil ? nil : project?.workspaceRoot,
            currentBranch: branch, isRepo: local["isRepo"].bool == true
        ) { [weak self, cwd, threadID, branch] choice in
            guard let self else { return }
            let access = branchAccess
            guard access.socket == socket else {
                let reason = (access.error ?? RPCSubscription.changed).message
                let alert = paneConfirmation(title: reason + "\n" + destination, cancel: String(localized: "OK"))
                present(alert, animated: true)
                return
            }
            run(String(localized: "Changing checkout…")) {
                guard self.branchAccess.socket == socket, self.cwd.utf8.elementsEqual(cwd.utf8),
                      self.threadID == threadID, self.branch == branch else { throw RPCSubscription.changed }
                return try await self.changeCheckout(choice, threadID: threadID, socket: socket)
            }
        }
        presentPicker(picker)
    }

    private func changeCheckout(_ choice: GitBranchChoice, threadID: String?, socket: Int) async throws -> String {
        let original = cwd
        let root = project?.workspaceRoot ?? cwd
        let target: GitWorkspace
        switch choice {
        case .checkout(let name), .create(let name):
            let create = choice == .create(name)
            var input: JSON = ["cwd": .string(cwd), "refName": .string(name)]
            if create { input["switchRef"] = true }
            let result = try await rpc.call(create ? "vcs.createRef" : "vcs.switchRef", input, on: socket)
            guard original == cwd else { return String(localized: "The thread moved during checkout.") }
            return await recordBranch(result["refName"].string ?? name, threadID: threadID)
        case .worktree(let base, let branch):
            let created = try await rpc.call(
                "vcs.createWorktree",
                [
                    "cwd": .string(root), "refName": .string(base), "newRefName": .string(branch), "path": .null,
                ], on: socket)
            guard let path = created["worktree"]["path"].string, !path.isEmpty else { throw URLError(.cannotParseResponse) }
            target = GitWorkspace(branch: created["worktree"]["refName"].string ?? branch, worktreePath: path)
        case .projectRoot:
            let status = try await rpc.call("vcs.refreshStatus", ["cwd": .string(root), "localOnly": true], on: socket)
            target = GitWorkspace(branch: status["refName"].string, worktreePath: nil)
        case .move(let branch, let path):
            target = GitWorkspace(branch: branch, worktreePath: path == root ? nil : path)
        }
        let path = target.worktreePath ?? root
        guard let threadID, original.utf8.elementsEqual(cwd.utf8), self.threadID == threadID, branchAccess.socket == socket else {
            return String(localized: "The thread changed. Select \(path) again when the thread is idle.")
        }
        do {
            _ = try await rpc.call("orchestration.dispatchCommand", target.command(threadID: threadID), on: socket)
        } catch {
            return String(localized: "Could not move the thread to \(path). \(error.localizedDescription)")
        }
        if cwd == original { update(cwd: path) }
        return String(localized: "Using \(path)")
    }

    private func recordBranch(_ branch: String, threadID: String?) async -> String {
        if let threadID {
            do {
                try await ChatCommands(rpc: rpc).setBranch(threadID: threadID, branch: branch)
            } catch {
                return String(localized: "Switched to \(branch). The thread could not update. \(error.localizedDescription)")
            }
        }
        return String(localized: "Switched to \(branch)")
    }

    private func chooseFiles(_ operation: GitCommitOperation) {
        let files = (local["workingTree"]["files"].array ?? []).compactMap(GitCommitFile.init)
        guard !files.isEmpty, canWrite else { return }
        let access = branchAccess
        if operation == .request, local["isDefaultRef"].bool == true, access.socket == nil {
            reportFailure(access.error ?? RPCSubscription.changed)
            return
        }
        let draft = failedCommit?.branch == branch ? failedCommit?.draft : nil
        presentPicker(GitCommitViewController(
            destination: destination, branch: branch, files: files, operation: operation,
            isDefault: local["isDefaultRef"].bool == true, canCreateBranch: access.socket != nil, draft: draft
        ) { [weak self, cwd, branch] draft in
            guard let self, self.cwd.utf8.elementsEqual(cwd.utf8), canWrite, activity == nil else { return }
            failedCommit = (branch, draft)
            runGitAction(operation.rawValue, branch: branch, draft: draft)
        })
    }

    private func presentPicker(_ picker: UIViewController) {
        let nav = HorizontalNavigation(rootViewController: picker)
        (navigationController as? ThreadTools)?.placeSheet(nav)
        present(nav, animated: true)
    }

    private func runGitAction(_ action: String, branch: String?, draft: GitCommitDraft? = nil) {
        var input: JSON = ["cwd": .string(cwd), "action": .string(action), "actionId": .string(UUID().uuidString)]
        if let branch { input["expectedBranch"] = .string(branch) }
        if let threadID { input["threadId"] = .string(threadID) }
        if let draft {
            input["featureBranch"] = .bool(draft.newBranch)
            if let paths = draft.filePaths { input["filePaths"] = paths }
            if !draft.message.isEmpty { input["commitMessage"] = .string(draft.message) }
        }
        // A draft can receive its thread ID while this operation is running.
        run(String(localized: "Working…")) { [cwd, threadID] in
            let progress = try await self.rpc.stream("git.runStackedAction", input)
            // The server links the pull request to the thread after the final progress event.
            var outcome: String?
            for try await event in progress {
                switch event["kind"].string {
                case "phase_started":
                    self.activity = event["label"].string ?? self.activity
                    self.render()
                case "action_failed":
                    outcome = event["message"].string ?? String(localized: "Git action failed")
                    if self.cwd.utf8.elementsEqual(cwd.utf8), let name = event["createdBranch"].string, var draft {
                        draft.newBranch = false
                        self.failedCommit = (name, draft)
                        _ = await self.recordBranch(name, threadID: threadID)
                    }
                case "action_finished":
                    let toast = event["result"]["toast"]
                    outcome = [toast["title"].string, toast["description"].string].compactMap { $0 }.joined(separator: "\n")
                    guard self.cwd.utf8.elementsEqual(cwd.utf8) else { continue }
                    if draft != nil { self.failedCommit = nil }
                    if let name = event["result"]["branch"]["name"].string {
                        let note = await self.recordBranch(name, threadID: threadID)
                        outcome = [outcome, note].compactMap { $0 }.joined(separator: "\n")
                    }
                default: break
                }
            }
            return outcome ?? String(localized: "Connection closed. Check the repository before trying again.")
        }
    }

    private func run(_ label: String, operation: @escaping () async throws -> String) {
        guard canWrite, activity == nil else { return }
        activity = label
        result = nil
        render()
        Task { [cwd] in
            let message: String
            do { message = try await operation() }
            catch { message = (error as? RPCError)?.detail["detail"].string ?? error.localizedDescription }
            activity = nil
            guard self.cwd.utf8.elementsEqual(cwd.utf8) else { render(); return }
            result = message
            render()
            refresh()
        }
    }
}
