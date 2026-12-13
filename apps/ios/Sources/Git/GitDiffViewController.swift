import UIKit

struct GitDiffBookmark: Codable, Sendable {
    struct Position: Codable, Sendable {
        let line: Int
        let deletion: Bool
        // A Find result stays centered even if the reader reopens at a different height.
        let fraction: CGFloat?
    }

    struct Text: Codable, Sendable {
        let digest: Data
        let offset: Int
        let distance: CGFloat?
    }

    struct Version: Codable, Sendable {
        let sha: String
        let path: String
    }

    let directory: String
    let repository: String
    let branch: String
    let page: GitReviewViewController.Page
    let path: String
    let baseRef: String?
    var version: Version?
    var ignoreWhitespace = false
    var expanded: Bool?
    var text: Text?
    var position: Position?
    var horizontalOffset: CGFloat?

    func readingPosition(in files: [GitPatch]) -> (row: Int, fraction: CGFloat?)? {
        guard let position, files.count == 1, let file = files.first, !file.isPartial,
              file.path.utf8.elementsEqual((version?.path ?? path).utf8),
              let row = file.lines.firstIndex(where: {
                  $0.number == position.line && ($0.kind == .deletion) == position.deletion
              }) else { return nil }
        return (row, position.fraction)
    }
}

final class GitDiffViewController: UIViewController, UITableViewDataSource, UITableViewDelegate {
    private let columns = DiffColumns()
    var tableView: UITableView { columns.table }
    private var scrolling: Bool {
        if let text = activeText?.text { return text.isDragging || text.isDecelerating }
        return tableView.isDragging || tableView.isDecelerating || columns.isDragging || columns.isDecelerating
    }

    var revisionLabel: String?
    var versions: [GitFileVersion] = []
    var comparesStaging = false
    var onVersionMismatch: (() -> Void)?
    var onCoverageChange: ((GitPatch.Coverage) -> Void)?
    struct Options: Sendable {
        var ignoreWhitespace = false
        var expanded = false
    }
    var review: DiffReview?
    var onQuote: ((String) -> Void)?
    private var canQuote: Bool { review != nil || onQuote != nil }
    var comments: ReviewDiffComments?
    private var canSelectLines: Bool { comments?.ranges ?? canQuote }
    var initialRow: ((GitPatch) -> Int?)?
    var workspace: WorkspaceFiles?
    var liveSource: (directory: String, staged: Bool)?
    var workingPath: String?
    var isWorkingTree: Bool { liveSource?.staged == false }
    var openStaged: (() -> Void)?
    private var hasStagedChanges: Bool { liveTree?.staged == true }
    private var liveTree: WorkspaceFiles.WorkingTree?
    var liveBranch: String? { liveTree?.branch }
    private var subscription: Task<Void, Never>?
    private var fileWatch: Task<Void, Never>?
    private var connection: Task<Void, Never>?
    private var fileWatchStopped = false
    private(set) var notLive = false
    private var needsRefresh = false
    private let load: @Sendable (Options) async throws -> [GitPatch]
    private let canIgnoreWhitespace: Bool
    private var filter = Options()
    private var bookmark: GitDiffBookmark?
    var textSearch: FindBar.Input?
    private weak var activeText: GitTextReader?

    private var changedBranch: Bool {
        guard let liveTree, let bookmark else { return false }
        return liveTree.branch?.utf8.elementsEqual(bookmark.branch.utf8) != true
    }

    func setBookmark(_ location: GitDiffBookmark) {
        bookmark = location
        filter = Options(ignoreWhitespace: location.ignoreWhitespace, expanded: location.expanded == true)
    }

    var restorationLocation: GitDiffBookmark? {
        guard var saved = bookmark, !changedBranch else { return nil }
        saved.ignoreWhitespace = filter.ignoreWhitespace
        saved.expanded = filter.expanded ? true : nil
        guard let file = files.first else { return saved }
        guard files.count == 1, !file.isPartial, file.path.utf8.elementsEqual((saved.version?.path ?? saved.path).utf8) else { return nil }
        saved.horizontalOffset = columns.contentOffset.x > 0 ? columns.contentOffset.x : nil
        if let search = columns.search, search.following, let hit = search.hit,
           file.lines.indices.contains(hit.path.row), let number = file.lines[hit.path.row].number,
           tableView.rectForRow(at: hit.path).height <= tableView.bounds.inset(by: tableView.adjustedContentInset).height {
            saved.position = .init(line: number, deletion: file.lines[hit.path.row].kind == .deletion, fraction: nil)
            return saved
        }
        saved.position = columns.readingPosition.flatMap { anchor in
            guard file.lines.indices.contains(anchor.index.row),
                  let row = file.lines[anchor.index.row...].first(where: { $0.number != nil }),
                  let number = row.number else { return nil }
            return .init(line: number, deletion: row.kind == .deletion, fraction: anchor.fraction)
        }
        return saved
    }

    private func rememberDiff() {
        if bookmark != nil { rememberToolPosition() }
    }

    private(set) var task: Task<Void, Never>?
    private var highlights: Task<Void, Never>?
    private var reviewTask: Task<Void, Never>?
    private var files: [GitPatch] = [] {
        willSet { columns.search?.invalidateFoundResults() }
        didSet { columns.usesReadingWindow = !files.isEmpty }
    }
    private var revision = 0
    private lazy var fonts = GitLineCell.Fonts(traitCollection.preferredContentSizeCategory)
    private var selectionPrompt: String?
    private var selectingLines: Bool { selectionPrompt != nil }
    private var rangeStart: IndexPath?
    private lazy var options: UIBarButtonItem = {
        let menu = UIMenu(children: [
            UIDeferredMenuElement.uncached { [weak self] finish in finish(self?.menuActions() ?? []) }
        ])
        let item = UIBarButtonItem(image: UIImage(systemName: "list.bullet"), menu: menu)
        item.accessibilityLabel = String(localized: "Diff options")
        return item
    }()
    private lazy var cancelRange = UIBarButtonItem(title: String(localized: "Cancel"), primaryAction: UIAction {
        [weak self] _ in self?.endSelection()
    })

    convenience init(title: String, load: @escaping @Sendable () async throws -> [GitPatch]) {
        self.init(title: title, canIgnoreWhitespace: false) { _ in try await load() }
    }

