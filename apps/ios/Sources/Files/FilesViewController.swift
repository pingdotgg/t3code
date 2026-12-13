import UIKit
import UniformTypeIdentifiers

struct WorkspaceFiles {
    let rpc: RPCClient
    let environment: SavedEnvironment
    let cwd: String

    struct Entry {
        let path: String
        let folder: Bool
        let ignored: Bool
        let line: Int?
        let excerpt: String?

        init?(_ json: JSON) {
            guard let path = json["path"].string, !path.isEmpty else { return nil }
            self.path = path
            folder = json["kind"].string == "directory"
            ignored = json["ignored"].bool == true
            line = json["lineNumber"].int
            excerpt = json["lineContent"].string?.trimmingCharacters(in: .whitespaces)
        }
    }

    func list(directory: String, query: String, contents: Bool) async throws -> (entries: [Entry], truncated: Bool) {
        let result: JSON
        if query.isEmpty {
            result = try await rpc.call(
                "projects.listEntries", ["cwd": .string(cwd), "directoryPath": .string(directory)])
        } else if contents {
            result = try await rpc.call(
                "projects.searchContents",
                [
                    "cwd": .string(cwd), "query": .string(query), "limit": 200,
                    "caseSensitive": false, "wholeWord": false, "useRegex": false,
                ])
        } else {
            result = try await rpc.call(
                "projects.searchEntries",
                [
                    "cwd": .string(cwd), "query": .string(query), "limit": 200,
                ])
        }
        let rows = result[contents && !query.isEmpty ? "matches" : "entries"].array ?? []
        var entries = rows.compactMap(Entry.init)
        if query.isEmpty {
            entries.sort { lhs, rhs in
                if lhs.folder != rhs.folder { return lhs.folder }
                return lhs.path.localizedStandardCompare(rhs.path) == .orderedAscending
            }
        }
        return (entries, result["truncated"].bool == true)
    }

    func resource(path: String) -> JSON {
        ["_tag": "draft-workspace-file", "cwd": .string(cwd), "path": .string(path), "disposition": "attachment"]
    }

    static func isAbsolute(_ path: String) -> Bool {
        path.unicodeScalars.first == "/" || path.hasPrefix("~/") || path.hasPrefix("~\\") || path.hasPrefix("\\\\")
            || path.dropFirst().hasPrefix(":/") || path.dropFirst().hasPrefix(":\\")
    }

    fileprivate enum Destination {
        case preview(String)
        case reader(SourceFileViewController)
    }

    func relativePath(_ path: String) -> String {
        let prefix = cwd + (cwd.hasSuffix("/") ? "" : "/")
        let relative = path.utf8.starts(with: prefix.utf8)
            ? String(decoding: path.utf8.dropFirst(prefix.utf8.count), as: UTF8.self) : path
        // Markdown commonly spells a file as ./Sources/Main.swift. Keep parent
        // components intact since the host may resolve them through a symlink.
        var name = relative[...]
        while name.hasPrefix("./") { name = name.dropFirst(2) }
        let result = String(name)
        return result.isEmpty || Self.isAbsolute(result) ? relative : result
    }

    @MainActor fileprivate func destination(path: String, line: Int?, column: DiagnosticColumn? = nil, resumeEdit: Bool) -> Destination {
        let relative = relativePath(path)
        let ext = (relative as NSString).pathExtension.lowercased()
        if !resumeEdit, !LocalAsset.typeScriptExtensions.contains(ext), let type = UTType(filenameExtension: ext),
            [.image, .audiovisualContent, .pdf, .archive].contains(where: type.conforms(to:))
        {
            return .preview(relative)
        }
        return .reader(SourceFileViewController(files: self, path: relative, line: line, column: column, resumeEdit: resumeEdit))
    }

    @MainActor func open(path: String, line: Int?, resumeEdit: Bool = false, from source: UIViewController) {
        if !resumeEdit, let reader = source as? SourceFileViewController,
           reader.follow(path, line: line, column: nil, in: self) { return }
        open(destination(path: path, line: line, resumeEdit: resumeEdit), from: source)
    }

    @MainActor fileprivate func open(_ destination: Destination, from source: UIViewController) {
        switch destination {
        case .preview(let path):
            AttachmentPreview.presentWorkspaceFile(path, files: self, from: source)
        case .reader(let reader):
            source.navigationController?.pushViewController(reader, animated: true)
        }
    }
}

