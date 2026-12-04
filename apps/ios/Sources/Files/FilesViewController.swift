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
        path.hasPrefix("/") || path.hasPrefix("~/") || path.hasPrefix("~\\") || path.hasPrefix("\\\\")
            || path.dropFirst().hasPrefix(":/") || path.dropFirst().hasPrefix(":\\")
    }

    @MainActor func open(path: String, line: Int?, from source: UIViewController) {
        let prefix = cwd + (cwd.hasSuffix("/") ? "" : "/")
        let relative = path.utf8.starts(with: prefix.utf8) ? String(path.dropFirst(prefix.count)) : path
        let ext = (relative as NSString).pathExtension.lowercased()
        if let type = UTType(filenameExtension: ext),
            [.image, .audiovisualContent, .pdf, .archive].contains(where: type.conforms(to:))
        {
            AttachmentPreview.presentWorkspaceFile(relative, files: self, from: source)
        } else {
            let reader = SourceFileViewController(files: self, path: relative, line: line)
            source.navigationController?.pushViewController(reader, animated: true)
        }
    }
}

final class FilesViewController: UITableViewController, UISearchBarDelegate {
    private let files: WorkspaceFiles
    private let directory: String
    private let search = UISearchBar()
    private var entries: [WorkspaceFiles.Entry] = []
    private var showsPaths = false
    private var truncated = false
    private var request: Task<Void, Never>?
    private var pendingPath: (String, Int?)?
    private var appeared = false

    convenience init(rpc: RPCClient, environment: SavedEnvironment, cwd: String) {
        self.init(files: WorkspaceFiles(rpc: rpc, environment: environment, cwd: cwd), directory: "")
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

    deinit { request?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .black
        tableView.keyboardDismissMode = .interactive
        tableView.estimatedRowHeight = 46
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "file")
        guard files.environment.permissions.contains("filesystem:read") else {
            showMessage(String(localized: "File access is disabled"), symbol: "lock")
            return
        }
        search.searchBarStyle = .minimal
        search.placeholder = String(localized: "Search workspace")
        search.autocapitalizationType = .none
        search.autocorrectionType = .no
        search.scopeButtonTitles = [String(localized: "Names"), String(localized: "Contents")]
        search.delegate = self
        layoutSearch(editing: false)
        refreshControl = UIRefreshControl()
        refreshControl?.addTarget(self, action: #selector(refresh), for: .valueChanged)
        refresh()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        appeared = true
        if let (path, line) = pendingPath {
            pendingPath = nil
            open(path: path, line: line)
        }
    }

    private func layoutSearch(editing: Bool) {
        search.showsScopeBar = editing || search.text?.isEmpty == false
        search.showsCancelButton = editing
        search.sizeToFit()
        tableView.tableHeaderView = search
    }

    func searchBarTextDidBeginEditing(_ searchBar: UISearchBar) { layoutSearch(editing: true) }
    func searchBarTextDidEndEditing(_ searchBar: UISearchBar) { layoutSearch(editing: false) }
    func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) { load(debounce: true) }
    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { searchBar.resignFirstResponder() }

    func searchBarCancelButtonClicked(_ searchBar: UISearchBar) {
        searchBar.text = ""
        searchBar.resignFirstResponder()
        refresh()
    }

    func searchBar(_ searchBar: UISearchBar, selectedScopeButtonIndexDidChange selectedScope: Int) {
        refresh()
    }

    @objc private func refresh() { load(debounce: false) }

    private func load(debounce: Bool) {
        request?.cancel()
        let contents = search.selectedScopeButtonIndex == 1
        let raw = search.text ?? ""
        let query = contents ? raw : raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard query.utf16.count <= 256 else {
            refreshControl?.endRefreshing()
            showMessage(String(localized: "Use a shorter search"), symbol: "magnifyingglass")
            return
        }
        if entries.isEmpty { contentUnavailableConfiguration = UIContentUnavailableConfiguration.loading() }
        request = Task { [weak self, files, directory] in
            do {
                if debounce && !query.isEmpty { try await Task.sleep(for: .milliseconds(180)) }
                let page = try await files.list(directory: directory, query: query, contents: contents)
                guard let self, !Task.isCancelled else { return }
                refreshControl?.endRefreshing()
                if page.entries.isEmpty {
                    if query.isEmpty {
                        showMessage(String(localized: "Empty folder"), symbol: "folder")
                    } else {
                        showMessage(String(localized: "No matches"), symbol: "magnifyingglass")
                    }
                    return
                }
                contentUnavailableConfiguration = nil
                entries = page.entries
                truncated = page.truncated
                showsPaths = !query.isEmpty
                tableView.reloadData()
                if debounce {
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
        tableView.reloadData()
        var state = UIContentUnavailableConfiguration.empty()
        state.text = title
        state.image = UIImage(systemName: symbol)
        if let error {
            state.secondaryText = error.localizedDescription
            state.button.title = String(localized: "Try Again")
            state.buttonProperties.primaryAction = UIAction { [weak self] _ in self?.refresh() }
        }
        contentUnavailableConfiguration = state
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { entries.count }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        truncated ? String(localized: "Only the first results are shown. Refine your search to see more.") : nil
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let entry = entries[indexPath.row]
        let cell = tableView.dequeueReusableCell(withIdentifier: "file", for: indexPath)
        var row = cell.defaultContentConfiguration()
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
        row.image = UIImage(systemName: entry.folder ? "folder.fill" : "doc")
        row.imageProperties.tintColor = entry.folder ? .systemBlue : .secondaryLabel
        cell.contentConfiguration = row
        cell.accessoryType = entry.folder ? .disclosureIndicator : .none
        cell.backgroundColor = .black
        return cell
    }

    override func tableView(
        _ tableView: UITableView, contextMenuConfigurationForRowAt indexPath: IndexPath,
        point: CGPoint
    ) -> UIContextMenuConfiguration? {
        let path = entries[indexPath.row].path
        return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { _ in
            UIMenu(children: [
                UIAction(title: String(localized: "Copy Path"), image: UIImage(systemName: "doc.on.doc")) { _ in
                    UIPasteboard.general.string = path
                }
            ])
        }
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        let entry = entries[indexPath.row]
        if entry.folder {
            navigationController?.pushViewController(
                FilesViewController(files: files, directory: entry.path), animated: true)
        } else {
            tableView.deselectRow(at: indexPath, animated: true)
            open(path: entry.path, line: entry.line)
        }
    }

    func open(path: String, line: Int? = nil) {
        guard files.environment.permissions.contains("filesystem:read") else { return }
        guard appeared, let source = navigationController?.topViewController, source.viewIfLoaded?.window != nil else {
            pendingPath = (path, line)
            return
        }
        files.open(path: path, line: line, from: source)
    }
}