    init(title: String, canIgnoreWhitespace: Bool = true, fetch: @escaping @Sendable (Options) async throws -> [GitPatch]) {
        self.load = fetch
        self.canIgnoreWhitespace = canIgnoreWhitespace
        super.init(nibName: nil, bundle: nil)
        self.title = title
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    deinit {
        subscription?.cancel()
        fileWatch?.cancel()
        connection?.cancel()
        reviewTask?.cancel()
        task?.cancel()
        highlights?.cancel()
    }

    override func loadView() { view = columns }

    override func viewDidLoad() {
        super.viewDidLoad()
        navigationItem.largeTitleDisplayMode = .never
        columns.delegate = self
        tableView.delegate = self
        tableView.dataSource = self
        tableView.contentInsetAdjustmentBehavior = .always
        // The bottom corners of a floating review sheet can cover the last line number.
        tableView.contentInset.bottom = 32
        setContentScrollView(tableView)
        tableView.backgroundColor = .appBackground
        tableView.separatorStyle = .none
        tableView.estimatedRowHeight = fonts.estimatedHeight
        tableView.sectionHeaderTopPadding = 0
        tableView.estimatedSectionHeaderHeight = 44
        tableView.register(GitFileHeader.self, forHeaderFooterViewReuseIdentifier: "file")
        tableView.register(GitLineCell.self, forCellReuseIdentifier: "line")
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: GitDiffViewController, _) in
            self.updateFonts()
        }
        for name in GitLineCell.styleChanges {
            NotificationCenter.default.addObserver(self, selector: #selector(updateFonts), name: name, object: nil)
        }
        if liveSource != nil {
            tableView.refreshControl = UIRefreshControl()
            tableView.refreshControl?.addTarget(self, action: #selector(fetch), for: .valueChanged)
        } else { fetch() }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        columns.navigation = navigationController
        observe()
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        updateFonts()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        highlightVisibleLines()
        restoreText()
    }

    // The formatted and text views share one subscription and the same file selection.
    func observe(_ reader: GitTextReader? = nil) {
        activeText = reader
        guard let liveSource, subscription == nil else { return }
        guard let workspace else { fetch(); return }
        if files.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        liveTree = nil
        connection = Task { [weak self, rpc = workspace.rpc] in
            for await status in await rpc.statusUpdates(connect: false) {
                guard !Task.isCancelled else { return }
                if status != .connected {
                    self?.liveTree = nil
                    self?.fileWatchStopped = self?.fileWatch != nil
                    self?.updateLiveStatus()
                }
            }
        }
        if !liveSource.staged, let path = workingPath {
            fileWatch = Task { [weak self, rpc = workspace.rpc, cwd = workspace.cwd] in
                let input: JSON = ["cwd": .string(cwd), "relativePath": .string(path)]
                do {
                    for try await _ in try await rpc.stream("subscribeProjectFile", input) {
                        guard !Task.isCancelled, let self else { return }
                        fileWatchStopped = false
                        // If Git arrived first, a same-size edit could predate this first file event.
                        if liveTree != nil { changed() }
                    }
                } catch { /* Keep the Git subscription and allow a manual retry. */ }
                guard !Task.isCancelled, let self else { return }
                fileWatchStopped = true
                updateLiveStatus()
            }
        }
        subscription = workspace.observeWorkingTree(in: liveSource.directory) { [weak self] tree in
            guard let self else { return }
            liveTree = tree
            if tree == nil { updateLiveStatus() }
            changed()
        }
    }

    private func updateLiveStatus() {
        guard liveSource != nil, workspace != nil else { return }
        let stopped = liveTree == nil || fileWatchStopped
        guard notLive != stopped else { return }
        notLive = stopped
        navigationItem.title = stopped ? String(localized: "Not live") + " · " + (title ?? "") : title
        activeText?.updateTitle()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        highlights?.cancel()
        highlights = nil
        if let next = navigationController?.topViewController as? GitTextReader, next.diff === self { return }
        stopObserving()
    }

    func stopObserving(_ reader: GitTextReader? = nil) {
        guard activeText === reader else { return }
        activeText = nil
        subscription?.cancel()
        subscription = nil
        fileWatch?.cancel()
        fileWatch = nil
        connection?.cancel()
        connection = nil
        fileWatchStopped = false
        needsRefresh = false
        if liveSource != nil, task != nil {
            task?.cancel()
            task = nil
            tableView.isUserInteractionEnabled = true
            navigationItem.rightBarButtonItem?.isEnabled = true
            tableView.refreshControl?.endRefreshing()
        }
    }

    private func changed() {
        needsRefresh = true
        refreshIfNeeded()
    }

    func refreshIfNeeded() {
        guard needsRefresh, task == nil, !selectingLines, !scrolling else { return }
        loadPatch(automatic: true)
    }

    @objc private func updateFonts() {
        // Changing Wrap in a different pane must not lay out a detached table.
        guard tableView.window != nil else { return }
        let next = GitLineCell.Fonts(traitCollection.preferredContentSizeCategory)
        guard next != fonts || columns.wraps != ReadingPreferences().wrapsCode else { return }
        highlights?.cancel()
        fonts = next
        tableView.estimatedRowHeight = fonts.estimatedHeight
        columns.reloadStyle()
    }

    private func setDiffAction(_ item: UIBarButtonItem?) {
        let owner: UIViewController = (parent as? GitCommitReview) ?? self
        owner.navigationItem.rightBarButtonItem = item
        // A restored diff can finish loading after the navigation bar's last layout.
        (navigationController as? ThreadTools)?.updateCloseButton()
    }

    @objc func fetch() {
        if notLive, workspace != nil, liveSource != nil {
            let reader = activeText
            stopObserving(reader)
            observe(reader)
        } else { loadPatch(automatic: false) }
    }

    private func loadPatch(automatic: Bool) {
        needsRefresh = false
        reviewTask?.cancel()
        revision &+= 1
        endSelection()
        if files.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        if !automatic {
            tableView.isUserInteractionEnabled = false
            navigationItem.rightBarButtonItem?.isEnabled = false
        }
        task?.cancel()
        task = Task { [weak self, load, filter] in
            guard !Task.isCancelled else { return }
            // Git and the file watch can both report before the request starts.
            self?.needsRefresh = false
            defer { if !Task.isCancelled { self?.refreshIfNeeded() } }
            do {
                // The nonisolated loader parses patches away from the main actor.
                let files = try await load(filter)
                let reader = self?.activeText
                let content: GitTextReader.Content?
                if let reader, files.count == 1, let file = files.first {
                    content = await GitTextReader.prepare(file, replacing: reader.digest, font: reader.outputFont)
                } else { content = nil }
                guard let self, !Task.isCancelled else { return }
                task = nil
                tableView.refreshControl?.endRefreshing()
                tableView.isUserInteractionEnabled = true
                if activeText !== reader || (automatic && scrolling) {
                    needsRefresh = true
                    return
                }
                let anchor = columns.readingPosition
                let x = bookmark?.horizontalOffset ?? columns.contentOffset.x
                let previous = self.files
                func updated(_ path: IndexPath) -> IndexPath? {
                    guard previous.indices.contains(path.section),
                          previous[path.section].lines.indices.contains(path.row) else { return nil }
                    let file = previous[path.section]
                    // The staged and working patches can have the same name.
                    let same = files.indices.contains(path.section) && files[path.section].path == file.path
                    guard let section = same ? path.section : files.firstIndex(where: { $0.path == file.path }),
                          let row = files[section].row(matching: file.lines[path.row], near: path.row) else { return nil }
                    return IndexPath(row: row, section: section)
                }
                let selected = columns.search?.hit.flatMap { hit in
                    updated(hit.path).map { GitDiffFind.Hit(path: $0, range: hit.range) }
                }
                let following = columns.search?.following == true
                highlights?.cancel()
                self.files = files
                if !files.isEmpty { onCoverageChange?(.preview(files)) }
                columns.reset()
                refreshComments()
                tableView.reloadData()
                if let anchor, let index = updated(anchor.index) {
                    columns.restore(index, fraction: anchor.fraction)
                } else if let file = files.first, let row = initialRow?(file), file.lines.indices.contains(row) {
                    tableView.scrollToRow(at: IndexPath(row: row, section: 0), at: .middle, animated: false)
                } else if let position = bookmark?.readingPosition(in: files) {
                    columns.restore(IndexPath(row: position.row, section: 0), fraction: position.fraction)
                }
                if x > 0, x.isFinite, !columns.wraps, !files.isEmpty {
                    tableView.layoutIfNeeded()
                    columns.contentOffset.x = min(x, max(0, columns.contentSize.width - columns.bounds.width))
                }
                bookmark?.horizontalOffset = nil
                bookmark?.position = nil
                initialRow = nil
                if let search = columns.search, !search.isHidden {
                    search.reload(files, keeping: selected, follow: following)
                }
                if files.isEmpty {
                    bookmark?.text = nil
                    var empty = UIContentUnavailableConfiguration.empty()
                    if liveSource?.staged == true {
                        empty.text = String(localized: "No staged changes")
                        empty.secondaryText = (bookmark?.path ?? title).map(visibleApprovalText)
                    } else { empty.text = String(localized: "No changes to show") }
                    if hasStagedChanges, let openStaged {
                        empty.button.title = String(localized: "Staged changes")
                        empty.buttonProperties.primaryAction = UIAction { _ in openStaged() }
                    }
                    contentUnavailableConfiguration = empty
                } else {
                    contentUnavailableConfiguration = nil
                }
                options.isEnabled = true
                setDiffAction(options)
                updateLiveStatus()
                if let reader {
                    reader.refresh(files, branchChanged: changedBranch, content: content)
                } else {
                    restoreText()
                    rememberDiff()
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                task = nil
                tableView.refreshControl?.endRefreshing()
                tableView.isUserInteractionEnabled = true
                highlights?.cancel()
                files = []
                columns.search?.close()
                columns.reset()
                tableView.reloadData()
                setDiffAction(nil)
                activeText?.unavailable(String(localized: "Could not load changes"), reason: error.localizedDescription)
                if error is GitCommitFile.Changed, let onVersionMismatch {
                    onVersionMismatch()
                    return
                }
                var config = UIContentUnavailableConfiguration.empty()
                config.text = String(localized: "Could not load changes")
                config.secondaryText = error.localizedDescription
                config.button.title = String(localized: "Try again")
                config.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.fetch() }
                contentUnavailableConfiguration = config
            }
        }
    }

    override var keyCommands: [UIKeyCommand]? {
        guard !files.isEmpty else { return nil }
        return [UIKeyCommand(input: "f", modifierFlags: .command, action: #selector(findInPatch))]
    }

    @objc func findInPatch() {
        guard !files.isEmpty else { return }
        if files.count == 1, let file = files.first, !file.isPartial, let source = file.textForLongLines,
           navigationController != nil {
            showText(source, lines: file.lines, title: file.path, revision: revisionLabel, find: true)
        } else {
            columns.find(in: files)
            columns.search?.onReveal = { [weak self] in self?.rememberDiff() }
        }
    }

    private func menuActions() -> [UIMenuElement] {
        var actions: [UIMenuElement] = []
        if notLive {
            actions.append(UIAction(title: String(localized: "Retry live updates"), image: UIImage(systemName: "arrow.clockwise")) {
                [weak self] _ in self?.fetch()
            })
        }
        if let close = navigationItem.leftBarButtonItem, close.isHidden, let action = close.primaryAction {
            actions.append(action)
        }
        if !files.isEmpty {
            actions.append(UIAction(title: String(localized: "Find"), image: UIImage(systemName: "magnifyingglass")) {
                [weak self] _ in self?.findInPatch()
            })
        }
        if let file = files.first, files.count == 1, !versions.isEmpty || file.textForLongLines != nil {
            var choices = versionActions(for: file)
            if canOpen(file) {
                choices.append(UIAction(title: String(localized: "Open working file"), image: UIImage(systemName: "doc")) {
                    [weak self] _ in
                    guard let self else { return }
                    open(file, line: visibleLine(in: 0))
                })
            }
            if !choices.isEmpty { actions.append(UIMenu(options: .displayInline, children: choices)) }
        }
        if canSelectLines, files.contains(where: { $0.lines.contains { $0.number != nil } }) {
            actions.append(selectLines())
        }
        if !files.isEmpty { actions.append(ReadingPreferences.wrappingAction) }
        if canIgnoreWhitespace {
            actions.append(
                UIAction(title: String(localized: "Ignore whitespace"), state: filter.ignoreWhitespace ? .on : .off) {
                    [weak self] _ in
                    self?.filter.ignoreWhitespace.toggle()
                    self?.fetch()
                })
        }
        if hasStagedChanges, let openStaged {
            actions.append(UIAction(title: String(localized: "Staged changes")) { _ in openStaged() })
        }
        if !files.isEmpty, files.first?.isSource != true {
            actions.append(
                UIMenu(title: String(localized: "Jump to change"), options: .displayInline, children: jumpActions()))
        }
        return actions
    }

    private func jumpActions() -> [UIMenuElement] {
        func jump(_ title: String, _ section: Int, _ row: Int) -> UIAction {
            UIAction(title: title) { [weak self] _ in
                guard let self, files.indices.contains(section), files[section].lines.indices.contains(row) else { return }
                columns.jump(to: IndexPath(row: row, section: section))
            }
        }
        if files.count == 1 {
            let lines = files[0].lines
            let hunks = lines.indices.filter { lines[$0].kind == .header }
            var changes = [UIMenuElement]()
            if hunks.count <= 100 {
                changes = hunks.map { jump(String(lines[$0].text), 0, $0) }
            } else {
                // Build actions for one group at a time on generated files.
                for start in stride(from: 0, to: hunks.count, by: 100) {
                    let end = min(hunks.count, start + 100)
                    let group = UIDeferredMenuElement { finish in
                        finish(hunks[start..<end].map { jump(String(lines[$0].text), 0, $0) })
                    }
                    changes.append(UIMenu(title: "\(start + 1)–\(end)", children: [group]))
                }
            }
            if lines.count > 100 {
                if let first = lines.firstIndex(where: { $0.kind == .addition }), first > 20 {
                    changes.insert(jump(String(localized: "First addition"), 0, first), at: 0)
                }
                if let last = lines.lastIndex(where: { $0.kind == .addition || $0.kind == .deletion }) {
                    changes.append(jump(String(localized: "Last change"), 0, last))
                }
            }
            if !changes.isEmpty { return changes }
        }
        return files.enumerated().map { jump(comparesStaging ? stagingLabel($0) : $1.path, $0, 0) }
    }

    private func stagingLabel(_ index: Int) -> String {
        index == 0 ? String(localized: "Staged changes") : String(localized: "Working files")
    }

    func numberOfSections(in tableView: UITableView) -> Int { files.count }
    func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        files[section].lines.count
    }

    func tableView(_ tableView: UITableView, viewForHeaderInSection section: Int) -> UIView? {
        let header = tableView.dequeueReusableHeaderFooterView(withIdentifier: "file") as! GitFileHeader
        configure(header, section: section)
        return header
    }

    private func stagingAction(for file: GitPatch) -> UIAction? {
        guard !selectingLines, files.count == 1, file.previousPath == nil, let liveSource,
              let bookmark, bookmark.page.live, bookmark.path.utf8.elementsEqual(file.path.utf8),
              let git = navigationController?.viewControllers.reversed().first(where: { $0 is GitViewController }) as? GitViewController,
              git.stagingSocket(for: bookmark, from: self) != nil else { return nil }
        let title = liveSource.staged ? String(localized: "Unstage…")
            : hasStagedChanges ? String(localized: "Staging…") : String(localized: "Stage…")
        return UIAction(title: title, identifier: .init("git.staging")) { [weak self, weak git] action in
            guard let self, let git, let sender = action.sender as? UIButton else { return }
            git.reviewStaging(bookmark, from: self, sender: sender)
        }
    }

    private func configure(_ header: GitFileHeader, section: Int) {
        let file = files[section]
        let version = versions.first { $0.matches(file) }
        let action = file.textForLongLines != nil ? String(localized: "View as text") :
            version?.title ?? (canOpen(file) ? String(localized: "Open working file") : nil)
        let revision = comparesStaging ? stagingLabel(section) : revisionLabel
        header.display(file, revision: revision,
                       openTitle: selectingLines ? nil : action, instruction: selectionPrompt, staging: stagingAction(for: file),
                       showFullPath: parent is GitCommitReview, size: traitCollection.preferredContentSizeCategory) {
            [weak self, weak header] in
            guard let self, files.indices.contains(section) else { return }
            if files[section].canExpand {
                header?.loading()
                filter.expanded = true
                fetch()
                return
            }
            if let text = files[section].textForLongLines {
                let file = files[section]
                showText(text, lines: file.lines, title: file.path, revision: revision, partial: file.isPartial)
            } else if let version, version.matches(files[section]) {
                show(version, line: visibleLine(in: section, parent: version.parent))
            } else {
                open(files[section], line: visibleLine(in: section))
            }
        }
    }

    func textReader(_ text: Substring, lines: [GitPatch.Line]) -> GitTextReader {
        let reader = GitTextReader()
        reader.workspace = workspace
        // Before the push, TextKit otherwise wraps a long line one character at a time.
        reader.text.bounds.size.width = view.bounds.width
        reader.display(GitTextReader.format(text, lines: lines, font: reader.outputFont))
        if let search = columns.search, !search.isHidden, search.searchQuery() != nil {
            reader.find.show(restoring: search.input)
        } else if let textSearch {
            reader.find.show(restoring: textSearch)
        }
        return reader
    }

    private func restoreText() {
        guard let saved = bookmark?.text, viewIfLoaded?.window != nil, navigationController?.topViewController === self,
              let file = files.first else { return }
        bookmark?.text = nil
        guard let location = restorationLocation, let text = file.originalText else { return }
        showText(text, lines: file.lines, title: location.version?.path ?? location.path, revision: revisionLabel, restoring: saved)
    }

    private func showText(_ text: Substring, lines: [GitPatch.Line], title: String, revision: String?,
                          partial: Bool = false, find: Bool = false, excerpt: Bool = false,
                          restoring saved: GitDiffBookmark.Text? = nil) {
        let reader = textReader(text, lines: lines)
        reader.partial = partial
        let warning = partial ? String(localized: "Partial diff") :
            (excerpt && liveSource != nil ? String(localized: "Not live") : nil)
        reader.title = [warning, revision, visibleApprovalText(title)].compactMap { $0 }.joined(separator: " · ")
        if let source = navigationController?.topViewController?.navigationItem {
            if #available(iOS 26, *) { reader.navigationItem.attributedSubtitle = source.attributedSubtitle }
            else { reader.navigationItem.prompt = source.prompt }
        }
        reader.navigationItem.rightBarButtonItem = reader.searchButton
        guard let nav = navigationController else { return }
        reader.startFinding = find
        reader.parentDiff = self
        if !excerpt, files.count == 1 {
            reader.path = title
            if let saved { reader.restore(saved) }
        }
        nav.pushViewController(reader, animated: saved == nil)
        if !excerpt, !partial, files.count == 1, nav.topViewController === reader { onCoverageChange?(.opened) }
    }

    private func show(_ version: GitFileVersion, line: Int?) {
        let page = version.reader(at: line)
        page.workspace = workspace
        if var saved = bookmark {
            saved.version = .init(sha: version.sha, path: version.path)
            saved.ignoreWhitespace = filter.ignoreWhitespace
            saved.expanded = filter.expanded ? true : nil
            page.setBookmark(saved)
        }
        navigationController?.pushViewController(page, animated: true)
    }

    private func versionActions(for file: GitPatch, at line: GitPatch.Line? = nil) -> [UIAction] {
        versions.compactMap { version in
            guard version.matches(file) else { return nil }
            let number = version.parent ? line?.oldNumber : line?.newNumber
            if line != nil, number == nil { return nil }
            let action = UIAction(title: version.title, image: UIImage(systemName: "doc.text")) { [weak self, revision] _ in
                guard let self, self.revision == revision else { return }
                show(version, line: number ?? visibleLine(in: 0, parent: version.parent))
            }
            action.subtitle = String(version.sha.prefix(8)) + " · " + version.path
            return action
        }
    }

    private func canOpen(_ file: GitPatch) -> Bool {
        !file.isSource && liveSource?.staged != true && !file.isDeleted && !file.path.isEmpty
            && workspace?.environment.permissions.contains("filesystem:read") == true
    }

    private func visibleLine(in section: Int, parent: Bool = false) -> Int? {
        let top = tableView.headerView(forSection: section)?.frame.maxY ?? tableView.bounds.minY
        let bottom = tableView.bounds.maxY - tableView.adjustedContentInset.bottom
        var context: Int?
        var change: Int?
        let match = columns.search?.hit?.path
        for index in tableView.indexPathsForVisibleRows ?? [] where index.section == section {
            let rect = tableView.rectForRow(at: index)
            guard rect.maxY > top, rect.minY < bottom else { continue }
            let line = files[section].lines[index.row]
            let number = parent ? line.oldNumber : line.newNumber
            if index == match, let number { return number }
            if line.kind == .context {
                context = context ?? number
            } else {
                change = change ?? number
            }
        }
        return change ?? context
    }

    private func open(_ file: GitPatch, line: Int?) {
        guard let workspace, canOpen(file) else { return }
        // Git reports paths from the repository root. Files uses the chat's checkout.
        if let chat = (navigationController as? ThreadTools)?.activeSource,
           chat.rpc === workspace.rpc, chat.environment.id == workspace.environment.id,
           let path = CheckoutPath.relative(file.path, from: workspace.cwd, in: chat.cwd) {
            WorkspaceFiles(rpc: chat.rpc, environment: chat.environment, cwd: chat.cwd)
                .open(path: path, line: line, from: self)
        } else {
            workspace.open(path: file.path, line: line, from: self)
        }
    }

    func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "line", for: indexPath) as! GitLineCell
        cell.display(files[indexPath.section].lines[indexPath.row], fonts: fonts, columns: columns)
        if let hit = columns.search?.hit, hit.path == indexPath { cell.showMatch(hit.range) }
        configureSelection(cell, at: indexPath)
        return cell
    }