final class FileActionList: SettingsList {
    init(title: String?) {
        super.init(style: .insetGrouped)
        self.title = title
        navigationItem.rightBarButtonItem = UIBarButtonItem(systemItem: .close, primaryAction: UIAction { [weak self] _ in
            self?.dismiss(animated: true)
        })
    }

    required init?(coder: NSCoder) { fatalError() }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = super.tableView(tableView, cellForRowAt: indexPath)
        let row = sections[indexPath.section].rows[indexPath.row]
        // The system symbol can otherwise supply the name of the entire row.
        cell.isAccessibilityElement = true
        cell.accessibilityLabel = row.title
        cell.accessibilityValue = row.detail
        return cell
    }

    func show(_ actions: [UIAction], in heading: String, canPerform: @escaping () -> Bool) {
        contentUnavailableConfiguration = nil
        let rows: [Row] = actions.filter { !$0.attributes.contains(.disabled) }.map { action in
            let color: UIColor = action.attributes.contains(.destructive) ? .systemRed : .label
            let text = action.state == .on ? String(localized: "On") : action.accessibilityValue ?? action.subtitle
            var row = Row(action.title, detail: text, color: color) { [weak self] in
                self?.dismiss(animated: true) {
                    if canPerform() { action.performWithSender(nil, target: nil) }
                }
            }
            row.thumbnail = action.image
            return row
        }
        sections = [.init(heading, rows)]
    }
}

final class FilesViewController: UITableViewController, UISearchBarDelegate {
    private static let created = Notification.Name("FilesViewController.created")

    static func didCreateFile(in files: WorkspaceFiles, directory: String) {
        NotificationCenter.default.post(name: created, object: files, userInfo: ["directory": directory])
    }

    @objc private func fileCreated(_ note: Notification) {
        guard let source = note.object as? WorkspaceFiles, source.rpc === files.rpc,
              source.cwd.utf8.elementsEqual(files.cwd.utf8) else { return }
        if search.text?.isEmpty == false { refresh() }
        else if watch == nil, viewIfLoaded?.window != nil,
                (note.userInfo?["directory"] as? String)?.utf8.elementsEqual(directory.utf8) == true { folderChanged() }
    }

    let files: WorkspaceFiles
    private let directory: String
    private let search = UISearchBar()
    private let searchHeader = UIView()
    private lazy var searchHeight = search.heightAnchor.constraint(equalToConstant: 0)
    private let scope = UISegmentedControl(items: [String(localized: "Names"), String(localized: "Contents")])
    private var entries: [WorkspaceFiles.Entry] = []
    private var showsPaths = false
    private var truncated = false
    private var request: Task<Void, Never>?
    private var watch: Task<Void, Never>?
    private(set) var watchStopped = false {
        didSet {
            if watchStopped != oldValue { (navigationController as? ThreadTools)?.updateMachineSubtitle(self) }
        }
    }
    private var needsListing = false
    private var editsRequest: Task<Void, Never>?
    private var unsaved: [String] = []
    private var emptyState: UIContentUnavailableConfiguration?
    private var pending: WorkspaceFiles.Destination?
    private var appeared = false

    convenience init(rpc: RPCClient, environment: SavedEnvironment, cwd: String) {
        self.init(files: WorkspaceFiles(rpc: rpc, environment: environment, cwd: cwd), directory: "")
    }

    convenience init(searching name: String, in files: WorkspaceFiles) {
        self.init(files: files, directory: "")
        search.text = name
    }

