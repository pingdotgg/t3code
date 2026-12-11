import UIKit

final class ArchiveViewController: UITableViewController, UISearchBarDelegate {
    private struct Row: Sendable {
        let name: String
        let file: ArchiveEntry?
    }

    private let entries: [ArchiveEntry]
    private let folder: String
    private let machine: String?
    private let open: (ArchiveEntry) -> Void
    private let search = UISearchBar()
    private var rows: [Row] = []
    private var filter: Task<Void, Never>?

    init(entries: [ArchiveEntry], folder: String = "", machine: String?, open: @escaping (ArchiveEntry) -> Void) {
        self.entries = entries
        self.folder = folder
        self.machine = machine
        self.open = open
        super.init(style: .plain)
        title = (folder as NSString).lastPathComponent
        if let machine, let title { navigationItem.setTitle(title, machine: machine) }
        navigationItem.backButtonDisplayMode = .minimal
    }

    required init?(coder: NSCoder) { fatalError() }

    deinit { filter?.cancel() }

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = .appBackground
        tableView.register(UITableViewCell.self, forCellReuseIdentifier: "entry")
        tableView.keyboardDismissMode = .interactive
        search.searchBarStyle = .minimal
        search.autocorrectionType = .no
        search.autocapitalizationType = .none
        search.placeholder = String(localized: "Search")
        search.delegate = self
        search.sizeToFit()
        tableView.tableHeaderView = search
        update("")
    }

    func searchBar(_ searchBar: UISearchBar, textDidChange text: String) { update(text) }
    func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { searchBar.resignFirstResponder() }

    private func update(_ text: String) {
        let query = text.trimmingCharacters(in: .whitespacesAndNewlines)
        filter?.cancel()
        filter = Task { [weak self, entries, folder] in
            let result = await Self.list(entries, folder: folder, query: query)
            guard let self, !Task.isCancelled else { return }
            rows = result
            tableView.reloadData()
            var empty = UIContentUnavailableConfiguration.empty()
            empty.text = query.isEmpty ? String(localized: "Empty folder") : String(localized: "No matches")
            contentUnavailableConfiguration = rows.isEmpty ? empty : nil
        }
    }

    @concurrent private static func list(_ entries: [ArchiveEntry], folder: String, query: String) async -> [Row] {
        var folders = Set<String>()
        var files: [Row] = []
        for entry in entries where entry.path.hasPrefix(folder) {
            if Task.isCancelled { return [] }
            let relative = entry.path.dropFirst(folder.count)
            if query.isEmpty {
                // ZIP writers can omit the records for parent directories.
                if let slash = relative.firstIndex(of: "/") {
                    folders.insert(String(relative[..<slash]))
                    continue
                }
                if relative.isEmpty { continue }
            } else if entry.path.hasSuffix("/") || !relative.localizedStandardContains(query) { continue }
            files.append(Row(name: entry.name, file: entry))
        }
        return folders.sorted { $0.localizedStandardCompare($1) == .orderedAscending }.map { Row(name: $0, file: nil) }
            + files.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows.count }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "entry", for: indexPath)
        let row = rows[indexPath.row]
        var content = cell.defaultContentConfiguration()
        content.text = row.name
        content.textProperties.numberOfLines = 1
        content.textProperties.lineBreakMode = .byTruncatingMiddle
        content.image = row.file == nil ? UIImage(named: "t3-folder") : UIImage(systemName: "doc")
        content.imageProperties.tintColor = .secondaryLabel
        content.imageProperties.reservedLayoutSize = CGSize(width: 22, height: 0)
        if let file = row.file {
            let size = ByteCountFormatter.string(fromByteCount: Int64(file.size), countStyle: .file)
            let parent = (file.path as NSString).deletingLastPathComponent
            content.secondaryText = file.path == folder + file.name ? size : size + " · " + parent
            content.secondaryTextProperties.numberOfLines = 1
            content.secondaryTextProperties.lineBreakMode = .byTruncatingMiddle
        }
        cell.contentConfiguration = content
        cell.accessoryType = row.file == nil ? .disclosureIndicator : .none
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        search.resignFirstResponder()
        let row = rows[indexPath.row]
        if let file = row.file { open(file) }
        else {
            let child = ArchiveViewController(entries: entries, folder: folder + row.name + "/", machine: machine, open: open)
            navigationController?.pushViewController(child, animated: true)
        }
    }
}