    private func configureSelection(_ cell: UITableViewCell, at indexPath: IndexPath) {
        let canComment = canComment(at: indexPath)
        let anchor = rangeStart == indexPath
        cell.selectionStyle = canComment ? .default : .none
        cell.contentView.backgroundColor = anchor ? view.tintColor.withAlphaComponent(0.28) : nil
        cell.accessibilityTraits = anchor ? [.selected, .button] : canComment ? .button : .staticText
        cell.accessibilityHint = canComment ? selectionPrompt ?? String(localized: "Add review comment") : nil
    }

    // Keep syntax work off the scrolling path. The plain and highlighted lines use the same font.
    func tableView(_ tableView: UITableView, willDisplay cell: UITableViewCell, forRowAt indexPath: IndexPath) {
        (cell as? GitLineCell)?.alignCode()
        highlightVisibleLines()
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        columns.search?.following = false
        highlights?.cancel()
        highlights = nil
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { highlightVisibleLines(); rememberDiff(); refreshIfNeeded() }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { highlightVisibleLines(); rememberDiff(); refreshIfNeeded() }
    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) { highlightVisibleLines(); rememberDiff() }

    private func highlightVisibleLines() {
        guard !scrolling else { return }
        highlights?.cancel()
        highlights = Task { [weak self] in
            await Task.yield()
            guard let self, !Task.isCancelled, tableView.window != nil else { return }
            for index in tableView.indexPathsForVisibleRows ?? [] {
                guard !Task.isCancelled, tableView.window != nil else { return }
                guard let cell = tableView.cellForRow(at: index) as? GitLineCell, cell.needsHighlight else { continue }
                let file = files[index.section]
                await cell.highlight((file.path as NSString).pathExtension, comparison: file.comparison(at: index.row))
            }
        }
    }