    private init(files: WorkspaceFiles, directory: String) {
        self.files = files
        self.directory = directory
        super.init(style: .plain)
        title = directory.isEmpty ? String(localized: "Files") : (directory as NSString).lastPathComponent
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.backButtonDisplayMode = .minimal
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        request?.cancel()
        editsRequest?.cancel()
        watch?.cancel()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.keyboardDismissMode = .interactive
        tableView.estimatedRowHeight = 46
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "file")
        guard files.environment.permissions.contains("filesystem:read") else {
            showMessage(String(localized: "File access is disabled"), symbol: "lock")
            return
        }
        if directory.isEmpty {
            for name in [FileEdits.didChange, UIApplication.protectedDataDidBecomeAvailableNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(loadEdits), name: name, object: nil)
            }
        }
        NotificationCenter.default.addObserver(self, selector: #selector(fileCreated(_:)), name: Self.created, object: nil)
        search.searchBarStyle = .minimal
        search.placeholder = String(localized: "Search workspace")
        search.autocapitalizationType = .none
        search.autocorrectionType = .no
        search.delegate = self
        scope.selectedSegmentIndex = 0
        scope.addTarget(self, action: #selector(refresh), for: .valueChanged)
        // UISearchBar can leave its hidden scope control at the full display width after a fold.
        searchHeader.addSubview(search)
        searchHeader.addSubview(scope)
        search.translatesAutoresizingMaskIntoConstraints = false
        scope.translatesAutoresizingMaskIntoConstraints = false
        let safe = searchHeader.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            searchHeight,
            search.topAnchor.constraint(equalTo: searchHeader.topAnchor),
            search.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            search.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            scope.topAnchor.constraint(equalTo: search.bottomAnchor),
            scope.leadingAnchor.constraint(equalTo: safe.leadingAnchor, constant: 12),
            scope.trailingAnchor.constraint(equalTo: safe.trailingAnchor, constant: -12),
            scope.heightAnchor.constraint(equalToConstant: 44)
        ])
        layoutSearch(editing: false)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self, UITraitVerticalSizeClass.self]) {
            (self: FilesViewController, _) in self.layoutSearch(editing: self.search.searchTextField.isFirstResponder)
        }
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(refresh), for: .valueChanged)
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if search.text?.isEmpty != false { showFolder() }
        else if !appeared, files.environment.permissions.contains("filesystem:read") { load(debounce: false) }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopWatching()
    }

    private func stopWatching() {
        watch?.cancel()
        watch = nil
        needsListing = false
    }

    private func showFolder() {
        guard files.environment.permissions.contains("filesystem:read") else { return }
        stopWatching()
        request?.cancel()
        request = nil
        guard enclosingWorkspace?.catalog?.supportsDirectoryWatch == true else {
            watchStopped = true
            load(debounce: false)
            return
        }
        loadEdits()
        if entries.isEmpty { emptyState = .loading(); reload() }
        // Each connection sends its first version after the host has attached the watch.
        watch = Task { [weak self, files, directory] in
            if await files.rpc.connectedSocketID == nil, !Task.isCancelled { self?.folderChanged() }
            let input: JSON = ["cwd": .string(files.cwd), "relativePath": .string(directory.isEmpty ? "." : directory), "directory": true]
            var received = false
            do {
                for try await version in try await files.rpc.stream("subscribeProjectFile", input) {
                    guard !Task.isCancelled else { return }
                    self?.watchStopped = version.string == nil
                    received = true
                    self?.folderChanged()
                }
            } catch { /* Keep ordinary folder reads available on hosts without a watch. */ }
            guard !Task.isCancelled else { return }
            self?.watch = nil
            self?.watchStopped = true
            if !received { self?.folderChanged() }
        }
    }

    private func folderChanged() {
        needsListing = true
        listWhenIdle()
    }

    private func listWhenIdle() {
        guard needsListing, request == nil, !tableView.isDragging, !tableView.isDecelerating,
              search.text?.isEmpty != false else { return }
        needsListing = false
        load(debounce: false, automatic: true)
    }

    override func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if !decelerate { listWhenIdle() }
    }

    override func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { listWhenIdle() }

    func initialStack() -> [UIViewController] {
        // A reader can start above Files. A modal preview needs Files on screen first.
        guard case .reader(let reader) = pending else { return [self] }
        pending = nil
        reader.prepareFirstRead()
        return [self, reader]
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        appeared = true
        if let pending {
            self.pending = nil
            files.open(pending, from: self)
        }
    }

    private func layoutSearch(editing: Bool) {
        scope.isHidden = !editing && search.text?.isEmpty != false
        search.showsCancelButton = editing
        searchHeight.constant = search.sizeThatFits(tableView.bounds.size).height
        let height = searchHeight.constant + (scope.isHidden ? 0 : 52)
        guard searchHeader.frame.height != height else { return }
        searchHeader.frame.size = CGSize(width: tableView.bounds.width, height: height)
        tableView.tableHeaderView = searchHeader
    }

    func searchBarTextDidBeginEditing(_ searchBar: UISearchBar) { layoutSearch(editing: true) }
    func searchBarTextDidEndEditing(_ searchBar: UISearchBar) { layoutSearch(editing: false) }
    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
        if searchText.isEmpty && !searchBar.searchTextField.isFirstResponder { layoutSearch(editing: false) }
        if searchText.isEmpty { showFolder() }
        else {
            stopWatching()
            watchStopped = false
            load(debounce: true)
        }
    }
    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { searchBar.resignFirstResponder() }

    func searchBarCancelButtonClicked(_ searchBar: UISearchBar) {
        searchBar.text = ""
        searchBar.resignFirstResponder()
        showFolder()
    }

    @objc private func refresh() {
        if search.text?.isEmpty != false, watch == nil || watchStopped { showFolder() }
        else { load(debounce: false) }
    }

    @objc private func loadEdits() {
        guard directory.isEmpty else { return }
        editsRequest?.cancel()
        guard search.text?.isEmpty != false else {
            if !unsaved.isEmpty { unsaved = []; reload() }
            return
        }
        editsRequest = Task { [weak self, files] in
            let paths = await FileEdits.shared.paths(environment: files.environment.id, cwd: files.cwd)
            guard let self, !Task.isCancelled,
                  !unsaved.elementsEqual(paths, by: { $0.utf8.elementsEqual($1.utf8) }) else { return }
            unsaved = paths
            reload()
        }
    }

    private func reload() {
        contentUnavailableConfiguration = unsaved.isEmpty ? emptyState : nil
        tableView.reloadData()
    }

    private func load(debounce: Bool, automatic: Bool = false) {
        request?.cancel()
        request = nil
        if !automatic { loadEdits() }
        let contents = scope.selectedSegmentIndex == 1
        let raw = search.text ?? ""
        let query = contents ? raw : raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.utf16.count <= 256 else {
            refreshControl?.endRefreshing()
            showMessage(String(localized: "Use a shorter search"), symbol: "magnifyingglass")
            return
        }
        if entries.isEmpty { emptyState = .loading(); reload() }
        request = Task { [weak self, files, directory] in
            defer {
                if !Task.isCancelled {
                    self?.request = nil
                    self?.listWhenIdle()
                }
            }
            do {
                if debounce && !query.isEmpty { try await Task.sleep(for: .milliseconds(180)) }
                let page = try await files.list(directory: directory, query: query, contents: contents)
                guard let self, !Task.isCancelled else { return }
                refreshControl?.endRefreshing()
                if automatic, tableView.isDragging || tableView.isDecelerating {
                    needsListing = true
                    return
                }
                if page.entries.isEmpty {
                    if query.isEmpty {
                        showMessage(String(localized: "Empty folder"), symbol: "folder")
                    } else {
                        showMessage(String(localized: "No matches"), symbol: "magnifyingglass")
                    }
                    return
                }
                let anchor = tableView.readingRow.flatMap { index, y -> (String, CGFloat)? in
                    guard query.isEmpty, !self.showsPaths, !self.showsEdits(index.section),
                          self.entries.indices.contains(index.row) else { return nil }
                    return (self.entries[index.row].path, y)
                }
                let clearedSearch = showsPaths && query.isEmpty
                emptyState = nil
                entries = page.entries
                truncated = page.truncated
                showsPaths = !query.isEmpty
                reload()
                if let (path, y) = anchor, let row = entries.firstIndex(where: { $0.path.utf8.elementsEqual(path.utf8) }) {
                    tableView.restoreReadingRow(IndexPath(row: row, section: unsaved.isEmpty ? 0 : 1), at: y)
                } else if debounce || clearedSearch {
                    tableView.setContentOffset(CGPoint(x: 0, y: -tableView.adjustedContentInset.top), animated: false)
                }
            } catch {
                guard let self, !Task.isCancelled else { return }
                refreshControl?.endRefreshing()
                showMessage(String(localized: "Couldn’t load files"), symbol: "exclamationmark.triangle", error: error)
            }
        }
    }

    private func showMessage(_ title: String, symbol: String, error: Error? = nil) {
        entries = []
        truncated = false
        var state = UIContentUnavailableConfiguration.empty()
        state.text = title
        state.image = UIImage(systemName: symbol)
        if let error {
            state.secondaryText = error.localizedDescription
            state.button.title = String(localized: "Try Again")
            state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.refresh() }
        }
        emptyState = state
        reload()
    }

    override func numberOfSections(in tableView: UITableView) -> Int { unsaved.isEmpty ? 1 : 2 }

    private func showsEdits(_ section: Int) -> Bool { section == 0 && !unsaved.isEmpty }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        showsEdits(section) ? unsaved.count : entries.count
    }

    override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? {
        guard !unsaved.isEmpty else { return nil }
        return showsEdits(section) ? String(localized: "Drafts and recovery copies") : String(localized: "Files")
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        guard !showsEdits(section) else { return nil }
        if !unsaved.isEmpty, let title = emptyState?.text {
            return [title, emptyState?.secondaryText].compactMap { $0 }.joined(separator: "\n")
        }
        return truncated ? String(localized: "Only the first results are shown. Refine your search to see more.") : nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "file", for: indexPath)
        var row = cell.defaultContentConfiguration()
        cell.backgroundColor = .appBackground
        if showsEdits(indexPath.section) {
            let path = unsaved[indexPath.row]
            row.text = path
            row.textProperties.lineBreakMode = .byTruncatingMiddle
            row.textProperties.numberOfLines = 1
            row.image = UIImage(systemName: "square.and.pencil")
            cell.contentConfiguration = row
            cell.accessibilityLabel = String(localized: "Resume editing \(path)")
            cell.accessoryType = .disclosureIndicator
            return cell
        }
        let entry = entries[indexPath.row]
        cell.accessibilityLabel = nil
        let path = entry.path as NSString
        row.text = path.lastPathComponent
        row.textProperties.numberOfLines = 1
        row.textProperties.lineBreakMode = .byTruncatingMiddle
        row.textProperties.color = entry.ignored ? .secondaryLabel : .label
        if let line = entry.line {
            row.text = entry.path + " · " + String(line)
            row.secondaryText = entry.excerpt
        } else if showsPaths && !path.deletingLastPathComponent.isEmpty {
            row.secondaryText = path.deletingLastPathComponent
        }
        row.secondaryTextProperties.numberOfLines = 1
        row.image = entry.folder ? UIImage(named: "t3-folder") : UIImage(systemName: "doc")
        row.imageProperties.tintColor = .secondaryLabel
        row.imageProperties.reservedLayoutSize = CGSize(width: 22, height: 0)
        cell.contentConfiguration = row
        cell.accessoryType = entry.folder ? .disclosureIndicator : .none
        return cell
    }

    override func tableView(
        _ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
        point: CGPoint
    ) -> UIContextMenuConfiguration? {
        let path = showsEdits(indexPath.section) ? unsaved[indexPath.row] : entries[indexPath.row].path
        let key = FileEdits.Key(environment: files.environment.id, cwd: files.cwd, path: path)
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
            UIMenu(children: [
                UIAction(title: String(localized: "Copy Path"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = path
                },
                UIDeferredMenuElement.uncached { [weak self] finish in
                    Task { @MainActor in
                        let versions = await FileEdits.shared.versions(key)
                        finish(versions.map { version in
                            UIAction(title: String(localized: "Save all copies to Files"),
                                     subtitle: version.path + " · " + version.cwd,
                                     image: UIImage(systemName: "square.and.arrow.down")) { [weak self] _ in
                                self?.export(version.key, path: path)
                            }
                        })
                    }
                }
            ])
        }
    }

    private func export(_ key: FileEdits.Key, path: String) {
        performAction { [weak self] in
            guard let draft = try await FileEdits.shared.read(key) else { throw CocoaError(.fileReadNoSuchFile) }
            guard let self, viewIfLoaded?.window != nil else { return }
            try await OutputActions(self).save(draft.exportFiles(path: path)) { message in
                guard self.viewIfLoaded?.window != nil else { return }
                let alert = self.paneAlert(title: message, message: nil)
                alert.addAction(UIAlertAction(title: String(localized: "OK"), style: .default))
                self.present(alert, animated: true)
            }
        }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        if showsEdits(indexPath.section) {
            let path = unsaved[indexPath.row]
            tableView.deselectRow(at: indexPath, animated: true)
            open(path: path, resumeEdit: true)
            return
        }
        let entry = entries[indexPath.row]
        if entry.folder {
            navigationController?.pushViewController(
                FilesViewController(files: files, directory: entry.path), animated: true)
        } else {
            tableView.deselectRow(at: indexPath, animated: true)
            open(path: entry.path, line: entry.line)
        }
    }

    // Files still browses the thread's own checkout even when restoring a sibling file.
    func prepareSource(in directory: String, path: String, line: Int?, edit: Bool, scroll: SourceScroll? = nil) {
        let root = WorkspaceFiles(rpc: files.rpc, environment: files.environment, cwd: directory)
        pending = .reader(SourceFileViewController(files: root, path: path, line: line, resumeEdit: edit, scroll: scroll))
    }

    func open(path: String, line: Int? = nil, column: DiagnosticColumn? = nil, resumeEdit: Bool = false) {
        guard files.environment.permissions.contains("filesystem:read") else { return }
        let destination = files.destination(path: path, line: line, column: column, resumeEdit: resumeEdit)
        guard appeared, let source = navigationController?.topViewController, source.viewIfLoaded?.window != nil else {
            pending = destination
            return
        }
        files.open(destination, from: source)
    }
}