    private func canComment(at indexPath: IndexPath) -> Bool {
        (comments != nil || canQuote) && (files[indexPath.section].lines[indexPath.row].number ?? 0) > 0
    }

    func tableView(_ tableView: UITableView, willSelectRowAt indexPath: IndexPath) -> IndexPath? {
        canComment(at: indexPath) ? indexPath : nil
    }

    func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard canComment(at: indexPath) else { return }
        let file = files[indexPath.section]
        if !selectingLines { comment(file, row: indexPath.row); return }
        guard let rangeStart else { beginSelection(at: indexPath); return }
        guard rangeStart.section == indexPath.section else {
            prompt(String(localized: "Choose a line in the same file."))
            return
        }
        if comments != nil || review != nil {
            comment(file, row: indexPath.row, through: rangeStart.row)
            return
        }
        if rangeStart == indexPath {
            endSelection()
            comment(file, row: indexPath.row)
            return
        }
        guard let excerpt = file.excerpt(from: rangeStart.row, through: indexPath.row) else {
            prompt(String(localized: "Select fewer lines to fit the context limit."))
            return
        }
        endSelection()
        let longest = excerpt.diff.matches(of: #/`+/#).map { $0.output.count }.max() ?? 0
        let fence = String(repeating: "`", count: max(3, longest + 1))
        addToMessage(title: excerpt.location, preview: excerpt.diff,
                     quote: "\(excerpt.location)\n\(fence)diff\n\(excerpt.diff)\n\(fence)\n\n")
    }

    private func selectLines(start: IndexPath? = nil) -> UIAction {
        UIAction(title: String(localized: "Select lines"), image: UIImage(systemName: "text.line.first.and.arrowtriangle.forward")) {
            [weak self, revision] _ in
            guard let self, self.revision == revision else { return }
            beginSelection(at: start)
        }
    }

    private func beginSelection(at index: IndexPath?) {
        guard task == nil, canSelectLines else { return }
        rangeStart = index
        setDiffAction(cancelRange)
        if let index, let number = files[index.section].lines[index.row].number {
            prompt(String(localized: "First line \(number). Tap the last line."))
        } else { prompt(String(localized: "Tap the first line.")) }
    }

    private func endSelection() {
        guard selectingLines else { return }
        rangeStart = nil
        setDiffAction(options)
        prompt(nil)
        refreshIfNeeded()
    }

    private func prompt(_ message: String?) {
        selectionPrompt = message
        let rows = tableView.indexPathsForVisibleRows ?? []
        for section in Set(rows.map(\.section)) {
            if let header = tableView.headerView(forSection: section) as? GitFileHeader {
                configure(header, section: section)
            }
        }
        for row in rows {
            if let cell = tableView.cellForRow(at: row) { configureSelection(cell, at: row) }
        }
        UIView.performWithoutAnimation { tableView.performBatchUpdates(nil) }
        if let message { UIAccessibility.post(notification: .announcement, argument: message) }
    }

    private func comment(_ file: GitPatch, row: Int, through start: Int? = nil) {
        if let comments {
            guard let draft = comments.draft(file, row: row, through: start) else {
                let message = String(localized: "Choose a line in the same block of changes.")
                if selectingLines { prompt(message) } else { reportFailure(RPCError(message)) }
                return
            }
            endSelection()
            comments.edit(self, draft)
            return
        }
        if review != nil {
            addReview(file, from: start ?? row, through: row)
            return
        }
        let line = file.lines[row]
        addToMessage(title: file.location(for: line), preview: String(line.text), quote: file.quote(line))
    }

    private var reviewChat: ChatController? {
        guard let checkout = review?.checkout, navigationController?.topViewController === self,
              let chat = (navigationController as? ThreadTools)?.activeSource,
              chat.canCompose, chat.thread?.archivedAt == nil, chat.environment.id == checkout.machine,
              chat.cwd.utf8.elementsEqual(checkout.directory.utf8),
              (chat.thread?.branch ?? "").utf8.elementsEqual((checkout.threadBranch ?? "").utf8) else { return nil }
        return chat
    }

    private func refreshComments() {
        guard isWorkingTree, let review, let chat = reviewChat, let refs = chat.composer.reviewReferences,
              refs.contains(where: review.matches) else { return }
        reviewTask = Task { [weak self, weak chat, files, rpc = chat.rpc] in
            let updates = await review.relocated(refs, in: files)
            guard !updates.isEmpty, !Task.isCancelled,
                  let status = try? await rpc.call("vcs.refreshStatus", [
                    "cwd": .string(review.checkout.repository), "localOnly": true,
                  ]), review.checkout.matches(status), !Task.isCancelled,
                  let self, let chat, reviewChat === chat else { return }
            chat.composer.relocateReviews(updates, matching: refs)
        }
    }

    private func addReview(_ file: GitPatch, from first: Int, through last: Int, immediately: Bool = false) {
        guard let review, let chat = reviewChat, task == nil else { return }
        guard let record = review.record(file, from: first, through: last) else {
            let message = String(localized: "Select fewer lines to fit the context limit.")
            if selectingLines { prompt(message) } else { reportFailure(RPCError(message)) }
            return
        }
        endSelection()
        reviewTask?.cancel()
        reviewTask = Task { [weak self, weak chat] in
            let origin = await review.origin(of: record, in: file)
            guard !Task.isCancelled, let self, let chat, reviewChat === chat, presentedViewController == nil else { return }
            presentReview(record, checkout: origin, in: chat, immediately: immediately)
        }
    }

    private func presentReview(_ record: JSON, checkout: DiffReview.Origin?, in chat: ChatController, immediately: Bool) {
        let insert = chat.composer.reviewInsertion(record, checkout: checkout)
        let finish = { [weak self, weak chat] in
            guard let self, let chat, reviewChat === chat else { return }
            (navigationController?.parent as? ToolPane)?.showThread()
            chat.focusComposerIfVisible()
        }
        if immediately {
            do { try insert(""); finish() }
            catch { reportFailure(error) }
            return
        }
        let sheet = CitationViewController(review: record, adding: true)
        sheet.saveComment = { [weak self, weak chat, revision] note in
            guard let self, let chat, self.revision == revision, reviewChat === chat else { throw WorkspaceError.unavailable }
            try insert(note)
        }
        sheet.didSave = finish
        let nav = UINavigationController(rootViewController: sheet)
        (navigationController as? ThreadTools)?.placeSheet(nav)
        present(nav, animated: true)
    }

    private func addToMessage(title: String, preview: String, quote: String) {
        guard let onQuote else { return }
        let message = preview.prefix(441).count > 440
            ? String(preview.prefix(215)) + "\n…\n" + preview.suffix(215) : preview
        let form = PaneTextForm(title, message: message, placeholder: String(localized: "Comment"),
                                action: String(localized: "Add to message")) { note in
            onQuote(quote + (note.isEmpty ? "" : note + "\n\n"))
        }
        form.isValid = { _ in true }
        presentWorkspaceSheet(form)
    }

    func tableView(
        _ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
        point: CGPoint
    ) -> UIContextMenuConfiguration? {
        let file = files[indexPath.section]
        let line = file.lines[indexPath.row]
        let allowComment = canComment(at: indexPath)
        if selectingLines { return nil }
        let select = allowComment && canSelectLines ? selectLines(start: indexPath) : nil
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self, revision] _ in
            var actions = [
                UIAction(title: String(localized: "Copy line"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = String(line.text)
                }
            ]
            if line.shortened {
                actions.insert(UIAction(title: String(localized: "Show full line"), image: UIImage(systemName: "text.alignleft")) { [weak self] _ in
                    guard let self, self.revision == revision else { return }
                    let context = comparesStaging ? stagingLabel(indexPath.section) : revisionLabel
                    showText(line.text, lines: [line], title: file.location(for: line), revision: context, excerpt: true)
                }, at: 0)
            }
            if allowComment {
                actions.insert(
                    UIAction(title: String(localized: "Add review comment"), image: UIImage(systemName: "bubble.left")) {
                        [weak self] _ in
                        guard self?.revision == revision else { return }
                        self?.comment(file, row: indexPath.row)
                    }, at: 0)
            }
            if let select { actions.insert(select, at: 1) }
            actions.append(contentsOf: self?.versionActions(for: file, at: line) ?? [])
            if self?.canOpen(file) == true, line.kind != .deletion {
                actions.append(
                    UIAction(title: String(localized: "Open working file"), image: UIImage(systemName: "doc")) { [weak self] _ in
                        self?.open(file, line: line.number)
                    })
            }
            actions.append(
                UIAction(title: String(localized: "Copy path"), image: UIImage(systemName: "folder")) { _ in
                    UIPasteboard.general.string = file.path
                })
            if line.number != nil, self?.canQuote == true {
                actions.append(
                    UIAction(title: String(localized: "Add to message"), image: UIImage(systemName: "text.bubble")) { [weak self] _ in
                        guard let self, self.revision == revision else { return }
                        if review != nil { addReview(file, from: indexPath.row, through: indexPath.row, immediately: true) }
                        else { onQuote?(file.quote(line)) }
                    })
            }
            return UIMenu(children: actions)
        }
    }
}

private final class GitFileHeader: UITableViewHeaderFooterView {
    private let button = UIButton(configuration: .plain())
    private let stage = UIButton(configuration: .plain())
    private var open: (() -> Void)?

    override init(reuseIdentifier: String?) {
        super.init(reuseIdentifier: reuseIdentifier)
        isAccessibilityElement = false
        contentView.backgroundColor = .appBackground
        button.contentHorizontalAlignment = .leading
        button.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        button.addAction(UIAction { [weak self] _ in self?.open?() }, for: .primaryActionTriggered)
        stage.setContentHuggingPriority(.required, for: .horizontal)
        stage.configuration?.titleLineBreakMode = .byWordWrapping
        stage.accessibilityIdentifier = "diff.staging"
        let actions = UIStackView(arrangedSubviews: [button, stage])
        // This toolbar stays pinned above the patch even with Find and the keyboard open.
        actions.maximumContentSizeCategory = .extraExtraExtraLarge
        actions.addInteraction(UILargeContentViewerInteraction())
        button.showsLargeContentViewer = true
        stage.showsLargeContentViewer = true
        actions.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(actions)
        NSLayoutConstraint.activate([
            actions.leadingAnchor.constraint(equalTo: contentView.leadingAnchor),
            actions.trailingAnchor.constraint(equalTo: contentView.trailingAnchor),
            actions.topAnchor.constraint(equalTo: contentView.topAnchor),
            actions.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),
            actions.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            stage.widthAnchor.constraint(lessThanOrEqualTo: actions.widthAnchor, multiplier: 0.45),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    func loading() { button.configuration?.showsActivityIndicator = true }

    func display(_ file: GitPatch, revision: String?, openTitle: String?, instruction: String?,
                 staging: UIAction?, showFullPath: Bool, size: UIContentSizeCategory, open: @escaping () -> Void) {
        stage.removeAction(identifiedBy: .init("git.staging"), for: .primaryActionTriggered)
        stage.isHidden = staging == nil
        if let staging {
            stage.configuration?.title = staging.title
            stage.largeContentTitle = staging.title
            stage.addAction(staging, for: .primaryActionTriggered)
        }
        let canExpand = file.canExpand && instruction == nil
        let canOpen = openTitle != nil
        self.open = canOpen || canExpand ? open : nil
        let previous = file.previousPath.map { $0 + " → " } ?? ""
        var config = UIButton.Configuration.plain()
        config.buttonSize = .small
        let counts = file.isPartial || file.isSource ? nil : "+\(file.additions)  −\(file.deletions)"
        let action = canExpand ? String(localized: "Load more") : openTitle
        let warning = GitPatch.Coverage.preview([file]).warning
        let name = showFullPath ? revision : previous + file.path
        let actionOnly = canExpand && !showFullPath && size.isAccessibilityCategory
        let heading = canExpand ? [action, actionOnly ? nil : name] : [name, counts]
        config.title = instruction ?? heading.compactMap { $0 }.joined(separator: "   ")
        let context = showFullPath ? visibleApprovalText(file.path) : instruction == nil ? revision : file.path
        let detail = [warning, context, canExpand ? nil : action].compactMap { $0 }
        config.subtitle = detail.isEmpty ? nil : detail.joined(separator: " · ")
        config.subtitleLineBreakMode = warning != nil || showFullPath ? .byWordWrapping : .byTruncatingMiddle
        if instruction != nil || showFullPath || actionOnly { config.titleLineBreakMode = .byWordWrapping }
        else { config.titleLineBreakMode = canExpand ? .byTruncatingTail : .byTruncatingMiddle }
        if warning != nil {
            config.image = UIImage(systemName: "exclamationmark.triangle")
            config.imageColorTransformer = UIConfigurationColorTransformer { _ in .warningInk }
            config.subtitleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
                var result = attributes
                result.foregroundColor = UIColor.appText.withAlphaComponent(0.8)
                return result
            }
        } else if canOpen { config.image = UIImage(systemName: "arrow.up.forward.square") }
        config.imagePadding = 6
        config.baseForegroundColor = action != nil ? .tintColor : instruction == nil && !showFullPath ? .secondaryLabel : .label
        button.configuration = config
        button.isUserInteractionEnabled = action != nil
        if canExpand { button.accessibilityIdentifier = "diff.expand" }
        else if canOpen { button.accessibilityIdentifier = file.textForLongLines != nil ? "diff.text" : "diff.openFile" }
        else { button.accessibilityIdentifier = nil }
        button.accessibilityLabel = action.map { $0 + ", " + file.path } ?? config.title
        button.accessibilityValue = action != nil
            ? [warning, revision, counts].compactMap { $0 }.joined(separator: ", ") : config.subtitle
        button.largeContentTitle = [button.accessibilityLabel, button.accessibilityValue].compactMap { $0 }.joined(separator: "\n")
        button.accessibilityTraits = action != nil ? [.header, .button] : [.header, .staticText]
    }
}

// One horizontal gesture moves all code rows. The table keeps vertical scrolling,
// file headers, line numbers and comment controls in their original positions.
final class DiffColumns: CodeColumns {
    var usesReadingWindow = false

    // UIKit exposes pinned file actions twice on small patches and can create
    // all 80,000 cells of a large one. Keep the system's empty and error views.
    override var accessibilityElements: [Any]? {
        get {
            guard usesReadingWindow else { return super.accessibilityElements }
            var elements: [UIView] = []
            if let search, !search.isHidden { elements.append(search) }
            let viewport = table.bounds.inset(by: table.adjustedContentInset)
            var section: Int?
            var top = viewport.minY
            for path in table.indexPathsForVisibleRows ?? [] {
                if path.section != section {
                    section = path.section
                    top = viewport.minY
                    if let header = table.headerView(forSection: path.section), header.frame.intersects(viewport) {
                        elements.append(header)
                        top = max(top, header.frame.maxY)
                    }
                }
                if let cell = table.cellForRow(at: path), cell.frame.maxY > top, cell.frame.minY < viewport.maxY {
                    elements.append(cell)
                }
            }
            return elements
        }
        set { super.accessibilityElements = newValue }
    }

    func revealNeighbors(of cell: GitLineCell) {
        guard usesReadingWindow, !table.isTracking, !table.isDecelerating,
              let path = table.indexPath(for: cell) else { return }
        let viewport = table.bounds.inset(by: table.adjustedContentInset)
        let top = max(viewport.minY, table.headerView(forSection: path.section)?.frame.maxY ?? viewport.minY)
        let rows = accessibilityElements?.compactMap { $0 as? GitLineCell }
        let space = viewport.height / 3
        let distance: CGFloat
        if rows?.first === cell && viewport.minY > 0 {
            distance = max(-viewport.minY, cell.frame.minY - top - space)
        } else if rows?.last === cell && viewport.maxY < table.contentSize.height {
            distance = min(table.contentSize.height - viewport.maxY, cell.frame.maxY - viewport.maxY + space)
        } else { return }
        guard abs(distance) > 0.5 else { return }
        table.anchor = nil
        table.contentOffset.y += distance
        UIAccessibility.post(notification: .layoutChanged, argument: cell)
    }

    private final class Table: ReadingTableView {
        override func reloadData() {
            (superview as? DiffColumns)?.settled = nil
            anchor = nil
            super.reloadData()
        }

        override func scrollToRow(at indexPath: IndexPath, at scrollPosition: UITableView.ScrollPosition, animated: Bool) {
            (superview as? DiffColumns)?.settled = nil
            anchor = nil
            super.scrollToRow(at: indexPath, at: scrollPosition, animated: animated)
        }

        override func didLayoutRows() {
            let columns = superview as? DiffColumns
            guard !isTracking, !isDecelerating, !hasUncommittedUpdates else {
                columns?.settled = nil
                anchor = nil
                return
            }
            keepReadingPosition { $0 is GitLineCell }
            if let columns, columns.bounds.width == bounds.width, !isScrollAnimating {
                columns.settled = columns.readingPosition
            }
        }
    }

    let table: ReadingTableView = Table()
    private(set) var wraps = ReadingPreferences().wrapsCode
    private var previousX: CGFloat = 0
    private var settled: (index: IndexPath, fraction: CGFloat)?
    private(set) var search: GitDiffFind?

    func find(in files: [GitPatch]) {
        if search == nil {
            let bar = GitDiffFind(columns: self)
            search = bar
            addSubview(bar)
            table.keyboardDismissMode = .interactive
            // The software keyboard can reopen after editing without a bounds change.
            NotificationCenter.default.addObserver(self, selector: #selector(keyboardChanged),
                                                   name: UIResponder.keyboardDidChangeFrameNotification, object: nil)
        }
        search?.open(files)
    }

    @objc private func keyboardChanged() {
        if search?.isHidden == false { setNeedsLayout() }
    }

    func cell(at path: IndexPath) -> GitLineCell? {
        table.cellForRow(at: path) as? GitLineCell
    }

    func revealMatch() {
        guard let search, search.following, let hit = search.hit,
              hit.path.section < table.numberOfSections, hit.path.row < table.numberOfRows(inSection: hit.path.section)
        else { return }
        table.stopScrollingAndZooming()
        table.scrollToRow(at: hit.path, at: .middle, animated: false)
        table.layoutIfNeeded()
        guard let cell = cell(at: hit.path) else { return }
        cell.showMatch(hit.range)
        // Keyboard and bar layout can both reveal before the next horizontal layout pass.
        cell.alignCode()
        guard let target = cell.matchRect(in: table) else { return }
        let visible = table.bounds.inset(by: table.adjustedContentInset)
        let top = max(visible.minY, table.headerView(forSection: hit.path.section)?.frame.maxY ?? visible.minY)
        if target.rect.minY < top || target.rect.maxY > visible.maxY {
            let delta = target.rect.midY - (top + visible.maxY) / 2
            table.anchor = nil
            table.contentOffset.y += max(-visible.minY, min(delta, table.contentSize.height - visible.maxY))
        }
        if !wraps, !target.clip.contains(target.rect) {
            let offset = contentOffset.x + target.rect.midX - target.clip.midX
            contentOffset.x = max(0, min(offset, contentSize.width - bounds.width))
        }
    }

    init() {
        super.init(frame: .zero)
        scrollsToTop = false
        delaysContentTouches = false
        contentInsetAdjustmentBehavior = .never
        addSubview(table)
    }

    required init?(coder: NSCoder) { fatalError() }

    var readingPosition: (index: IndexPath, fraction: CGFloat)? {
        let top = table.contentOffset.y + table.adjustedContentInset.top
        guard top > 0 else { return nil }
        // A pinned file header can cover several rows. Keep the first readable one in place.
        for index in table.indexPathsForVisibleRows ?? [] {
            let start = max(top, table.headerView(forSection: index.section)?.frame.maxY ?? top)
            let rect = table.rectForRow(at: index)
            if rect.maxY > start, rect.height > 0 {
                return (index, max(0, start - rect.minY) / rect.height)
            }
        }
        return nil
    }

    func restore(_ index: IndexPath, fraction: CGFloat?) {
        table.scrollToRow(at: index, at: fraction == nil ? .middle : .top, animated: false)
        table.layoutIfNeeded()
        guard let fraction else { return }
        let bottom = table.contentSize.height - table.bounds.height + table.adjustedContentInset.bottom
        let offset = table.rectForRow(at: index).height * fraction
        table.contentOffset.y += min(offset, max(0, bottom - table.contentOffset.y))
    }

    func jump(to index: IndexPath) {
        search?.following = false
        let animate = !UIAccessibility.isReduceMotionEnabled
        setContentOffset(.zero, animated: animate)
        table.scrollToRow(at: index, at: .top, animated: animate)
    }

    func reloadStyle() {
        let anchor = readingPosition
        reset()
        table.reloadData()
        if let anchor { restore(anchor.index, fraction: anchor.fraction) }
        revealMatch()
    }

    func reset() {
        wraps = ReadingPreferences().wrapsCode
        // A reload builds rows at zero even when we restore the same horizontal offset.
        previousX = 0
        contentOffset = .zero
        contentSize = .zero
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        var frame = bounds
        if let search, !search.isHidden {
            let safe = bounds.inset(by: safeAreaInsets).insetBy(dx: 8, dy: 0)
            let height = search.sizeThatFits(safe.size).height
            search.frame = CGRect(x: safe.minX, y: safe.minY, width: safe.width, height: height)
            frame.origin.y = search.frame.maxY
            let keyboard = keyboardLayoutGuide.layoutFrame.minY
            frame.size.height = max(0, min(bounds.maxY, keyboard > 0 ? keyboard : bounds.maxY) - frame.minY)
        }
        if table.frame != frame {
            let resized = table.frame.size != frame.size
            // UIKit can invalidate row heights before it sends the new size class.
            let reflow = table.frame.minY != frame.minY || table.frame.width != frame.width
            let anchor = reflow ? (settled ?? readingPosition) : nil
            table.frame = frame
            if let anchor { restore(anchor.index, fraction: anchor.fraction) }
            if resized { revealMatch() }
        }
        if previousX != bounds.minX {
            previousX = bounds.minX
            for case let line as GitLineCell in table.visibleCells { line.alignCode() }
        }
    }
}

final class GitLineCell: UITableViewCell {
    static let styleChanges = [ReadingSizes.didChange, ReadingPreferences.wrappingChanged,
                               UIAccessibility.voiceOverStatusDidChangeNotification, UIAccessibility.switchControlStatusDidChangeNotification]

    struct Fonts: Equatable {
        let code: UIFont
        let gutter: UIFont
        let minimumHeight: CGFloat
        var estimatedHeight: CGFloat { max(minimumHeight, ceil(code.lineHeight) + 4) }

        @MainActor init(_ category: UIContentSizeCategory) {
            let sizes = ReadingSizes.forTimeline
            code = sizes.codeFont(for: category, base: 13, style: .footnote)
            gutter = code.withSize(code.pointSize * 11 / 13)
            minimumHeight = sizes.minimumCodeLineHeight(for: category)
        }
    }

    private let gutter = UILabel()
    private let code = UILabel()
    private let clip = UIView()
    private lazy var minimumHeight = contentView.heightAnchor.constraint(greaterThanOrEqualToConstant: 0)
    private lazy var fit = code.trailingAnchor.constraint(equalTo: clip.trailingAnchor)
    private weak var columns: DiffColumns?
    private var revision = 0
    private var indent = 0
    private var match: NSRange?
    private var styled: NSAttributedString?
    private(set) var needsHighlight = false

    override func accessibilityElementDidBecomeFocused() {
        super.accessibilityElementDidBecomeFocused()
        columns?.revealNeighbors(of: self)
    }

    override func accessibilityActivate() -> Bool {
        guard let columns, columns.usesReadingWindow else { return super.accessibilityActivate() }
        let table = columns.table
        guard table.isUserInteractionEnabled, accessibilityTraits.contains(.button), let path = table.indexPath(for: self),
              let delegate = table.delegate else { return false }
        delegate.tableView?(table, didSelectRowAt: path)
        return true
    }

    override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
        super.init(style: style, reuseIdentifier: reuseIdentifier)
        isAccessibilityElement = true
        gutter.textAlignment = .right
        gutter.setContentCompressionResistancePriority(.required, for: .horizontal)
        code.numberOfLines = 0
        clip.clipsToBounds = true
        for view in [gutter, clip, code] { view.translatesAutoresizingMaskIntoConstraints = false }
        contentView.addSubview(gutter)
        contentView.addSubview(clip)
        clip.addSubview(code)
        NSLayoutConstraint.activate([
            gutter.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 4),
            gutter.widthAnchor.constraint(greaterThanOrEqualToConstant: 47),
            gutter.firstBaselineAnchor.constraint(equalTo: code.firstBaselineAnchor),
            clip.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
            clip.leadingAnchor.constraint(equalTo: gutter.trailingAnchor, constant: 8),
            clip.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -8),
            clip.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),
            code.topAnchor.constraint(equalTo: clip.topAnchor),
            code.leadingAnchor.constraint(equalTo: clip.leadingAnchor),
            code.bottomAnchor.constraint(equalTo: clip.bottomAnchor),
            code.widthAnchor.constraint(lessThanOrEqualToConstant: CodeColumns.maximumWidth),
        ])
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let columns, !columns.wraps, clip.bounds.width > 0 else { return }
        // Reused labels still have the old bounds while UIKit sizes the row.
        let textWidth = code.sizeThatFits(CGSize(width: CodeColumns.maximumWidth, height: .greatestFiniteMagnitude)).width
        let width = ceil(textWidth + bounds.width - clip.bounds.width)
        if width > columns.contentSize.width { columns.contentSize.width = width }
        alignCode()
    }

    func alignCode() {
        let x = columns?.contentOffset.x ?? 0
        if clip.bounds.minX != x { clip.bounds.origin.x = x }
    }

    nonisolated static func preview(_ line: GitPatch.Line) -> (text: String, indent: Int, clipped: Bool) {
        let preview = line.text.prefix(GitPatch.Line.previewLimit)
        let clipped = preview.endIndex != line.text.endIndex
        let body = preview.utf8.contains(9) ? preview.replacingOccurrences(of: "\t", with: "    ") : String(preview)
        let source = preview.isEmpty ? " " : clipped ? body + " …" : body
        return (source, source.prefix { $0 == " " }.count, clipped)
    }

    func display(_ line: GitPatch.Line, fonts: Fonts, columns: DiffColumns) {
        self.columns = columns
        fit.isActive = columns.wraps
        minimumHeight.constant = fonts.minimumHeight
        minimumHeight.isActive = fonts.minimumHeight > 0
        alignCode()
        revision &+= 1
        let color: UIColor
        let sign: String
        let spoken: String
        switch line.kind {
        case .addition: (color, sign, spoken) = (.additionInk, "+", String(localized: "Added"))
        case .deletion: (color, sign, spoken) = (.deletionInk, "−", String(localized: "Removed"))
        case .header: (color, sign, spoken) = (.systemBlue, "", "")
        case .note, .context: (color, sign, spoken) = (.secondaryLabel, "", "")
        }
        let number = line.number.map(String.init) ?? ""
        gutter.font = fonts.gutter
        gutter.text = "\(number) \(sign)"
        gutter.textColor = color
        backgroundColor = line.kind == .context || line.kind == .note ? .appBackground : color.withAlphaComponent(0.14)
        let textColor: UIColor = line.number == nil ? .secondaryLabel : .label
        code.font = fonts.code
        needsHighlight = line.number != nil && !line.text.isEmpty
        let preview = Self.preview(line)
        let source = preview.text
        indent = preview.indent
        match = nil
        styled = nil
        let paragraph = Self.paragraph(indent, font: fonts.code)
        code.lineBreakMode = paragraph.lineBreakMode
        let displayed = indent == source.count ? " " : String(source.dropFirst(indent))
        code.attributedText = NSAttributedString(string: displayed, attributes: [
            .font: fonts.code, .foregroundColor: textColor, .paragraphStyle: paragraph,
        ])
        accessibilityLabel = "\(spoken) \(number) \(source)"
    }

    func highlight(_ language: String, comparison: GitPatch.WordComparison? = nil) async {
        guard let source = code.text else { return }
        // The same text can be paired with a different edit after reuse.
        let request = revision
        let text = await Self.color(source, indent: indent, language: language, font: code.font, comparison: comparison)
        guard !Task.isCancelled, needsHighlight, request == revision else { return }
        code.attributedText = text
        styled = nil
        if let match { showMatch(match) }
        needsHighlight = false
    }

    func showMatch(_ range: NSRange?) {
        if range == match, styled != nil { return }
        guard let text = styled ?? code.attributedText else { return }
        guard let range, NSMaxRange(range) <= text.length else {
            code.attributedText = text
            styled = nil
            match = nil
            return
        }
        match = range
        styled = text
        let marked = NSMutableAttributedString(attributedString: text)
        marked.addAttributes([.backgroundColor: UIColor.systemYellow, .foregroundColor: UIColor.black], range: range)
        code.attributedText = marked
    }

    // A single wrapped row can be taller than the pane. Measure only the active hit.
    func matchRect(in table: UITableView) -> (rect: CGRect, clip: CGRect)? {
        guard let match, let styled, code.bounds.width > 0 else { return nil }
        let layout = NSLayoutManager()
        let container = NSTextContainer(size: CGSize(width: code.bounds.width, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        let storage = NSTextStorage(attributedString: styled)
        storage.addLayoutManager(layout)
        let glyphs = layout.glyphRange(forCharacterRange: match, actualCharacterRange: nil)
        let rect = layout.boundingRect(forGlyphRange: glyphs, in: container)
        return (code.convert(rect, to: table), clip.convert(clip.bounds, to: table))
    }

    private nonisolated static func paragraph(_ indent: Int, font: UIFont) -> NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        // Give the indentation its own margin so a long first token cannot wrap to an empty row.
        let column = font.pointSize * 0.6
        style.firstLineHeadIndent = min(88, CGFloat(indent) * column)
        style.headIndent = min(88, CGFloat(indent + 2) * column)
        return style
    }

    @concurrent private static func color(
        _ source: String, indent: Int, language: String, font: UIFont, comparison: GitPatch.WordComparison?
    ) async -> sending NSAttributedString {
        let text = ChatCode.highlight(source, language: language, font: font, paragraph: paragraph(indent, font: font))
        if let comparison, !Task.isCancelled {
            let tint = comparison.isAddition ? UIColor.systemGreen : .systemRed
            for range in comparison.ranges(in: source) {
                text.addAttribute(.backgroundColor, value: tint.withAlphaComponent(0.28), range: range)
            }
        }
        return text
    }
}
